const EXT = '.sgtbs';
// the extension and format marker used before the rename; still opened, then converted
const OLD_EXT = '.sgtobs';
const APP_IDS = ['sgtbs', 'sgtobs'];
const MEDIA_DIR = 'media';
const DB_NAME = 'sgtobs';
const STORE = 'recent';

const KINDS = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif'],
  video: ['mp4', 'webm', 'mov', 'm4v'],
  audio: ['mp3', 'wav', 'aac', 'm4a', 'ogg', 'flac'],
  // slides exported from PowerPoint / Canva / Keynote
  pdf: ['pdf'],
};

// source types that draw a picture (and so have position / size / crop)
const VISUAL = ['image', 'video', 'camera', 'screen', 'pdf', 'stream'];
// source types fed by a MediaStream
const STREAMED = ['camera', 'mic', 'screen'];
const DEV_KIND = { camera: 'videoinput', mic: 'audioinput' };

const LAYERS = 3;
// Fade: picture and sound cross over this long, eased at both ends so the change does not jerk
const FADE_MS = 2000;
// blackout is quicker than a Fade; its sound takes a little longer than its picture
const BLACK_MS = 500;
const BLACK_SOUND_MS = 1500;

const $ = id => document.getElementById(id);

// current project: { dir, fh, data }
let cur = null;
// shot id selected per layer (null = clear layer)
let sel = { pv: [], live: [] };
let stages = {};
// Fade by default; a Cut has to be picked on purpose
let trans = 'smooth';
// shot open in the inspector: { shotId, srcId }
let edit = null;
// projector window, null when closed
let outWin = null;
// file src -> object URL (absent = file missing)
const urls = new Map();
// stream key -> Promise<MediaStream>, shared by every stage showing that source
const streams = new Map();

/* ---------- recent folders (IndexedDB) ---------- */

function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function store(mode, fn) {
  const d = await db();
  try {
    return await new Promise((res, rej) => {
      const tx = d.transaction(STORE, mode);
      const rq = fn(tx.objectStore(STORE));
      tx.oncomplete = () => res(rq?.result);
      tx.onerror = tx.onabort = () => rej(tx.error);
    });
  } finally {
    d.close();
  }
}

async function recentAll() {
  if (IN_BROWSER) return BROWSER_OK ? browserList() : [];
  const all = await store('readonly', s => s.getAll());
  return all.sort((a, b) => b.openedAt - a.openedAt);
}

async function remember(dir) {
  if (IN_BROWSER) return BROWSER_ID + dir.name;
  let id;
  for (const r of await recentAll()) {
    if (await r.handle.isSameEntry(dir)) { id = r.id; break; }
  }
  id ??= crypto.randomUUID();
  await store('readwrite', s => s.put({
    id,
    name: dir.name,
    handle: dir,
    openedAt: Date.now(),
  }));
  return id;
}

// The project open in this tab (its id in the recent list), so a refresh comes back
// to it. Per tab, on purpose: a new tab or window still starts on the home page.
const OPEN_KEY = 'sgtbs-open';

async function resumeProject() {
  const id = sessionStorage.getItem(OPEN_KEY);
  const r = id && (await recentAll()).find(x => x.id === id);
  if (!r) return sessionStorage.removeItem(OPEN_KEY);
  // still allowed: straight back in
  // the browser's own storage never asks
  if (IN_BROWSER || await r.handle.queryPermission({ mode: 'readwrite' }) === 'granted') return openFolder(r.handle);
  // the browser wants to ask again, and only lets that happen on a click
  $('resumeName').textContent = r.name;
  $('resume').hidden = false;
  $('resumeBtn').onclick = guard(async () => {
    $('resume').hidden = true;
    await openFolder(r.handle);
  });
}

const forget = id => store('readwrite', s => s.delete(id));

// The project this tab holds the lock on: { id, release }. Two tabs saving the same
// .sgtbs would overwrite each other's work, so a second tab is warned before opening it.
let projLock = null;

function lockProject(id) {
  if (!navigator.locks) return Promise.resolve({ id, release() {} });
  return new Promise(res => {
    navigator.locks.request(`sgtbs-project-${id}`, { ifAvailable: true }, lock => {
      if (!lock) return res(null);
      // held until release() is called, or until this tab goes away
      return new Promise(release => res({ id, release }));
    });
  });
}

/* ---------- project file ---------- */

function newProject(name) {
  const now = new Date().toISOString();
  return {
    app: APP_IDS[0],
    version: 2,
    name,
    createdAt: now,
    updatedAt: now,
    canvas: { width: 1920, height: 1080 },
    layers: newLayers(),
  };
}

function newLayers() {
  return Array.from({ length: LAYERS }, (_, i) => ({ name: `Layer ${i + 1}`, shots: [] }));
}

// def: { type, name, ...type-specific fields, stream? }
function newSource(canvas, { stream, ...def }) {
  const s = { id: crypto.randomUUID(), ...def };
  if (VISUAL.includes(s.type)) {
    Object.assign(s, { x: 0, y: 0, w: canvas.width, h: canvas.height, crop: { l: 0, t: 0, r: 0, b: 0 } });
  }
  if (stream) setScreenStream(s, stream);
  return s;
}

// bring files written by older versions up to the current shape
function normalize(data) {
  data.canvas ??= { width: 1920, height: 1080 };
  if (!Array.isArray(data.layers)) data.layers = newLayers();
  for (const l of data.layers) {
    // v1 shots were a single source
    l.shots = (l.shots ?? []).map(s => {
      if (s.sources) return s;
      const { id, ...def } = s;
      return { id, name: s.name, sources: [newSource(data.canvas, def)] };
    });
  }
  while (data.layers.length > LAYERS && !data.layers.at(-1).shots.length) data.layers.pop();
  // a project-wide "equal loudness" switch once lived here; the checkboxes are per file now
  delete data.level;
  data.version = 2;
  data.app = APP_IDS[0];
  return data;
}

async function ensurePerm(dir) {
  if (IN_BROWSER) return true;
  const o = { mode: 'readwrite' };
  if (await dir.queryPermission(o) === 'granted') return true;
  return await dir.requestPermission(o) === 'granted';
}

// first project file in the folder with this extension, or null
async function findProjectFile(dir, ext) {
  const names = [];
  for await (const [n, h] of dir.entries()) {
    if (h.kind === 'file' && !n.startsWith('.') && n.toLowerCase().endsWith(ext)) names.push(n);
  }
  names.sort();
  return names.length ? dir.getFileHandle(names[0]) : null;
}

async function writeProject(fh, data) {
  const w = await fh.createWritable();
  await w.write(JSON.stringify(data, null, 2));
  await w.close();
}

async function readProject(fh) {
  const txt = await (await fh.getFile()).text();
  let data;
  try {
    data = JSON.parse(txt);
  } catch {
    throw new Error(`ไฟล์ ${fh.name} ไม่ใช่ JSON ที่ถูกต้อง`);
  }
  if (!APP_IDS.includes(data?.app)) throw new Error(`ไฟล์ ${fh.name} ไม่ใช่โปรเจค SGT Backstage`);
  return normalize(data);
}

// returns { fh, data, created, convertedFrom }
async function loadOrCreate(dir) {
  let fh = await findProjectFile(dir, EXT);
  if (fh) return { fh, data: await readProject(fh), created: false };

  // a folder from before the rename: copy its project into a file with the new
  // extension and work on that; the old file is left untouched
  const old = await findProjectFile(dir, OLD_EXT);
  if (old) {
    const data = await readProject(old);
    data.app = APP_IDS[0];
    fh = await dir.getFileHandle(old.name.slice(0, -OLD_EXT.length) + EXT, { create: true });
    await writeProject(fh, data);
    return { fh, data, created: false, convertedFrom: old.name };
  }

  const data = newProject(dir.name);
  fh = await dir.getFileHandle(dir.name + EXT, { create: true });
  await writeProject(fh, data);
  await dir.getDirectoryHandle(MEDIA_DIR, { create: true });
  return { fh, data, created: true };
}

async function listMedia(dir) {
  let m;
  try {
    m = await dir.getDirectoryHandle(MEDIA_DIR);
  } catch (e) {
    if (e.name === 'NotFoundError') return [];
    throw e;
  }
  const out = [];
  for await (const [n, h] of m.entries()) {
    if (h.kind !== 'file' || n.startsWith('.')) continue;
    const ext = n.split('.').pop().toLowerCase();
    const kind = Object.keys(KINDS).find(k => KINDS[k].includes(ext));
    if (!kind) continue;
    out.push({ name: n, kind });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function fileAt(dir, path) {
  const parts = path.split('/');
  const name = parts.pop();
  for (const p of parts) dir = await dir.getDirectoryHandle(p);
  return (await dir.getFileHandle(name)).getFile();
}

async function loadUrl(src) {
  if (urls.has(src)) return;
  try {
    urls.set(src, URL.createObjectURL(await fileAt(cur.dir, src)));
  } catch (e) {
    if (e.name !== 'NotFoundError') throw e;
  }
}

async function save() {
  clearTimeout(saveTimer);
  saveTimer = null;
  cur.data.updatedAt = new Date().toISOString();
  track();
  await writeProject(cur.fh, cur.data);
}

// for edits that fire on every keystroke
let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(guard(save), 400);
}

/* ---------- undo / redo ---------- */

// Every save is a step. A snapshot is the whole project as JSON; quick edits (typing,
// dragging) are already grouped by saveSoon(), so one step = one pause in editing.
const HIST_MAX = 100;
const hist = { undo: [], redo: [], base: '', key: '' };

// what counts as an edit: turning a PDF page is running the show, not editing it
const histKey = data => JSON.stringify(data, (k, v) => (k === 'updatedAt' || k === 'page' || k === 'cover' ? undefined : v));

function resetHistory() {
  Object.assign(hist, { undo: [], redo: [], base: JSON.stringify(cur.data), key: histKey(cur.data) });
}

function track() {
  const key = histKey(cur.data);
  if (key !== hist.key) {
    hist.undo.push(hist.base);
    if (hist.undo.length > HIST_MAX) hist.undo.shift();
    hist.redo = [];
    hist.key = key;
  }
  hist.base = JSON.stringify(cur.data);
}

const undo = () => stepHistory('undo', 'redo', 'ย้อนกลับแล้ว', 'ไม่มีอะไรให้ย้อนกลับ');
const redo = () => stepHistory('redo', 'undo', 'ทำซ้ำแล้ว', 'ไม่มีอะไรให้ทำซ้ำ');

async function stepHistory(fromKey, toKey, done, none) {
  if (!cur) return;
  // an edit still waiting to be saved becomes its own step first (and clears redo)
  if (saveTimer) await save();
  const from = hist[fromKey];
  const to = hist[toKey];
  if (!from.length) return toast(none);
  to.push(hist.base);
  const old = cur.data;
  const data = JSON.parse(from.pop());
  const oldSrcs = new Map(old.layers.flatMap(l => l.shots).flatMap(sh => sh.sources).map(x => [x.id, x]));
  for (const x of data.layers.flatMap(l => l.shots).flatMap(sh => sh.sources)) {
    // PDFs stay on the page they are on now, and videos keep their cover
    const o = oldSrcs.get(x.id);
    if (o?.cover != null) x.cover = o.cover;
    else if (o) delete x.cover;
    if (o?.page) x.page = o.page;
    else if (o) delete x.page;
  }
  const oldShots = new Map(old.layers.flatMap(l => l.shots).map(sh => [sh.id, histKey(sh)]));
  const changed = new Set(data.layers.flatMap(l => l.shots).filter(sh => oldShots.get(sh.id) !== histKey(sh)).map(sh => sh.id));
  cur.data = data;
  hist.base = JSON.stringify(data);
  hist.key = histKey(data);
  await Promise.all(allShots().flatMap(sh => sh.sources).filter(x => x.src).map(x => loadUrl(x.src)));
  applyLevels();
  // a scene that no longer exists leaves its layer empty
  for (const ids of [sel.pv, sel.live]) ids.forEach((id, i) => { if (id && !findShot(id)) ids[i] = null; });
  if (edit && !findShot(edit.shotId)) edit = null;
  // only scenes that changed are rebuilt, so the rest keep playing untouched
  rerender(sh => !sh || changed.has(sh.id));
  gcStreams();
  tpKey = '';
  await save();
  renderLayers();
  renderInsp();
  toast(done);
}

async function closeProject() {
  if (cur && saveTimer) await save();
  setBlack(false);
  setDuck(false);
  // also blanks the output window, which stays open across projects
  for (const st of Object.values(stages)) {
    stopStreams(st.el);
    dropAudio(st.el);
    st.el.replaceChildren();
  }
  for (const k of [...streams.keys()]) stopStream(k);
  for (const u of urls.values()) URL.revokeObjectURL(u);
  for (const p of pdfPages.values()) p.then(u => URL.revokeObjectURL(u), () => {});
  for (const p of pdfDocs.values()) p.then(d => d.destroy(), () => {});
  pdfPages.clear();
  pdfDocs.clear();
  urls.clear();
  frames.clear();
  starts.clear();
  durs.clear();
  levels.clear();
  levelJobs.clear();
  stages = {};
  edit = null;
  cur = null;
  $('unmute').hidden = true;
}

// songs play one after another when the shot is a playlist, or when its list loops
// (Loop alone = back to back, no crossfade)
const isList = shot => !!(shot.playlist || shot.plLoop);

// what a playlist plays, in the order of the sources: its songs, and its videos too. A video
// set to loop never ends, so it is not in the queue: it stays behind as a background
function queueOf(shot) {
  if (!isList(shot)) return [];
  const q = shot.sources.filter(s => s.type === 'audio' || (s.type === 'video' && !s.loop));
  // one video and nothing else is no queue
  return q.length > 1 && q.some(s => s.type === 'video') ? q : q.filter(s => s.type === 'audio');
}

// the pictures that come and go with the songs of a queue; none = pictures stay where they are.
// In a queue with videos every picture belongs to the songs, else one would cover the videos
function songPictures(shot) {
  const q = queueOf(shot);
  const songs = q.filter(s => s.type === 'audio');
  const pics = shot.sources.filter(s => s.type === 'image');
  const paired = q.length > songs.length || songs.some(s => pics.some(p => p.id === s.pic));
  return songs.length && paired ? pics : [];
}

// the picture shown with a song: the one picked for it, else by turn (song 1, picture 1).
// null = the picture loop decides
function pictureFor(shot, song, pics) {
  if (pics.some(p => p.id === song.pic)) return song.pic;
  if (shot.slides && pics.length > 1) return null;
  const songs = queueOf(shot).filter(s => s.type === 'audio');
  return pics[songs.findIndex(s => s.id === song.id) % pics.length]?.id ?? null;
}

// When a playlist is first switched on, play in the order things were added: videos are put
// in front as they arrive, which would play them last first. Not once arranged by hand.
function orderQueue(shot) {
  if (shot.ordered) return;
  const q = queueOf(shot);
  if (q.length < 2) return;
  shot.ordered = true;
  const byAge = types => {
    const slots = shot.sources.flatMap((s, k) => (types.includes(s.type) ? [k] : []));
    const items = slots.map(k => shot.sources[k]).sort((a, b) => (a.added ?? 0) - (b.added ?? 0));
    slots.forEach((k, i) => { shot.sources[k] = items[i]; });
  };
  byAge(['audio', 'video']);
  // pictures that go with songs pair up in the same order
  if (songPictures(shot).length) byAge(['image']);
}

const allShots = () => cur.data.layers.flatMap(l => l.shots);
const findShot = id => allShots().find(s => s.id === id);

/* ---------- PDF slides ---------- */

const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';
// hls.js plays HLS (.m3u8); see hlsPlay for when the browser does it by itself
const HLS_JS = 'https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.5.20/hls.min.js';
// file src -> Promise<PDFDocumentProxy>
const pdfDocs = new Map();
// "src#page" -> Promise<object URL of that page as a PNG>
const pdfPages = new Map();
let pdfLibLoading = null;

// the reader is only fetched once a project actually uses a PDF
function pdfLib() {
  pdfLibLoading ??= loadScript(`${PDFJS}pdf.min.js`).then(() => {
    pdfjsLib.GlobalWorkerOptions.workerSrc = `${PDFJS}pdf.worker.min.js`;
    return pdfjsLib;
  });
  // a failed download (offline) may be retried later
  pdfLibLoading.catch(() => { pdfLibLoading = null; });
  return pdfLibLoading;
}

function pdfDoc(src) {
  if (!pdfDocs.has(src)) {
    const p = pdfLib().then(lib => lib.getDocument({ url: urls.get(src) }).promise);
    p.catch(() => pdfDocs.delete(src));
    pdfDocs.set(src, p);
  }
  return pdfDocs.get(src);
}

// Every stage shows the same picture of a page, so each page is drawn only once,
// at the project's canvas width (never below 1280 px, capped at 2560 px).
function pdfPageUrl(src, n) {
  const key = `${src}#${n}`;
  if (!pdfPages.has(key)) {
    const width = Math.min(2560, Math.max(1280, cur.data.canvas.width));
    const p = (async () => {
      const page = await (await pdfDoc(src)).getPage(n);
      const vp = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
      const cv = Object.assign(document.createElement('canvas'), { width: Math.round(vp.width), height: Math.round(vp.height) });
      await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
      return URL.createObjectURL(await new Promise(res => cv.toBlob(res, 'image/png')));
    })();
    p.catch(() => pdfPages.delete(key));
    pdfPages.set(key, p);
  }
  return pdfPages.get(key);
}

// Go to page n of a PDF source: Preview, Live and Output all change together.
async function setPage(s, n) {
  const doc = await pdfDoc(s.src);
  n = Math.max(1, Math.min(doc.numPages, Math.round(n) || 1));
  if (n !== (s.page ?? 1)) {
    s.page = n;
    saveSoon();
  }
  renderInsp();
  const url = await pdfPageUrl(s.src, n);
  // a later page change may have overtaken this one while it was being drawn
  if ((s.page ?? 1) !== n) return;
  for (const st of Object.values(stages)) {
    for (const img of st.el.querySelectorAll(`img[data-sid="${s.id}"]`)) img.src = url;
  }
  // draw the next page ahead of time, so moving forward is instant
  if (n < doc.numPages) pdfPageUrl(s.src, n + 1).catch(() => {});
}

// The PDF that the arrow keys / a presentation clicker turn: the one on Live
// (topmost layer first), else the one waiting on Preview.
function pdfTarget() {
  for (const ids of [sel.live, sel.pv]) {
    for (const id of ids) {
      const s = id && findShot(id)?.sources.find(x => x.type === 'pdf');
      if (s) return s;
    }
  }
  return null;
}

// dir: +1 next, -1 previous. Returns false when no PDF is showing. Also called by output.html.
function pdfKey(dir) {
  const s = cur && pdfTarget();
  if (s) guard(setPage)(s, (s.page ?? 1) + dir);
  return !!s;
}

/* ---------- cameras / audio inputs / screen capture ---------- */

async function listDevices(type) {
  const all = await navigator.mediaDevices.enumerateDevices();
  return all.filter(d => d.kind === DEV_KIND[type] && d.deviceId !== 'default' && d.deviceId !== 'communications');
}

// one capture per screen source, one per physical device
const streamKey = s => s.type === 'screen' ? `screen:${s.id}` : `${s.type}:${s.deviceId}`;

async function openStream(s) {
  // ids differ per machine, so fall back to matching the saved label
  const all = await listDevices(s.type);
  const d = all.find(x => x.deviceId === s.deviceId) ?? all.find(x => x.label && x.label === s.label);
  const c = { deviceId: { exact: d?.deviceId || s.deviceId } };
  return navigator.mediaDevices.getUserMedia(s.type === 'camera'
    ? { video: { ...c, width: { ideal: 1920 }, height: { ideal: 1080 } } }
    : { audio: { ...c, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
}

function getStream(s) {
  const k = streamKey(s);
  if (!streams.has(k)) {
    // a screen capture can only start from a user click, see pickScreen
    if (s.type === 'screen') return Promise.reject(new DOMException('no capture yet', 'NeedPick'));
    const p = openStream(s);
    p.catch(() => streams.delete(k));
    streams.set(k, p);
  }
  return streams.get(k);
}

function stopStream(k) {
  const p = streams.get(k);
  streams.delete(k);
  p?.then(st => st.getTracks().forEach(t => t.stop()), () => {});
}

// stop captures no source refers to any more
function gcStreams() {
  const used = new Set(allShots().flatMap(sh => sh.sources).filter(s => STREAMED.includes(s.type)).map(streamKey));
  for (const k of [...streams.keys()]) if (!used.has(k)) stopStream(k);
}

function setScreenStream(s, st) {
  const k = streamKey(s);
  stopStream(k);
  const p = Promise.resolve(st);
  streams.set(k, p);
  // the user can end sharing from the browser's own bar
  st.getVideoTracks()[0].addEventListener('ended', () => {
    if (streams.get(k) !== p) return;
    streams.delete(k);
    if (cur) rerender(sh => sh.sources.some(x => x.id === s.id));
  });
}

const askScreen = () => navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });

async function pickScreen(s) {
  let st;
  try {
    st = await askScreen();
  } catch (e) {
    if (e.name === 'NotAllowedError') return;
    throw e;
  }
  setScreenStream(s, st);
  rerender(sh => sh.sources.some(x => x.id === s.id));
}

/* ---------- open flow ---------- */

// the folder picker; null when the user backs out of it
// the browser allows one picker at a time; a second click while one is open would fail
let picking = false;

async function pickDir(id) {
  if (picking) return null;
  picking = true;
  try {
    return await showDirectoryPicker({ id, mode: 'readwrite' });
  } catch (e) {
    if (e.name === 'AbortError') return null;
    // one is still open somewhere: behind this window, or in another tab of the app
    if (/already active/i.test(e.message)) throw new Error('มีหน้าต่างเลือก folder เปิดค้างอยู่แล้ว ปิดหน้าต่างนั้นก่อน (อาจซ่อนอยู่หลังหน้านี้ หรืออยู่ในแท็บอื่นที่เปิดแอปนี้) แล้วกดใหม่');
    throw e;
  } finally {
    picking = false;
  }
}

// "open an existing project": the folder that holds the .sgtbs file and media/
// (a file picker could not do this: the browser would then hide media/ from us)
async function openExisting() {
  const dir = await pickDir('sgtobs');
  if (!dir) return;
  if (!await ensurePerm(dir)) return toast('ไม่ได้รับอนุญาตให้เข้าถึง folder', true);
  const found = await findProjectFile(dir, EXT) ?? await findProjectFile(dir, OLD_EXT);
  // never turn someone's ordinary folder into a project without saying so
  if (!found && !await ask(`"${dir.name}" ยังไม่มีไฟล์โปรเจค (${EXT})`,
    'จะสร้างโปรเจคใหม่ใน folder นี้เลยไหม จะเพิ่มไฟล์โปรเจคและ folder media/ เข้าไป', 'สร้างโปรเจคที่นี่', false)) return;
  await openFolder(dir);
}

/* "new project": name it, choose where it goes, and a folder of that name is made there */

function openNewDialog() {
  $('newName').value = '';
  $('newErr').textContent = '';
  $('newDlg').showModal();
  $('newName').focus();
}

// what to tell the user when the browser cannot reach the place they picked
const NO_ACCESS = 'browser เข้าถึงตำแหน่งนี้ไม่ได้ ลองเลือกที่เก็บอื่น (เช่น folder ที่สร้างเองใน home) หรือบน Mac ให้เปิด System Settings → Privacy & Security → Files and Folders แล้วอนุญาต browser นี้';

async function createProject() {
  const name = $('newName').value.trim();
  $('newErr').textContent = '';
  // each stage names itself, so a failure says where it happened
  let step = 'ตรวจชื่อ';
  try {
    if (!name) throw new Error('ใส่ชื่อโปรเจคก่อน');
    if (/[\\/:*?"<>|]/.test(name) || name.startsWith('.')) throw new Error('ชื่อมีอักขระที่ใช้ตั้งชื่อ folder ไม่ได้ ( \\ / : * ? " < > | )');

    if (IN_BROWSER) {
      step = 'สร้างโปรเจค';
      await createInBrowser(name);
      $('newDlg').close();
      return;
    }

    step = 'เลือกที่เก็บ';
    const parent = await pickDir('sgtobs-new');
    if (!parent) return;
    if (!await ensurePerm(parent)) throw new Error('ไม่ได้รับอนุญาตให้เข้าถึง folder');

    // List what is there. This proves the browser can really read the place (the picker
    // lets a folder be chosen even when the system then refuses access to it), and
    // finds a clash of names without guessing from an error.
    step = 'อ่านที่เก็บ';
    let taken = false;
    try {
      for await (const n of parent.keys()) if (n.toLowerCase() === name.toLowerCase()) taken = true;
    } catch (e) {
      throw new Error(`${NO_ACCESS} (${e.name})`);
    }
    // refuse to reuse a name, so nothing that is already there can be touched
    if (taken) throw new Error(`ใน "${parent.name}" มี "${name}" อยู่แล้ว ใช้ชื่ออื่น หรือปิดหน้านี้แล้วกด "เปิดโปรเจคที่มีอยู่"`);

    step = 'สร้าง folder';
    let dir;
    try {
      dir = await parent.getDirectoryHandle(name, { create: true });
    } catch (e) {
      // "not found" while creating means the place itself could not be reached
      throw new Error(e.name === 'NotFoundError' || e.name === 'NotAllowedError' || e.name === 'NoModificationAllowedError'
        ? `${NO_ACCESS} (${e.name})` : e.message);
    }

    // the dialog stays up until the project is really open, so any failure is still visible
    step = 'สร้างไฟล์โปรเจค';
    await openFolder(dir);
    $('newDlg').close();
  } catch (e) {
    console.error(`createProject failed at "${step}"`, e);
    // a toast would sit behind the dialog
    $('newErr').textContent = `[${step}] ${e.message}`;
  }
}

async function openFolder(dir) {
  if (!await ensurePerm(dir)) {
    toast('ไม่ได้รับอนุญาตให้เข้าถึง folder', true);
    return;
  }
  const { fh, data, created, convertedFrom } = await loadOrCreate(dir);
  const id = await remember(dir);
  const lock = projLock?.id === id ? projLock : await lockProject(id);
  if (!lock && !await ask('โปรเจคนี้เปิดอยู่ในแท็บอื่นแล้ว',
    'ถ้าแก้ไขทั้งสองแท็บ งานจะเขียนทับกัน ควรปิดอีกแท็บก่อน แล้วค่อยเปิดที่นี่', 'เปิดอยู่ดี', true)) return;
  sessionStorage.setItem(OPEN_KEY, id);
  $('resume').hidden = true;
  await closeProject();
  if (projLock !== lock) projLock?.release();
  projLock = lock;
  cur = { dir, fh, data };
  await renderProject();
  show('project');
  toast(created ? `สร้าง ${fh.name} แล้ว`
    : convertedFrom ? `แปลง ${convertedFrom} เป็น ${fh.name} แล้ว (ไฟล์เดิมยังอยู่)`
      : `เปิด ${fh.name}`);
  if (IN_BROWSER) warnMissing();
}

async function goHome() {
  sessionStorage.removeItem(OPEN_KEY);
  await closeProject();
  projLock?.release();
  projLock = null;
  document.title = 'SGT Backstage';
  await renderRecent();
  show('home');
}

/* ---------- render ---------- */

function show(id) {
  for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== id;
}

let toastTimer;
function toast(msg, isErr = false) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.toggle('error', isErr);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isErr ? 6000 : 2500);
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

const fmtDate = d => new Date(d).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });

async function renderRecent() {
  const all = await recentAll();
  const ul = $('recentList');
  ul.replaceChildren();
  $('recentEmpty').hidden = all.length > 0;

  for (const r of all) {
    if (IN_BROWSER) {
      ul.append(browserRow(r));
      continue;
    }
    const li = el('li');
    const open = el('button', 'open');
    open.append(el('span', 'name', r.name), el('span', 'when', fmtDate(r.openedAt)));
    open.onclick = guard(() => openFolder(r.handle));

    const rm = el('button', 'remove', '×');
    rm.title = 'ลบออกจากรายการ';
    rm.onclick = guard(async () => { await forget(r.id); await renderRecent(); });

    li.append(open, rm);
    ul.append(li);
  }
}

async function renderProject() {
  const { dir, fh, data } = cur;
  document.title = `${data.name} — SGT Backstage`;
  $('projName').textContent = data.name;
  showInsp(false);
  $('projPath').textContent = `${dir.name}/${fh.name}`;
  $('project').style.setProperty('--ar', data.canvas.width / data.canvas.height);

  await Promise.all(allShots().flatMap(sh => sh.sources).filter(s => s.src).map(s => loadUrl(s.src)));
  levelAll();
  sel = { pv: data.layers.map(() => null), live: data.layers.map(() => null) };
  stages = { pv: makeStage($('pvStage')), live: makeStage($('liveStage')) };
  attachOutput();
  resetHistory();
  renderLayers();
  renderInsp();
}

/* ---------- stages (preview / live) ---------- */

const makeStage = el => ({ el, cur: cur.data.layers.map(() => null), nodes: cur.data.layers.map(() => null) });

const pct = v => `${v * 100}%`;

// Gradient stops for one fade between `from` % and `to` %, opaque -> clear (or clear ->
// opaque when `rising`). A straight ramp shows as a band with two visible edges, so the
// opacity follows an S-curve instead: it leaves and arrives gently, like a lens vignette.
function fadeStops(from, to, rising) {
  const STEPS = 12;
  return Array.from({ length: STEPS + 1 }, (_, k) => {
    const t = k / STEPS;
    // smootherstep: zero slope and zero curvature at both ends
    const e = t * t * t * (t * (t * 6 - 15) + 10);
    const alpha = rising ? e : 1 - e;
    return `rgba(0,0,0,${alpha.toFixed(3)}) ${(from + (to - from) * t).toFixed(2)}%`;
  }).join(', ');
}

// position, size and crop of one source box (.src > .view > media), in canvas pixels.
// .view is the cropped picture, fitted inside the box with its aspect ratio kept.
function applyGeom(box, s) {
  const { width: W, height: H } = cur.data.canvas;
  Object.assign(box.style, { left: pct(s.x / W), top: pct(s.y / H), width: pct(s.w / W), height: pct(s.h / H) });

  const view = box.firstChild;
  // Soft edges, so the source underneath shows through. Every mask below is one
  // layer; the picture is visible only where all of them are opaque (intersect).
  //   feather: fades to nothing over f % of the width / height on each side
  //   diag:    fades out across a diagonal through the middle, `soft` % wide
  const masks = [];
  const f = s.feather;
  if (f && (f.l || f.t || f.r || f.b)) {
    masks.push(
      `linear-gradient(to right, ${fadeStops(0, f.l, true)}, ${fadeStops(100 - f.r, 100, false)})`,
      `linear-gradient(to bottom, ${fadeStops(0, f.t, true)}, ${fadeStops(100 - f.b, 100, false)})`,
    );
  }
  if (s.diag) masks.push(`linear-gradient(to ${s.diag.to}, ${fadeStops(50 - s.diag.soft / 2, 50 + s.diag.soft / 2, false)})`);
  // rounded corners, given in canvas pixels: 100cqw is this box's width, which is s.w of them
  view.style.borderRadius = s.radius ? `${s.radius / s.w * 100}cqw` : '';
  for (const p of ['mask-image', '-webkit-mask-image']) view.style.setProperty(p, masks.join(', '));
  view.style.setProperty('mask-composite', 'intersect');
  view.style.setProperty('-webkit-mask-composite', 'source-in');

  const m = view.firstChild;
  const iw = m.naturalWidth || m.videoWidth;
  const ih = m.naturalHeight || m.videoHeight;
  // size is unknown until the media has loaded; shotNode calls back then
  view.style.visibility = iw ? '' : 'hidden';
  if (!iw) return;

  const c = s.crop;
  const fx = 1 - (c.l + c.r) / 100;
  const fy = 1 - (c.t + c.b) / 100;
  view.style.setProperty('--a', (iw * fx) / (ih * fy));
  Object.assign(m.style, { width: pct(1 / fx), height: pct(1 / fy), left: pct(-c.l / 100 / fx), top: pct(-c.t / 100 / fy) });
}

// feed a stream into a media element; on failure say why via note()
function feed(m, s, note, onStream) {
  getStream(s).then(st => {
    m.srcObject = st;
    onStream?.(st);
  }, e => {
    if (e.name === 'NeedPick') {
      note(`เลือกหน้าต่าง: ${s.name}`, () => pickScreen(s));
    } else {
      console.error(e);
      note(`ใช้ ${s.name} ไม่ได้ (${e.name})`);
    }
  });
}

// network video: an MJPEG address is a picture that keeps refreshing; an HLS (.m3u8) address is a
// video playlist; an rtsp:// address is a camera, read through go2rtc (see rtspPlay). Only the picture is used, so the element stays muted and carries no sound.
const isRtsp = url => /^rtsps?:/i.test(url);
const isHls = url => !isRtsp(url) && /\.m3u8([?#]|$)/i.test(url);

// the browser may refuse http:// pictures on an https page, except from this computer itself
const isBlockedHttp = url => location.protocol === 'https:' && /^http:/i.test(url)
  && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(url);

function streamElement(s, note) {
  const m = isHls(s.url) || isRtsp(s.url)
    ? Object.assign(el('video'), { autoplay: true, muted: true, playsInline: true })
    : el('img');
  Object.assign(m.dataset, { stream: 1, sid: s.id, name: s.name });
  const fail = why => {
    const text = `ใช้ ${s.name} ไม่ได้ — ${isBlockedHttp(s.url) ? 'ลิงก์ http:// อาจถูกบล็อกบนเว็บ https ถ้า Chrome ถามสิทธิ์เครือข่าย ให้กดอนุญาต' : why}`;
    if (m._tag) {
      m._tag.textContent = text;
      return;
    }
    m._tag = note(text);
    m._tag?.classList.add('wrap');
  };
  if (isRtsp(s.url)) {
    // it keeps trying, so the reason goes away when the picture comes
    rtspPlay(m, s.url, fail, () => { m._tag?.remove(); m._tag = null; });
  } else if (isHls(s.url)) {
    hlsPlay(m, s.url, () => fail('สตรีมไม่ตอบหรือเล่นไม่ได้ ตรวจลิงก์อีกครั้ง'));
  } else {
    m.onerror = () => fail('ลิงก์นี้ไม่ใช่ภาพ ถ้าเป็นวิดีโอสดต้องลงท้ายด้วย .m3u8');
    m.src = s.url;
  }
  return m;
}

let hlsLoading = null;

function loadHls() {
  hlsLoading ??= loadScript(HLS_JS);
  // a failed download (offline) may be retried later
  hlsLoading.catch(() => { hlsLoading = null; });
  return hlsLoading;
}

// hls.js goes first even where the browser says it plays HLS: Chrome 142+ says so too, and fails on
// some streams. The browser's own player is second, for when hls.js cannot run or cannot read the
// address (it needs the server to allow other sites, which an encoder box often does not).
function hlsPlay(v, url, fail) {
  const native = () => {
    if (!v.canPlayType('application/vnd.apple.mpegurl')) return fail();
    v.onerror = fail;
    v.src = url;
  };
  // always after this turn, when the element is in its page: moving it to the Output window
  // would restart it. If it was taken off screen meanwhile there is nothing to start.
  loadHls().then(() => {
    if (!v.isConnected) return;
    const H = window.Hls;
    if (!H?.isSupported()) return native();
    const hls = new H({ liveSyncDurationCount: 3, liveDurationInfinity: true });
    v._player = hls;
    hls.on(H.Events.ERROR, (_, d) => {
      if (!d.fatal || v._player !== hls) return;
      v._player = null;
      hls.destroy();
      native();
    });
    hls.loadSource(url);
    hls.attachMedia(v);
  }, () => { if (v.isConnected) native(); });
}

/* ---------- rtsp cameras, through go2rtc on this computer ---------- */

// No browser reads rtsp:// by itself. go2rtc, a small program the user keeps open, does: the camera's
// address goes in over a WebSocket and the picture comes back as pieces of MP4. Always this computer
// itself, because the address often holds the camera's password.
const RTSP_RELAY = 'ws://127.0.0.1:1984/api/ws';
const RTSP_CODECS = ['avc1.640029', 'avc1.64002A', 'avc1.640033', 'hvc1.1.6.L153.B0'];
const RTSP_RETRY = 3000;
// this long without a picture means the camera or the network is gone
const RTSP_SILENT = 10000;
// seconds behind the camera: past LAG it plays a little faster until it is within KEEP, past SKIP it jumps
const RTSP_LAG = 1.5;
const RTSP_KEEP = 0.7;
const RTSP_SKIP = 5;

// { scheme, user, pass, rest }. The password is typed as it is, so it may hold @ : / or #, and the last
// @ is the one that ends it. A colon straight after an IP is a port, not a password.
function rtspParts(url) {
  const [, scheme, tail] = url.match(/^(rtsps?:\/\/)(.*)$/i);
  const m = /^(\d+\.){3}\d+:\d{1,5}\//.test(tail) ? null : tail.match(/^([^:@/]*)(?::(.*))?@(.*)$/);
  return m ? { scheme, user: m[1], pass: m[2], rest: m[3] } : { scheme, rest: tail };
}

// the same address with the name and password escaped, as go2rtc wants them
function rtspAddress(url) {
  const { scheme, user, pass, rest } = rtspParts(url);
  if (user === undefined) return url;
  const esc = x => {
    try { x = decodeURIComponent(x); } catch { /* a bare % in a password */ }
    return encodeURIComponent(x);
  };
  return `${scheme}${esc(user)}${pass === undefined ? '' : `:${esc(pass)}`}@${rest}`;
}

// what go2rtc says went wrong, in the operator's words; its own text is never shown, as it may hold the address
function rtspWhy(text) {
  if (/user|pass|401|auth/i.test(text)) return 'กล้องไม่รับชื่อผู้ใช้หรือรหัสผ่านในลิงก์';
  if (/codec/i.test(text)) return 'เบราว์เซอร์เล่นภาพแบบที่กล้องส่งมาไม่ได้ ตั้งกล้องเป็น H.264';
  if (/404|not found|DESCRIBE/i.test(text)) return 'กล้องไม่มีภาพที่ลิงก์นี้ ตรวจส่วนท้ายของลิงก์';
  return 'ต่อกล้องไม่ได้ ตรวจ IP ของกล้อง และดูว่าเครื่องนี้อยู่เครือข่ายเดียวกัน';
}

// Chrome asks the user before a web page may reach a program on the same computer
async function relayPermission() {
  try { return (await navigator.permissions.query({ name: 'loopback-network' })).state; } catch { return ''; }
}

function rtspPlay(v, url, fail, ok) {
  if (!window.MediaSource) return fail('กล้อง rtsp ใช้ได้เฉพาะ Chrome หรือ Edge บนคอมพิวเตอร์');
  let sock = null;
  let timers = [];
  let over = false;
  const later = (fn, ms) => timers.push(setTimeout(fn, ms));
  const hush = () => { timers.forEach(clearTimeout); timers = []; };

  const start = () => {
    let ws;
    try {
      ws = sock = new WebSocket(`${RTSP_RELAY}?src=${encodeURIComponent(rtspAddress(url))}`);
    } catch {
      // Safari does not let an https page reach this computer at all
      return fail('กล้อง rtsp ใช้ได้เฉพาะ Chrome หรือ Edge บนคอมพิวเตอร์');
    }
    ws.binaryType = 'arraybuffer';
    let why = '';
    let opened = false;
    let sb = null;
    let queue = [];
    let last = 0;
    const drop = text => { why ||= text; ws.close(); };

    const pump = () => {
      if (over || !sb || sb.updating || ws !== sock) return;
      try {
        const b = v.buffered;
        const end = b.length ? b.end(b.length - 1) : 0;
        const from = b.length ? b.start(b.length - 1) : 0;
        const gap = end - v.currentTime;
        // behind the last piece altogether, e.g. after the camera restarted its clock
        if (gap > RTSP_SKIP || v.currentTime < from) v.currentTime = Math.max(from, end - RTSP_KEEP);
        else if (gap > RTSP_LAG) v.playbackRate = 1.1;
        else if (gap < RTSP_KEEP) v.playbackRate = 1;
        if (queue.length) sb.appendBuffer(queue.shift());
        // a camera runs for hours; what was shown already is let go
        else if (end && v.currentTime - b.start(0) > 20) sb.remove(0, v.currentTime - 5);
      } catch (e) {
        drop('ภาพจากกล้องสะดุด กำลังต่อใหม่');
      }
    };

    // the player is only replaced once the camera answers, so a lost picture stays on its last frame
    const open = type => {
      const ms = new MediaSource();
      const src = URL.createObjectURL(ms);
      ms.onsourceopen = () => {
        URL.revokeObjectURL(src);
        if (over || ws !== sock) return;
        try {
          sb = ms.addSourceBuffer(type);
          // no end, so the countdown and the time bar leave it alone
          ms.duration = Infinity;
          sb.onupdateend = pump;
          pump();
        } catch (e) {
          drop(rtspWhy('codec'));
        }
      };
      v.onerror = () => drop('ภาพจากกล้องสะดุด กำลังต่อใหม่');
      v.onplaying = ok;
      v.src = src;
    };

    // waiting on the question Chrome asks, or on nothing at all
    later(async () => {
      if (await relayPermission() === 'prompt' && !over && !opened && ws === sock) fail('กด "อนุญาต" ในกล่องที่ Chrome ถาม');
    }, 1500);

    ws.onopen = () => {
      opened = true;
      // go2rtc gives up on a camera that does not answer after 10 seconds, and says why
      last = Date.now() + 5000;
      ws.send(JSON.stringify({ type: 'mse', value: RTSP_CODECS.filter(c => MediaSource.isTypeSupported(`video/mp4; codecs="${c}"`)).join() }));
      const watch = () => {
        if (Date.now() - last > RTSP_SILENT) drop('กล้องหยุดส่งภาพ กำลังต่อใหม่');
        else later(watch, 2000);
      };
      later(watch, 2000);
    };
    ws.onmessage = e => {
      if (over || ws !== sock) return;
      last = Date.now();
      if (typeof e.data !== 'string') {
        queue.push(e.data);
        return pump();
      }
      const msg = JSON.parse(e.data);
      if (msg.type === 'mse') open(msg.value);
      else if (msg.type === 'error') drop(rtspWhy(msg.value));
    };
    ws.onclose = async () => {
      if (over || ws !== sock) return;
      hush();
      if (!opened) why = await relayPermission() === 'denied'
        ? 'Chrome ไม่ให้เว็บนี้ต่อโปรแกรมในเครื่อง กดไอคอนหน้าช่องที่อยู่เว็บแล้วอนุญาต'
        : 'ต่อ go2rtc ไม่ได้ เปิด go2rtc บนเครื่องนี้ก่อน';
      if (over) return;
      fail(why || 'กล้องหลุด กำลังต่อใหม่');
      later(start, RTSP_RETRY);
    };
  };

  v._player = {
    destroy() {
      over = true;
      hush();
      v.onplaying = null;
      sock?.close();
    },
  };
  start();
}

// a network picture keeps pulling data until its element is let go, so take it apart with the node
function stopStreams(node) {
  for (const m of node.querySelectorAll('[data-stream]')) {
    m.onerror = null;
    m._player?.destroy();
    m._player = null;
    m.removeAttribute('src');
    m.load?.();
  }
}

// the address typed in: an encoder's picture on the network, e.g. an SDI signal that a box has
// turned into IP, sent as MJPEG or HLS (.m3u8)
function streamForm(onPick, m) {
  const box = el('div', 'streamForm');
  const inp = Object.assign(el('input'), { type: 'url', spellcheck: false, placeholder: 'rtsp://… หรือ https://….m3u8' });
  const go = el('button', '', 'เพิ่ม');
  const submit = guard(async () => {
    const url = inp.value.trim();
    if (!checkUrl(url)) return inp.focus();
    m.hidden = true;
    await onPick({ type: 'stream', name: streamName(url), url });
  });
  inp.onkeydown = e => { if (e.key === 'Enter') submit(); };
  go.onclick = submit;
  box.append(inp, go);
  return box;
}

function checkUrl(url) {
  const ok = /^(https?|rtsps?):\/\/\S+$/i.test(url);
  if (!ok) toast('ที่อยู่ต้องขึ้นต้นด้วย http://, https:// หรือ rtsp://', true);
  return ok;
}

// a new address for a stream already in a scene: only its picture is swapped, on every stage,
// so whatever else the scene is playing goes on
async function setUrl(s, url) {
  // a name nobody has changed keeps following the address
  if (s.name === streamName(s.url)) s.name = streamName(url);
  s.url = url;
  for (const st of Object.values(stages)) {
    for (const box of st.el.querySelectorAll(`[data-src="${s.id}"]`)) box._restream(s);
  }
  await save();
  renderInsp();
}

// only ever the host: names are shown on every screen and sent to the remotes
const streamName = url => {
  if (isRtsp(url)) {
    const [host, ...path] = rtspParts(url).rest.split(/[?#]/)[0].split('/');
    // cameras relayed on this computer (ndi.html) all share one host, so they go by their path
    return (/^(127\.0\.0\.1|localhost)(:|$)/i.test(host) && path.filter(Boolean).pop()) || host || 'IP';
  }
  try { return new URL(url).host; } catch { return 'IP'; }
};

// mode: 'pv' | 'live' | 'out' — sound plays only from the live stage
function shotNode(shot, mode) {
  const n = el('div', 'lyr');
  const tags = el('div', 'tags');
  // status labels are for the operator, never for the projector
  const note = (text, fn) => {
    if (mode === 'out') return;
    const t = el(fn ? 'button' : 'span', 'tag', text);
    if (fn) t.onclick = guard(fn);
    tags.append(t);
    return t;
  };

  // every sound of this shot goes through one bus, so the whole shot can be faded as one
  const bus = () => (n._bus ??= liveBus());
  // playlist shots play their songs and videos one after another instead of all at once
  const queue = queueOf(shot);
  const tracks = [];

  const slides = slidesOf(shot);
  const films = queue.filter(s => s.type === 'video');
  const songPics = songPictures(shot);
  // the sources that take turns on screen
  const turns = [...films, ...(songPics.length ? songPics : slides.length > 1 ? slides : [])];
  if (mode === 'pv' && films.length) note(`▶ Playlist ${queue.length} รายการ`);

  shot.sources.forEach((s, k) => {
    if (s.type === 'audio' || s.type === 'mic') {
      const inList = queue.includes(s);
      if (mode !== 'live') return;
      const a = Object.assign(el('audio'), { autoplay: !inList, preload: 'auto' });
      if (s.type === 'mic') {
        feed(a, s, note, st => meterStream(a, st, bus()));
      } else if (urls.has(s.src)) {
        a.src = urls.get(s.src);
        a.dataset.name = s.name;
        a.dataset.shot = shot.id;
        a.dataset.sid = s.id;
        if (starts.has(s.id)) a.currentTime = starts.get(s.id);
        // in a playlist the list loops as a whole, not each song
        trimMedia(a, s, inList);
        meterElement(a, bus());
        if (inList) {
          // setStage must not start these; runPlaylist does, in order
          a.dataset.pl = 1;
          tracks[queue.indexOf(s)] = a;
        }
      } else {
        return note(`ไม่พบไฟล์ ${s.src}`);
      }
      n.append(a);
      return;
    }

    let m;
    if (s.type === 'pdf') {
      if (!urls.has(s.src)) return note(`ไม่พบไฟล์ ${s.src}`);
      // the current page, drawn once and shown as a picture; setPage swaps it later
      m = el('img');
      m.dataset.sid = s.id;
      pdfPageUrl(s.src, s.page ?? 1).then(u => { m.src = u; }, e => {
        console.error(e);
        note(`เปิด ${s.name} ไม่ได้`);
      });
    } else if (s.type === 'image' || s.type === 'video') {
      const url = urls.get(s.src);
      if (!url) return note(`ไม่พบไฟล์ ${s.src}`);
      m = s.type === 'image'
        ? Object.assign(el('img'), { src: url })
        : Object.assign(el('video'), { src: url, autoplay: true, muted: mode !== 'live', playsInline: true });
      m.dataset.name = s.name;
      m.dataset.shot = shot.id;
      m.dataset.sid = s.id;
      if (s.type === 'video') {
        const inList = queue.includes(s);
        trimMedia(m, s, inList);
        if (starts.has(s.id)) m.currentTime = starts.get(s.id);
        // a queued video waits for its turn
        if (inList && mode !== 'pv') {
          m.autoplay = false;
          m.preload = 'auto';
          m.dataset.pl = 1;
          if (mode === 'live') tracks[queue.indexOf(s)] = m;
        }
        // Preview never plays a video: it holds one still frame (see holdAt), which is
        // all that placing and cropping it needs. Live and Output play.
        if (mode === 'pv') {
          m.addEventListener('loadedmetadata', () => holdFrame(m, s));
          m.autoplay = false;
          m.preload = 'auto';
          m.dataset.hold = 1;
          if (!inList) note(`▶ ${s.name}`);
        }
      }
      if (s.type === 'video' && mode === 'live') meterElement(m, bus());
    } else if (s.type === 'stream') {
      m = streamElement(s, note);
      m.dataset.shot = shot.id;
    } else {
      m = Object.assign(el('video'), { autoplay: true, muted: true, playsInline: true });
      feed(m, s, note);
    }
    const box = el('div', 'src');
    box.dataset.src = s.id;
    if (turns.includes(s)) box.classList.add('slide');
    // first source in the list is on top
    box.style.zIndex = shot.sources.length - k;
    const view = el('div', 'view');
    view.append(m);
    box.append(view);
    // looked up again each time: an undo replaces the project's objects, and a stream reports a
    // new size whenever its quality changes
    const fit = () => { if (cur) applyGeom(box, findShot(shot.id)?.sources.find(x => x.id === s.id) ?? s); };
    const watch = () => { for (const ev of ['load', 'loadedmetadata', 'resize']) m.addEventListener(ev, fit); };
    watch();
    applyGeom(box, s);
    if (s.type === 'stream') box._restream = x => {
      stopStreams(view);
      m._tag?.remove();
      m = streamElement(x, note);
      m.dataset.shot = shot.id;
      view.replaceChildren(m);
      watch();
      applyGeom(box, x);
    };
    n.append(box);
  });

  const list = tracks.filter(Boolean);
  if (mode === 'live' && list.length) {
    // what is on screen follows the queue, and blends as the sound does
    const onPlay = (m, sec) => {
      const now = findShot(shot.id);
      if (!now) return;
      Object.assign(n, { _item: m.dataset.sid, _fade: sec, _at: performance.now() });
      showScene(n, now, mode);
      // videos that had their turn go back to the start, ready for the next round
      setTimeout(() => {
        for (const t of list) {
          if (t.tagName !== 'VIDEO' || t.dataset.sid === n._item) continue;
          t.pause();
          t._fading = false;
          if (Math.abs(t.currentTime - t._in) > 0.05) t.currentTime = t._in;
        }
      }, sec * 1000 + 60);
    };
    n._start = () => { n._pl = runPlaylist(list, shot.playlist ? shot.cross ?? 3 : 0, () => !!shot.plLoop, onPlay); };
  }

  if (turns.length) {
    n.dataset.slides = shot.id;
    // the pictures blend in a group of their own (see .slideGroup), at the height of the top one
    const boxes = [...n.querySelectorAll(':scope > .src.slide')];
    if (boxes.length) {
      const group = el('div', 'slideGroup');
      group.style.zIndex = Math.max(...boxes.map(b => Number(b.style.zIndex)));
      group.append(...boxes);
      n.append(group);
    }
    // set before the scene is on screen, so that all its pictures never flash at once
    showScene(n, shot, mode);
    if (mode === 'pv' && slides.length > 1) note(`⟳ วนภาพ ${slides.length} ภาพ`);
  }
  n.append(tags);
  return n;
}

// apply a per-layer selection to a stage; only layers that changed transition
function setStage(st, ids, ms, mode) {
  ids.forEach((id, i) => {
    if (st.cur[i] === id) return;
    st.cur[i] = id;
    const old = st.nodes[i];
    const node = id ? shotNode(findShot(id), mode) : null;
    st.nodes[i] = node;

    if (node) {
      // layer 1 is on top
      node.style.zIndex = ids.length - i;
      node.style.setProperty('--i', i);
      node.style.transition = `opacity ${ms}ms ease-in-out`;
      node.style.opacity = ms ? 0 : 1;
      st.el.append(node);
      for (const m of node.querySelectorAll('video:not([data-hold]):not([data-pl]), audio:not([data-pl])')) tryPlay(m);
      node._start?.();
      if (ms) {
        node.offsetWidth;
        node.style.opacity = 1;
        fadeBus(node, 0, 1, ms);
      }
    }
    if (old) {
      old.style.transition = `opacity ${ms}ms ease-in-out`;
      old.style.opacity = 0;
      // the countdown should already follow the incoming shot
      old.dataset.out = 1;
      if (ms) fadeBus(old, null, 0, ms);
      // an outgoing shot with sound stays (invisible) until its fade-out is done
      setTimeout(() => {
        stopStreams(old);
        dropAudio(old);
        old.remove();
      }, ms);
    }
  });
}

function pushLive(ms) {
  setStage(stages.live, sel.live, ms, 'live');
  if (stages.out) setStage(stages.out, sel.live, ms, 'out');
}

// rebuild every on-screen copy of the shots matching pred (file videos restart)
function rerender(pred) {
  for (const st of Object.values(stages)) {
    st.cur.forEach((id, i) => {
      if (id && pred(findShot(id))) st.cur[i] = undefined;
    });
  }
  setStage(stages.pv, sel.pv, 0, 'pv');
  pushLive(0);
}

// move/resize/crop in place, without restarting anything
function regeom(s) {
  for (const st of Object.values(stages)) {
    for (const box of st.el.querySelectorAll(`[data-src="${s.id}"]`)) applyGeom(box, s);
  }
  placeGizmo();
}

function setTrans(t) {
  trans = t === 'smooth' ? 'smooth' : 'cut';
  for (const b of document.querySelectorAll('.trans')) b.classList.toggle('active', b.dataset.t === trans);
}

function go() {
  if (!cur) return;
  actx?.resume();
  sel.live = [...sel.pv];
  pushLive(trans === 'smooth' ? FADE_MS : 0);
  // a GO from the remote, after a refresh that reopened the project by itself, may come
  // before anyone has clicked this page, and then the browser keeps the sound off
  setTimeout(() => { if (actx && actx.state !== 'running') showUnmute(); }, 400);
  // the start positions picked on Preview have now been used
  starts.clear();
  mark();
}

/* ---------- picture loop: a scene's pictures take turns ---------- */

const SLIDE_SEC = 5;
const SLIDE_FADE = 1.5;
// how often the loop looks at the clock: often enough that every turn lasts the same to the eye
const SLIDE_TICK = 50;
// when each looping scene on Live began: Output, and any copy rebuilt later, follow the same clock
const slideStart = new Map();

const slidesOf = shot => (shot?.slides ? shot.sources.filter(s => s.type === 'image') : []);

// show one picture of the loop in this copy of the scene, and hide the others
function showSlide(node, shot, mode) {
  // a picture whose file is missing has no box, and takes no turn
  const boxes = slidesOf(shot).map(s => node.querySelector(`[data-src="${s.id}"]`)).filter(Boolean);
  if (!boxes.length) return;
  const sec = shot.slideSec ?? SLIDE_SEC;
  let k;
  if (mode === 'pv') {
    // Preview holds still, on the picture being edited so that it can be placed
    k = Math.max(0, boxes.findIndex(b => edit?.shotId === shot.id && b.dataset.src === edit.srcId));
  } else {
    if (!slideStart.has(shot.id)) slideStart.set(shot.id, performance.now());
    k = Math.floor((performance.now() - slideStart.get(shot.id)) / (sec * 1000)) % boxes.length;
  }
  node.style.setProperty('--fade', mode === 'pv' ? '0s' : `${Math.min(shot.slideFade ?? SLIDE_FADE, sec)}s`);
  const next = mode === 'pv' ? -1 : (k + 1) % boxes.length;
  boxes.forEach((b, i) => {
    b.classList.toggle('slideOff', i !== k);
    b.classList.toggle('slideNext', i !== k && i === next);
  });
}

// in this copy of the scene, show the sources whose turn it is and hide the others
function showScene(node, shot, mode) {
  const box = id => node.querySelector(`[data-src="${id}"]`);
  const queue = queueOf(shot);
  const films = queue.filter(s => s.type === 'video');
  const pics = songPictures(shot);
  if (!films.length && !pics.length) return showSlide(node, shot, mode);

  // what the queue is at; Preview shows the one being edited, else where the queue starts
  const picked = mode === 'pv' && edit?.shotId === shot.id ? shot.sources.find(s => s.id === edit.srcId) : null;
  const item = mode === 'pv' ? (queue.includes(picked) ? picked : leadOf(queue))
    : queue.find(s => s.id === node._item) ?? queue[0];
  const loop = pics.filter(p => box(p.id));
  const on = new Set();
  const next = new Set();
  let slideSec = 0;
  if (picked && loop.includes(picked)) {
    on.add(picked.id);
  } else if (item?.type === 'video') {
    on.add(item.id);
  } else if (item && loop.length) {
    const id = pictureFor(shot, item, pics);
    if (id) {
      on.add(id);
    } else {
      // the picture loop runs while the song plays
      const sec = shot.slideSec ?? SLIDE_SEC;
      if (!slideStart.has(shot.id)) slideStart.set(shot.id, performance.now());
      const k = mode === 'pv' ? 0 : Math.floor((performance.now() - slideStart.get(shot.id)) / (sec * 1000)) % loop.length;
      on.add(loop[k].id);
      next.add(loop[(k + 1) % loop.length].id);
      slideSec = Math.min(shot.slideFade ?? SLIDE_FADE, sec);
    }
  }
  // the next video is kept ready, so its first frame is there the moment it is wanted
  const after = films[(films.findIndex(s => s.id === item?.id) + 1) % films.length];
  if (after && mode !== 'pv') next.add(after.id);
  // a change of item takes as long as the sound's crossfade
  const changing = performance.now() - (node._at ?? -1e9) < (node._fade ?? 0) * 1000 + 100;
  node.style.setProperty('--fade', mode === 'pv' ? '0s' : `${changing ? node._fade : slideSec}s`);
  for (const s of [...films, ...pics]) {
    const b = box(s.id);
    b?.classList.toggle('slideOff', !on.has(s.id));
    b?.classList.toggle('slideNext', !on.has(s.id) && next.has(s.id));
  }
}

// Output has no queue of its own: its videos do what the ones on Live do
function followLive(node, shot) {
  const live = stages.live?.el.querySelector(`.lyr[data-slides="${shot.id}"]:not([data-out])`);
  if (!live) return;
  Object.assign(node, { _item: live._item, _fade: live._fade, _at: live._at });
  for (const v of node.querySelectorAll('video[data-pl]')) {
    const a = live.querySelector(`video[data-sid="${v.dataset.sid}"]`);
    if (!a) continue;
    if (!a.paused && v.paused) v.play().catch(() => {});
    else if (a.paused && !v.paused) v.pause();
    if (!v.seeking && Math.abs(v.currentTime - a.currentTime) > (a.paused ? 0.1 : 0.4)) v.currentTime = a.currentTime;
  }
}

function slideTick() {
  if (!cur) return;
  // a scene that has left Live starts from its first picture next time
  for (const id of slideStart.keys()) if (!stages.live?.cur.includes(id)) slideStart.delete(id);
  for (const [mode, st] of Object.entries(stages)) {
    // a scene that is fading out keeps the picture it had
    for (const node of st.el.querySelectorAll('.lyr[data-slides]:not([data-out])')) {
      const shot = findShot(node.dataset.slides);
      if (!shot) continue;
      if (mode === 'out') followLive(node, shot);
      showScene(node, shot, mode);
    }
  }
}

/* ---------- blackout: output to black, sound faded out ---------- */

// what is live keeps running underneath, so coming back is instant and in step
let black = false;

function setBlack(on) {
  black = on;
  const out = stages.out?.el;
  if (out) {
    out.style.transition = `opacity ${BLACK_MS}ms`;
    out.style.opacity = on ? 0 : 1;
  }
  $('liveStage').classList.toggle('black', on);
  $('blackBtn').classList.toggle('on', on);
  $('blackBtn').textContent = on ? 'กลับมา' : 'จอดำ';
  if (master) ramp(master, null, on ? 0 : 1, BLACK_SOUND_MS / 1000);
}

/* ---------- lower the music (someone is about to speak) ---------- */

const DUCK = 0.2;
// the music eases down over this long rather than jumping
const DUCK_MS = 1500;
let duck = false;

function setDuck(on) {
  duck = on;
  $('duckBtn').classList.toggle('on', on);
  $('duckBtn').textContent = on ? 'เสียงปกติ' : 'ลดเสียง';
  for (const m of stages.live?.el.querySelectorAll('video, audio') ?? []) {
    if (m._duck) ramp(m._duck, null, on ? DUCK : 1, DUCK_MS / 1000);
  }
}

/* ---------- level: every file, and every part of a file, plays at about the same loudness ---------- */

// Each file is measured once (its average loudness, silence left out) and played with the
// gain that brings it to LEVEL_DB. Each file also gets a gain for every half second, so
// its quiet and loud parts can come out even too. Quiet parts are lifted only as far as their
// peaks allow, so nothing clips, and nothing is moved by more than LEVEL_MAX dB.
const LEVEL_DB = -18;
const LEVEL_MAX = 12;
const LEVEL_PEAK = -1.5;
// seconds per step of a file's gain curve
const LEVEL_STEP = 0.5;
// bigger files are not measured: decoding one takes too much memory
const LEVEL_SIZE = 150e6;
const LEVEL_KEY = 'sgtbs-level3';
// src -> { db, env }: db = dB to apply to the whole file (NaN = nothing), env = the
// gain of each step; and the pending measurements
const levels = new Map();
const levelJobs = new Map();
let levelQueue = Promise.resolve();

// both off unless ticked: level = every file at the same loudness,
// flat = the quiet and loud parts of one file at the same loudness
const levelAcross = s => s?.level === true;
const levelWithin = s => (s?.type === 'video' || s?.type === 'audio') && s.flat === true;
const dbOf = x => 10 * Math.log10(x || 1e-12);
const clampDb = x => Math.max(-LEVEL_MAX, Math.min(LEVEL_MAX, x));

// gain (dB) of a curve at a time, between its steps
function envAt(env, t) {
  const x = Math.max(0, t / LEVEL_STEP);
  const k = Math.min(env.length - 1, Math.floor(x));
  const next = env[Math.min(env.length - 1, k + 1)];
  return env[k] + (next - env[k]) * Math.min(1, x - k);
}

// seconds ahead of the picture the gain is set for, so a loud part is already lowered
const LEVEL_AHEAD = 0.25;
const levelDb = (m, t) => {
  const s = srcOf(m);
  const lv = levels.get(s?.src);
  if (!lv) return 0;
  const whole = lv.db || 0;
  // flat but not level: the file keeps its own overall loudness
  if (levelWithin(s) && lv.env) return clampDb(envAt(lv.env, t) - (levelAcross(s) ? 0 : whole));
  return levelAcross(s) ? whole : 0;
};
const levelGain = m => 10 ** (levelDb(m, m.currentTime || 0) / 20);

// the gain follows the file's own time
function levelFollow(m) {
  const set = (t, sec) => {
    if (m._lvl && levels.get(srcOf(m)?.src)?.env) ramp(m._lvl, null, 10 ** (levelDb(m, t) / 20), sec);
  };
  m.addEventListener('timeupdate', () => set(m.currentTime + LEVEL_AHEAD, LEVEL_AHEAD));
  m.addEventListener('seeking', () => set(m.currentTime, 0.05));
}

// per half second: mean square and peak of a decoded file
function windows(buf) {
  const win = Math.round(buf.sampleRate * LEVEL_STEP);
  const ch = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i));
  const ms = [];
  const pk = [];
  for (let at = 0; at + win <= buf.length; at += win) {
    let sum = 0;
    let peak = 0;
    for (const d of ch) {
      for (let i = at; i < at + win; i++) {
        const v = d[i];
        sum += v * v;
        if (v > peak) peak = v;
        else if (-v > peak) peak = -v;
      }
    }
    ms.push(sum / (win * ch.length));
    pk.push(dbOf(peak * peak));
  }
  return { ms, pk };
}

const mean = a => a.reduce((p, x) => p + x, 0) / a.length;

// the average loudness of the parts that are not silence: first those above -60 dB, then
// those within 10 dB of what is left
function loudness(ms) {
  let live = ms.filter(x => dbOf(x) > -60);
  if (!live.length) return null;
  live = live.filter(x => dbOf(x) > dbOf(mean(live)) - 10);
  return dbOf(mean(live));
}

// one gain for the whole file
function wholeGain({ ms, pk }) {
  const loud = loudness(ms);
  if (loud === null) return NaN;
  let db = clampDb(LEVEL_DB - loud);
  // a boost may not push the peaks over the ceiling
  if (db > 0) db = Math.max(0, Math.min(db, LEVEL_PEAK - Math.max(...pk)));
  return db;
}

// a gain for every step: the loudness of about 2.5 s around it, smoothed; pauses keep the
// gain of the speech beside them, so room noise is not lifted
function gainCurve({ ms, pk }) {
  const loud = loudness(ms);
  if (loud === null) return null;
  const on = ms.map(x => dbOf(x) > Math.max(-50, loud - 28));
  let g = ms.map((_, i) => {
    let sum = 0;
    let n = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(ms.length - 1, i + 2); j++) {
      if (on[j]) { sum += ms[j]; n++; }
    }
    return n ? clampDb(LEVEL_DB - dbOf(sum / n)) : null;
  });
  const first = g.find(x => x !== null) ?? 0;
  let last = first;
  g = g.map(x => (last = x ?? last));
  for (let pass = 0; pass < 2; pass++) {
    g = g.map((_, i) => mean(g.slice(Math.max(0, i - 1), i + 2)));
  }
  return g.map((x, i) => {
    if (x > 0) x = Math.max(0, Math.min(x, LEVEL_PEAK - Math.max(...pk.slice(Math.max(0, i - 1), i + 2))));
    return Math.round(x * 10) / 10;
  });
}

async function levelOfFile(file) {
  const key = `${LEVEL_KEY}:${file.name}:${file.size}:${file.lastModified}`;
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (saved) return { db: saved.db ?? NaN, env: saved.env };
  } catch { /* measured again */ }
  const out = { db: NaN };
  if (file.size > LEVEL_SIZE) return out;
  try {
    // decoded at a low rate: plenty for loudness, and a long video stays small
    const ctx = new OfflineAudioContext(2, 1, 16000);
    const w = windows(await ctx.decodeAudioData(await file.arrayBuffer()));
    out.db = wholeGain(w);
    out.env = gainCurve(w) ?? undefined;
  } catch { /* no sound in it, or not decodable */ }
  try {
    localStorage.setItem(key, JSON.stringify({ db: Number.isNaN(out.db) ? null : out.db, env: out.env }));
  } catch { /* storage full: measured again next time */ }
  return out;
}

// start measuring a source's file (one at a time); safe to call again
function levelOf(s) {
  if (!s?.src || !isFileType(s) || levelJobs.has(s.src)) return;
  const dir = cur.dir;
  const job = levelQueue.then(async () => {
    let lv = { db: NaN };
    try { lv = await levelOfFile(await fileAt(dir, s.src)); } catch { /* file missing */ }
    if (cur?.dir !== dir) return;
    levels.set(s.src, lv);
    applyLevels(s.src);
    if (editSrc()?.src === s.src) renderInsp();
  });
  levelJobs.set(s.src, job);
  levelQueue = job.catch(() => {});
}

const isFileType = s => s.type === 'audio' || s.type === 'video';
const levelAll = () => allShots().flatMap(sh => sh.sources).forEach(levelOf);

// ramp the files now playing to their gain (src = only that file's copies)
function applyLevels(src) {
  for (const m of stages.live?.el.querySelectorAll('video, audio') ?? []) {
    if (!m._lvl || (src && srcOf(m)?.src !== src)) continue;
    ramp(m._lvl, null, 10 ** (levelDb(m, (m.currentTime || 0) + LEVEL_AHEAD) / 20), 0.3);
  }
}

// the two checkboxes of a file
for (const [id, key] of [['lvlAcross', 'level'], ['lvlWithin', 'flat']]) {
  $(id).onchange = guard(async () => {
    const s = editSrc();
    if ($(id).checked) s[key] = true;
    else delete s[key];
    applyLevels(s.src);
    await save();
    renderInsp();
  });
}

// what the inspector says about a file
function levelText(s) {
  if (!levelAcross(s) && !levelWithin(s)) return '';
  const lv = levels.get(s.src);
  if (!lv) return 'กำลังวัดระดับเสียง…';
  const sign = x => `${x > 0 ? '+' : '−'}${Math.abs(x).toFixed(1)}`;
  if (levelWithin(s) && lv.env) {
    const lo = Math.min(...lv.env);
    const hi = Math.max(...lv.env);
    return `ปรับเสียงตลอดทั้งไฟล์ ${sign(lo)} ถึง ${sign(hi)} dB`;
  }
  if (Number.isNaN(lv.db)) return 'ไม่ได้วัดระดับเสียง';
  return lv.db ? `ปรับเสียง ${sign(lv.db)} dB` : 'ระดับเสียงพอดีแล้ว';
}

function toggleDuck() {
  if (!cur) return;
  actx?.resume();
  setDuck(!duck);
  sendState();
}

function toggleBlack() {
  if (!cur) return;
  actx?.resume();
  setBlack(!black);
  sendState();
}

/* ---------- live audio: routing + level meter ---------- */

const DB_FLOOR = -60;
let actx = null;
let master = null;
// one analyser per channel (L, R)
let analysers = [];

// built on first use: browsers only start audio after a user gesture
function audioGraph() {
  if (!actx) {
    actx = new AudioContext();
    // explicit stereo so a mono source reads on both bars
    master = new GainNode(actx, { channelCount: 2, channelCountMode: 'explicit' });
    const split = new ChannelSplitterNode(actx, { numberOfOutputs: 2 });
    if (black) master.gain.value = 0;
    master.connect(actx.destination);
    master.connect(split);
    analysers = [0, 1].map(ch => {
      const a = new AnalyserNode(actx, { fftSize: 1024 });
      split.connect(a, ch);
      return a;
    });
  }
  actx.resume();
  return actx;
}

// everything audible on Live goes through master, so the meter shows the real mix
// one per live shot node: element -> its own gain -> shot bus -> master
function liveBus() {
  const b = new GainNode(audioGraph());
  b.connect(master);
  return b;
}

function meterElement(m, bus) {
  const ctx = audioGraph();
  m._an = ctx.createMediaElementSource(m);
  m._gain = new GainNode(ctx);
  // files only: a microphone keeps its level when the music is lowered
  m._duck = new GainNode(ctx, { gain: duck ? DUCK : 1 });
  m._lvl = new GainNode(ctx, { gain: levelGain(m) });
  levelFollow(m);
  m._an.connect(m._gain).connect(m._duck).connect(m._lvl).connect(bus);
  // with a gain to fade, a looping file loops by hand so it can fade out and back in
  if (m._loop) m.loop = false;
}

function meterStream(m, st, bus) {
  // the graph plays it; unmuted, the element would play it a second time
  m.muted = true;
  const ctx = audioGraph();
  m._an = ctx.createMediaStreamSource(st);
  m._gain = new GainNode(ctx);
  m._an.connect(m._gain).connect(bus);
}

function ramp(gainNode, from, to, sec) {
  const g = gainNode.gain;
  const t = actx.currentTime;
  g.cancelScheduledValues(t);
  g.setValueAtTime(from ?? g.value, t);
  g.linearRampToValueAtTime(to, t + sec);
}

// how long a looping song takes to fade out before it starts over, and to fade back in
const LOOP_FADE = 2;
// a quarter of a short song at most, so most of it still plays at full level
const loopFade = m => Math.min(LOOP_FADE, (endOf(m) - (m._in ?? 0)) / 4 || 0);

// an S-shaped fade: a straight ramp sounds like it drops away too soon
function sCurve(gainNode, from, to, sec) {
  const g = gainNode.gain;
  const t = actx.currentTime;
  g.cancelScheduledValues(t);
  if (!(sec > 0.05)) return g.setValueAtTime(to, t);
  const c = new Float32Array(64);
  for (let i = 0; i < c.length; i++) c[i] = from + (to - from) * (1 - Math.cos(Math.PI * i / (c.length - 1))) / 2;
  g.setValueCurveAtTime(c, t, sec);
}

function smoothRamp(gainNode, to, sec) {
  sCurve(gainNode, gainNode.gain.value, to, sec);
}

// fade all sound of a live shot node; from null = from wherever it is now
function fadeBus(node, from, to, ms) {
  if (node._bus) sCurve(node._bus, from ?? node._bus.gain.value, to, ms / 1000);
}

// play tracks (songs and videos) in order, overlapping each change by `cross` seconds
// (0 = back to back); loop() is asked at the end of the list, so the option can change while it
// plays. onPlay(track, sec) hears of each change and how long it takes.
// Returns { tracks, jump(k) } to switch straight to track k.
function runPlaylist(tracks, cross, loop, onPlay) {
  // only the watcher of the most recently started track may hand over
  let gen = 0;
  const play = (k, again, sec = 0) => {
    const my = ++gen;
    const a = tracks[k];
    if (again) a.currentTime = a._in ?? 0;
    tryPlay(a);
    onPlay?.(a, sec);
    const watch = () => {
      if (my !== gen || !a.isConnected) return;
      const last = k === tracks.length - 1;
      if (last && !loop()) return;
      // a lone looping song just starts over; nothing to crossfade with
      const solo = tracks.length === 1;
      // overlap is capped so a short track is never all crossfade
      const x = solo ? 0 : Math.min(cross, (endOf(a) - a._in) / 2 || 0);
      if (solo && !isDone(a)) {
        const f = loopFade(a);
        if (!a._fading && f > 0 && endOf(a) - a.currentTime <= f) {
          a._fading = true;
          smoothRamp(a._gain, 0, endOf(a) - a.currentTime);
        }
        return;
      }
      if (!isDone(a) && !(x > 0 && endOf(a) - a.currentTime <= x)) return;
      a.removeEventListener('timeupdate', watch);
      a.removeEventListener('ended', watch);
      const nxt = tracks[last ? 0 : k + 1];
      if (solo) {
        a._fading = false;
        smoothRamp(a._gain, 1, loopFade(a));
      } else if (isDone(a)) {
        ramp(nxt._gain, 1, 1, 0);
      } else {
        ramp(a._gain, 1, 0, x);
        ramp(nxt._gain, 0, 1, x);
      }
      play(last ? 0 : k + 1, true, solo || isDone(a) ? 0 : x);
    };
    a.addEventListener('timeupdate', watch);
    a.addEventListener('ended', watch);
  };
  play(0, false);
  return {
    tracks,
    jump(k) {
      if (!tracks[k]) return;
      for (const t of tracks) {
        t.pause();
        t._fading = false;
        ramp(t._gain, 1, 1, 0);
      }
      play(k, true);
    },
  };
}

// Start a media element. Without a click on this page first, the browser refuses to
// play sound: remember which ones were refused and offer a button that starts them.
function tryPlay(m) {
  m.play().then(() => { delete m.dataset.blocked; }, e => {
    if (e.name !== 'NotAllowedError') return;
    m.dataset.blocked = 1;
    showUnmute();
  });
}

function showUnmute() {
  $('unmute').hidden = false;
}

// runs inside the click, which is what the browser waits for
function unmute() {
  $('unmute').hidden = true;
  audioGraph();
  for (const st of Object.values(stages)) {
    for (const m of st.el.querySelectorAll('[data-blocked]')) tryPlay(m);
  }
}

function dropAudio(root) {
  for (const m of root.querySelectorAll('video, audio')) {
    m.pause();
    m._an?.disconnect();
    m._gain?.disconnect();
    m._duck?.disconnect();
    m._lvl?.disconnect();
  }
  for (const n of root.matches('.lyr') ? [root] : root.querySelectorAll('.lyr')) n._bus?.disconnect();
}

const meterBuf = new Float32Array(1024);
const meterLvl = [0, 0];
const meterHold = [0, 0];

let meterAt = 0;

function meterTick(now = 0) {
  requestAnimationFrame(meterTick);
  // seconds since the last frame, so fall speed does not depend on frame rate
  const dt = Math.min(0.5, (now - meterAt) / 1000);
  meterAt = now;
  document.querySelectorAll('#meter .bar').forEach((bar, ch) => {
    let pk = 0;
    if (cur && analysers[ch]) {
      analysers[ch].getFloatTimeDomainData(meterBuf);
      for (const v of meterBuf) pk = Math.max(pk, Math.abs(v));
    }
    const db = pk ? 20 * Math.log10(pk) : -Infinity;
    const p = Math.max(0, Math.min(1, 1 - db / DB_FLOOR));
    // jump up instantly, fall back slowly; the peak line lingers longer
    meterLvl[ch] = Math.max(p, meterLvl[ch] - 1.5 * dt);
    meterHold[ch] = Math.max(meterLvl[ch], meterHold[ch] - 0.3 * dt);
    bar.firstElementChild.style.height = pct(1 - meterLvl[ch]);
    bar.lastElementChild.style.bottom = pct(meterHold[ch]);
    bar.classList.toggle('clip', db >= -0.1);
  });
}

/* ---------- output window (projector) ---------- */

async function openOutput() {
  if (outWin && !outWin.closed) {
    outWin.close();
    return;
  }
  let feat = 'popup,width=960,height=540';
  // put it fullscreen on a second display when the browser lets us
  if ('getScreenDetails' in window) {
    try {
      const sd = await getScreenDetails();
      const scr = sd.screens.find(x => x !== sd.currentScreen);
      if (scr) feat = `popup,fullscreen,left=${scr.availLeft},top=${scr.availTop},width=${scr.availWidth},height=${scr.availHeight}`;
    } catch (e) {
      if (e.name !== 'NotAllowedError') throw e;
    }
  }
  // a fresh address each time, so the browser never shows an old copy of the page
  if (!window.open(`output.html?t=${Date.now()}`, 'sgtobs-output', feat)) throw new Error('Browser บล็อก popup — อนุญาต popup สำหรับหน้านี้ก่อน');
}

// called by output.html once it has loaded
function outputReady(w) {
  outWin = w;
  keepAwake(w);
  $('outBtn').classList.add('on');
  $('outBtn').textContent = 'ปิดจอ Output';
  $('fullBtn').hidden = false;
  attachOutput();
  // this window stays visible on the projector, so its timer keeps time even when the control
  // page is minimised and the browser slows that page's own timers down
  w.setInterval(slideTick, SLIDE_TICK);
}

function outputClosed() {
  outWin = null;
  // its players run in this page, so they would go on downloading without the window
  if (stages.out) stopStreams(stages.out.el);
  delete stages.out;
  $('outBtn').classList.remove('on');
  $('outBtn').textContent = 'เปิดจอ Output';
  $('fullBtn').hidden = true;
}

// Browsers only let a window go fullscreen from a click inside that window. Some let
// the click on this page count; otherwise bring the Output window forward with its own button.
async function outputFull() {
  if (!outWin || outWin.closed) return;
  try {
    await outWin.document.documentElement.requestFullscreen();
  } catch {
    outWin.focus();
    toast('กดปุ่ม "⛶ เต็มจอ" บนจอ Output (หรือดับเบิลคลิกที่จอนั้น)');
  }
}

// mirror the current live stage into the output window
function attachOutput() {
  if (!outWin || outWin.closed || !cur) return;
  const d = outWin.document;
  d.documentElement.style.setProperty('--ar', cur.data.canvas.width / cur.data.canvas.height);
  stages.out = makeStage(d.getElementById('stage'));
  stages.out.el.replaceChildren();
  setStage(stages.out, sel.live, 0, 'out');
  setBlack(black);
  // a network stream has its own clock in every player, so it is left where it starts
  for (const a of stages.live.el.querySelectorAll('.src video[src]:not([data-stream])')) {
    const b = stages.out.el.querySelector(`[data-src="${a.closest('.src').dataset.src}"] video`);
    if (b) b.currentTime = a.currentTime;
  }
}

/* ---------- layers / shots ---------- */

// what a scene mostly is, to tint its tile: its first picture source, else its first source
const tileKind = shot => (shot.sources.find(s => VISUAL.includes(s.type)) ?? shot.sources[0])?.type ?? 'empty';

/* ---------- scene pictures: what a tile shows ---------- */

const THUMB_W = 160;
// a picture per file (or per PDF page), and the last one seen per camera, screen or stream
const frames = new Map();
// one file is read at a time, so that a project full of videos does not decode them all at once
let frameQueue = Promise.resolve();

const FILE_KINDS = ['image', 'video', 'pdf'];
const frameKey = s => (s.type === 'video' ? `${s.src}@${s.trimIn ?? 0}@${s.cover ?? ''}` : s.type === 'pdf' ? `${s.src}#${s.page ?? 1}` : s.type === 'image' ? s.src : s.id);
// what a tile says while it has no picture
const NO_PICTURE = { image: 'IMG', video: 'VDO', pdf: 'PDF', camera: 'CAM', screen: 'จอ', stream: 'IP', audio: '♪', mic: 'MIC', empty: '–' };

const small = (pic, w, h) => {
  const c = document.createElement('canvas');
  c.width = THUMB_W * 2;
  c.height = Math.max(1, Math.round(c.width * h / w));
  c.getContext('2d').drawImage(pic, 0, 0, c.width, c.height);
  return c;
};

const loaded = (node, event) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timeout')), 8000);
  node.addEventListener(event, () => { clearTimeout(timer); resolve(); }, { once: true });
  node.addEventListener('error', () => { clearTimeout(timer); reject(new Error('unreadable')); }, { once: true });
});

// nothing on it but black, or nearly
function isDark(canvas) {
  const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  let lit = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] && Math.max(d[i], d[i + 1], d[i + 2]) > 48) lit++;
  return lit < d.length / 4 * 0.01;
}

async function loadFrame(s, url) {
  if (s.type === 'video') {
    const v = Object.assign(document.createElement('video'), { muted: true, preload: 'auto', playsInline: true, src: url });
    try {
      await loaded(v, 'loadeddata');
      // a frame picked by hand (see openCover) is taken as it is, dark or not
      if (s.cover != null) {
        v.currentTime = Math.max(0, Math.min(s.cover, (v.duration || s.cover) - 0.05));
        await loaded(v, 'seeked');
        return small(v, v.videoWidth, v.videoHeight);
      }
      // the frame the video starts on. Many open on black or fade in from it, so look further
      // until there is something to see; a video that stays black keeps its first frame
      const from = s.trimIn ?? 0;
      const end = Number.isFinite(v.duration) ? v.duration - (s.trimOut ?? 0) : from + 60;
      let first = null;
      for (const ahead of [0.1, 1.5, 3, 6, (end - from) / 4]) {
        v.currentTime = Math.max(0, Math.min(from + ahead, end - 0.1));
        await loaded(v, 'seeked');
        const frame = small(v, v.videoWidth, v.videoHeight);
        frame.at = v.currentTime;
        if (!isDark(frame)) return frame;
        first ??= frame;
      }
      return first;
    } finally {
      v.removeAttribute('src');
      v.load();
    }
  }
  const img = new Image();
  img.src = s.type === 'pdf' ? await pdfPageUrl(s.src, s.page ?? 1) : url;
  await img.decode();
  return small(img, img.naturalWidth, img.naturalHeight);
}

// a camera, screen or stream is pictured only while a stage is showing it: nothing is opened
// just to draw a tile, and the last picture stays when it leaves the stage
function captureFrame(s) {
  const m = document.querySelector(`#liveStage .src[data-src="${s.id}"] .view > *, #pvStage .src[data-src="${s.id}"] .view > *`);
  const w = m?.videoWidth || m?.naturalWidth;
  const h = m?.videoHeight || m?.naturalHeight;
  if (w && h) frames.set(s.id, small(m, w, h));
}

function frameOf(s) {
  if (!FILE_KINDS.includes(s.type)) {
    captureFrame(s);
    return frames.get(s.id);
  }
  const key = frameKey(s);
  const url = urls.get(s.src);
  // a file not there (yet) is asked for again next time; one that cannot be read is not
  if (url && !frames.has(key)) {
    frames.set(key, null);
    const project = cur;
    frameQueue = frameQueue.then(async () => {
      if (cur !== project) return;
      const frame = await loadFrame(s, url);
      if (cur !== project) return;
      frames.set(key, frame);
      drawThumbs();
      if (s.type === 'video') holdPreview(s);
    }).catch(e => {
      console.warn('no picture for', s.name, e);
      // a browser may hold back loading in a tab that is not in view: ask again later
      if (e.message === 'timeout') setTimeout(() => frames.delete(key), 20000);
    });
  }
  return frames.get(key);
}

// The still frame Preview holds a video on: where it will start, if that was moved on the time
// bar; else the picture on its tile. Live starts from the beginning whichever it is
const holdAt = s => starts.get(s.id) ?? s.cover ?? frames.get(frameKey(s))?.at ?? trimIn(s);

function holdFrame(v, s) {
  const t = holdAt(s);
  v.currentTime = Math.max(0, Math.min(t, (v.duration || t + 0.05) - 0.05));
}

// the picture of a video has changed: Preview follows, without building the scene again
function holdPreview(s) {
  for (const v of stages.pv?.el.querySelectorAll(`video[data-sid="${s.id}"]`) ?? []) holdFrame(v, s);
}

// the video a queue is pictured by: one that was given a cover, else what it starts with
const leadOf = queue => queue.find(s => s.cover != null) ?? queue[0];

// the scene as it looks on screen, small: its pictures in place, one of them for a picture loop
function drawThumb(canvas, shot) {
  const k = canvas.width / cur.data.canvas.width;
  const g = canvas.getContext('2d');
  const slides = slidesOf(shot);
  const queue = queueOf(shot);
  const pics = songPictures(shot);
  const first = leadOf(queue);
  const firstPic = pics.length && first?.type === 'audio' ? pictureFor(shot, first, pics) ?? pics[0].id : null;
  // sources that wait for a later turn
  const waiting = s => (pics.includes(s) ? s.id !== firstPic
    : queue.includes(s) && s.type === 'video' ? s !== first : slides.indexOf(s) > 0);
  let drawn = false;
  g.clearRect(0, 0, canvas.width, canvas.height);
  // from the back: the first source in the list is on top
  for (const s of [...shot.sources].reverse()) {
    if (!VISUAL.includes(s.type) || waiting(s)) continue;
    const pic = frameOf(s);
    if (!pic) continue;
    const c = s.crop;
    const sx = pic.width * c.l / 100;
    const sy = pic.height * c.t / 100;
    const sw = pic.width * (100 - c.l - c.r) / 100;
    const sh = pic.height * (100 - c.t - c.b) / 100;
    if (sw <= 0 || sh <= 0) continue;
    const fit = Math.min(s.w / sw, s.h / sh);
    g.drawImage(pic, sx, sy, sw, sh, (s.x + (s.w - sw * fit) / 2) * k, (s.y + (s.h - sh * fit) / 2) * k, sw * fit * k, sh * fit * k);
    drawn = true;
  }
  canvas.parentElement.classList.toggle('pictured', drawn);
}

function fillThumb(th, shot) {
  const kind = tileKind(shot);
  const canvas = document.createElement('canvas');
  canvas.className = 'pic';
  canvas.width = THUMB_W;
  canvas.height = Math.round(THUMB_W * cur.data.canvas.height / cur.data.canvas.width);
  th.append(el('span', `ph ${kind}`, NO_PICTURE[kind] ?? NO_PICTURE.empty), canvas);
  drawThumb(canvas, shot);
}

// once a second: a live camera moves, and a picture may have been moved or cropped
function drawThumbs() {
  if (!cur) return;
  for (const t of document.querySelectorAll('#layers .shot[data-id]')) {
    const canvas = t.querySelector('.pic');
    const shot = canvas && findShot(t.dataset.id);
    if (shot) drawThumb(canvas, shot);
  }
}

function selectShot(i, id) {
  sel.pv[i] = id;
  setStage(stages.pv, sel.pv, 0, 'pv');
  edit = id ? { shotId: id, srcId: null } : null;
  mark();
  renderInsp();
}

function shotTile(i, shot) {
  const id = shot?.id ?? null;
  const t = el('div', 'shot');
  t.dataset.layer = i;
  t.dataset.id = id ?? '';

  if (!shot) t.classList.add('none');
  const th = el('div', 'thumb');
  if (!shot) th.append(el('span', 'off', '⦸'));
  if (shot) {
    // a small picture of the scene, under a bar tinted by what the scene is
    t.dataset.kind = tileKind(shot);
    t.title = shot.note ? `${shot.name}\n✎ ${shot.note}` : shot.name;
    t.classList.toggle('noted', !!shot.note);
    fillThumb(th, shot);
    if (shot.sources.length > 1) th.append(el('span', 'count', shot.sources.length));
  }
  const hk = getHotkey(i, shot);
  if (hk) th.append(el('span', 'hk', keyLabel(hk)));
  t.append(th, el('span', 'name', shot ? shot.name : 'ว่าง'));

  t.onclick = () => selectShot(i, id);
  t.oncontextmenu = e => {
    e.preventDefault();
    openShotMenu(e, i, shot);
  };

  if (shot) {
    t.ondblclick = () => showInsp(true);
    // dragged along its row to reorder, or onto another layer's row to move it there
    t.draggable = true;
    t.ondragstart = e => sceneDragStart(e, t, i, shot);
    t.ondragend = () => sceneDragEnd(true);
    const rm = el('button', 'rm', '×');
    rm.title = 'ลบ scene';
    rm.onclick = guard(async e => {
      e.stopPropagation();
      if (await askDelete(`ลบ scene "${shot.name}"?`, sceneDetail(shot))) await removeShot(i, id);
    });
    // shown on touch screens only, where there is no right click
    const more = el('button', 'more', '⋯');
    more.title = 'เมนู';
    more.onclick = e => {
      e.stopPropagation();
      const r = more.getBoundingClientRect();
      openShotMenu({ clientX: r.left, clientY: r.top }, i, shot);
    };
    t.append(rm, more);
  }
  return t;
}

function renderLayers() {
  // the rows are rebuilt under the pointer when undo or redo is pressed mid-drag: end the drag
  // first, or the gap would come back with every move and the drop would be lost
  if (moving) sceneDragEnd(false);
  $('layers').replaceChildren(...cur.data.layers.map((l, i) => {
    const row = el('div', 'layer');
    const bin = el('div', 'bin');
    const add = el('button', 'addShot', '+');
    add.title = 'เพิ่ม scene';
    add.onclick = guard(() => openAddMenu(add, def => addShot(i, def), true));
    bin.append(shotTile(i, null), ...l.shots.map(s => shotTile(i, s)), add);
    // dragenter too: when a card slides out from under the pointer, the browser enters this row
    // again and must be told at once that it takes the drop, or the drop is refused
    bin.ondragenter = e => sceneDragOver(e, bin, i);
    bin.ondragover = e => sceneDragOver(e, bin, i);
    bin.ondragleave = e => sceneDragLeave(e, bin);
    bin.ondrop = e => sceneDrop(e, bin, i);
    row.append(el('div', 'layerName', i + 1), bin);
    return row;
  }));
  mark();
}

/* ---------- drag scenes: reorder within a layer, or move to another layer ---------- */

// the scene being carried: { id, shot, from, k, told }. k is the index it would land at in the
// row the pointer is over; told = the Live refusal has been said once for this drag
let moving = null;
// the card-sized gap that shows where the scene lands; at most one, in whichever row it is
let slotEl = null;

function sceneDragStart(e, t, i, shot) {
  moving = { id: shot.id, shot, from: i, k: 0, told: false };
  e.dataTransfer.effectAllowed = 'move';
  // Firefox will not start a drag without some data in it
  e.dataTransfer.setData('text/plain', shot.id);
  // the picture that follows the pointer is a copy of the card, lifted and tilted a little
  const ghost = t.cloneNode(true);
  ghost.classList.add('ghost');
  document.body.append(ghost);
  // a copied canvas comes out blank
  const pic = ghost.querySelector('.pic');
  if (pic) drawThumb(pic, shot);
  e.dataTransfer.setDragImage(ghost, 38, 32);
  setTimeout(() => ghost.remove());
  // the card leaves its row only after the browser has taken that picture, so the gap opens later
  setTimeout(() => {
    if (moving?.id === shot.id) slideCards(t.parentElement, () => t.classList.add('dragging'));
  });
}

// ends the drag. `settle` slides the cards back into place; a drop passes false, because the
// row is about to be rebuilt with the scene in its new place
function sceneDragEnd(settle) {
  moving = null;
  const gone = slotEl;
  slotEl = null;
  if (settle && gone?.parentNode) slideCards(gone.parentNode, () => gone.remove());
  else gone?.remove();
  const src = document.querySelector('.shot.dragging');
  if (src) {
    if (settle) slideCards(src.parentElement, () => src.classList.remove('dragging'));
    else src.classList.remove('dragging');
  }
  for (const row of document.querySelectorAll('.layer.dropOn, .layer.dropNo')) row.classList.remove('dropOn', 'dropNo');
}

// the scenes of a row, leaving out the one being carried and the gap
const sceneTiles = bin => [...bin.querySelectorAll('.shot:not(.none):not(.dragging):not(.slot)')];

// the index a pointer lands at in this row: the number of scenes whose middle is left of it.
// The gap's width is taken back out of the scenes after it, so the answer is the same whether
// or not the gap is open, and moving the gap cannot move the answer
function sceneDropIndex(bin, x) {
  const at = x - bin.getBoundingClientRect().left + bin.scrollLeft;
  const slot = slotEl?.parentNode === bin ? slotEl : null;
  const shift = slot ? slot.offsetWidth + (parseFloat(getComputedStyle(bin).columnGap) || 0) : 0;
  const tiles = sceneTiles(bin);
  const k = tiles.findIndex(t => {
    const after = slot && (slot.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING);
    return at < t.offsetLeft - (after ? shift : 0) + t.offsetWidth / 2;
  });
  return k < 0 ? tiles.length : k;
}

// the cards in a row glide from where they were to where `change` leaves them, instead of jumping
function slideCards(bin, change) {
  const cards = [...bin.children];
  const before = new Map(cards.map(c => [c, c.getBoundingClientRect().left]));
  change();
  for (const c of cards) {
    c._glide?.cancel();
    if (!c.isConnected || !c.offsetParent || !before.has(c)) continue;
    const dx = before.get(c) - c.getBoundingClientRect().left;
    if (Math.abs(dx) > 0.5) {
      c._glide = c.animate([{ transform: `translateX(${dx}px)` }, { transform: 'translateX(0)' }], { duration: 200, easing: 'cubic-bezier(.2,.7,.2,1)' });
    }
  }
}

function newSlot(shot) {
  const s = el('div', 'shot slot');
  s.dataset.kind = tileKind(shot);
  const th = el('div', 'thumb');
  fillThumb(th, shot);
  s.append(th, el('span', 'name', shot.name));
  return s;
}

function removeSlot() {
  const gone = slotEl;
  slotEl = null;
  if (gone?.parentNode) slideCards(gone.parentNode, () => gone.remove());
}

// the gap goes in front of the scene it lands before, or in front of the + when it lands last.
// So the empty space at the end of a row counts as one more card
function placeSlot(bin, k) {
  if (slotEl && slotEl.parentNode !== bin) removeSlot();
  if (!slotEl) {
    slotEl = newSlot(moving.shot);
    slotEl.animate([{ opacity: 0, transform: 'scale(.8)' }, { opacity: 1, transform: 'none' }], { duration: 180, easing: 'ease-out' });
  }
  const anchor = sceneTiles(bin)[k] ?? bin.querySelector('.addShot');
  // already sitting right before its place: nothing to move
  let next = slotEl.nextElementSibling;
  while (next?.classList.contains('dragging')) next = next.nextElementSibling;
  if (slotEl.parentNode === bin && next === anchor) return;
  slideCards(bin, () => bin.insertBefore(slotEl, anchor));
}

// the row is lit while a scene is over it: teal where it may land, red where it may not
function markRow(bin, state) {
  const row = bin.parentElement;
  row.classList.toggle('dropOn', state === 'on');
  row.classList.toggle('dropNo', state === 'no');
}

function sceneDragOver(e, bin, i) {
  if (!moving) return;
  // a scene on Live cannot leave its layer, so the row says no to it; the reason is said once,
  // not on every move of the pointer
  if (i !== moving.from && sel.live[moving.from] === moving.id) {
    e.dataTransfer.dropEffect = 'none';
    removeSlot();
    markRow(bin, 'no');
    if (!moving.told) {
      moving.told = true;
      toast('scene นี้กำลังอยู่บน Live ย้ายไปชั้นอื่นไม่ได้', true);
    }
    return;
  }
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  markRow(bin, 'on');
  moving.k = sceneDropIndex(bin, e.clientX);
  placeSlot(bin, moving.k);
}

function sceneDragLeave(e, bin) {
  // Chrome also reports a leave, with no related element, while a card slides under the pointer;
  // only a pointer that is really outside the row has left it
  const r = bin.getBoundingClientRect();
  if (e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom) return;
  markRow(bin, null);
  if (slotEl?.parentNode === bin) removeSlot();
}

function sceneDrop(e, bin, i) {
  if (!moving) return;
  e.preventDefault();
  const { id, from } = moving;
  // read again from the pointer, so the drop does not rest on whichever move came last
  const k = sceneDropIndex(bin, e.clientX);
  sceneDragEnd(false);
  moveShot(from, id, i, k);
}

// lands the scene at index k of layer `to`. A scene that changes layer leaves Preview, and keeps
// its shortcut only if the new layer does not use that key already
async function moveShot(from, id, to, k) {
  const src = cur.data.layers[from].shots;
  const shot = src.find(s => s.id === id);
  if (!shot) return;
  if (from !== to && sel.live[from] === id) {
    toast('scene นี้กำลังอยู่บน Live ย้ายไปชั้นอื่นไม่ได้', true);
    return;
  }
  // dropped back where it was
  if (from === to && src.indexOf(shot) === k) return;
  const dst = cur.data.layers[to].shots;
  src.splice(src.indexOf(shot), 1);
  dst.splice(k, 0, shot);
  if (from !== to) {
    if (sel.pv[from] === id) {
      sel.pv[from] = null;
      setStage(stages.pv, sel.pv, 0, 'pv');
    }
    const l = cur.data.layers[to];
    if (shot.hotkey && (l.clearHotkey === shot.hotkey || dst.some(s => s !== shot && s.hotkey === shot.hotkey))) {
      toast(`ชั้นนี้ใช้ ${keyLabel(shot.hotkey)} อยู่แล้ว scene นี้จึงย้ายไปโดยไม่มี shortcut`);
      delete shot.hotkey;
    }
  }
  await save();
  renderLayers();
}

// highlight which shot of each layer is in preview / live / the inspector
function mark() {
  for (const t of document.querySelectorAll('#layers .shot')) {
    const id = t.dataset.id || null;
    t.classList.toggle('pv', sel.pv[t.dataset.layer] === id);
    t.classList.toggle('live', sel.live[t.dataset.layer] === id);
    t.classList.toggle('editing', !!id && edit?.shotId === id);
  }
  showNotes();
}

// notes of the scenes on a stage, top layer first
const notesOf = ids => ids.map(id => id && findShot(id)?.note).filter(Boolean).join(' · ');

function showNotes() {
  for (const [k, ids] of [['pvNote', sel.pv], ['liveNote', sel.live]]) {
    const n = notesOf(ids);
    $(k).textContent = n;
    $(k).title = n;
  }
}

// def = first source of the new shot, or null for an empty shot
async function addShot(i, def) {
  const shot = { id: crypto.randomUUID(), name: def?.name ?? 'Scene', sources: [] };
  if (def) {
    if (def.src) await loadUrl(def.src);
    shot.sources.push(newSource(cur.data.canvas, def));
  }
  cur.data.layers[i].shots.push(shot);
  await save();
  renderLayers();
  selectShot(i, shot.id);
  // an empty scene is there to be filled, which is done in the panel
  if (!def) showInsp(true);
}

// Ask before deleting; resolves true only when the user presses "ลบ".
// Esc, clicking outside, or "ยกเลิก" all mean no.
let askDone = null;

const askDelete = (text, detail = '') => ask(text, detail, 'ลบ', true);

// okLabel names the action; danger paints it red (for things that cannot be undone)
function ask(text, detail, okLabel, danger) {
  // a question still on screen is answered "no" by asking another
  askDone?.(false);
  return new Promise(res => {
    const d = $('askDlg');
    askDone = yes => {
      askDone = null;
      if (d.open) d.close();
      res(yes);
    };
    $('askText').textContent = text;
    $('askDetail').textContent = detail;
    $('askYes').textContent = okLabel;
    $('askYes').className = danger ? 'danger' : 'primary';
    d.showModal();
    // so a stray Enter cancels instead of going ahead
    $('askNo').focus();
  });
}

const sceneDetail = shot => (shot.sources.length ? `มี ${shot.sources.length} source · ไฟล์ใน folder ไม่ถูกลบ` : '');

async function removeShot(i, id) {
  const l = cur.data.layers[i];
  l.shots = l.shots.filter(s => s.id !== id);
  for (const k of ['pv', 'live']) if (sel[k][i] === id) sel[k][i] = null;
  if (edit?.shotId === id) edit = null;
  setStage(stages.pv, sel.pv, 0, 'pv');
  pushLive(0);
  gcStreams();
  await save();
  renderLayers();
  renderInsp();
}

function renameShot() {
  showInsp(true);
  $('shotName').focus();
  $('shotName').select();
}

/* ---------- shot shortcuts (Ctrl + key) ---------- */

// shot waiting for its key: { layer, shot }
let capture = null;

// e.code names the physical key, so shortcuts work on any keyboard layout (Thai included)
const keyLabel = code => `Ctrl+${code.replace(/^(Key|Digit)/, '').replace(/^Numpad/, 'Num')}`;

// in everything below, shot === null stands for the layer's "ว่าง" (nothing) tile
const getHotkey = (i, shot) => (shot ? shot.hotkey : cur.data.layers[i].clearHotkey);

function openShotMenu(e, i, shot) {
  const m = $('addMenu');
  const close = fn => async () => {
    m.hidden = true;
    await fn();
  };
  const hk = getHotkey(i, shot);
  const items = [menuItem('⌨', hk ? `เปลี่ยน shortcut (${keyLabel(hk)})` : 'ตั้ง shortcut…', () => {
    capture = { layer: i, shot };
    m.replaceChildren(el('p', '', 'กด Ctrl ค้างไว้ แล้วกดปุ่มที่ต้องการ'), el('p', 'dim', 'Esc = ยกเลิก'));
  })];
  if (hk) items.push(menuItem('×', 'ลบ shortcut', close(() => setHotkey(i, shot, null))));
  if (shot) {
    items.push(
      menuItem('✎', 'เปลี่ยนชื่อ', close(() => { selectShot(i, shot.id); renameShot(); })),
      ...(coverVideos(shot).length ? [menuItem('▣', 'ภาพปกจากวิดีโอ…', close(() => openCover(shot)))] : []),
      menuItem('×', 'ลบ scene', close(async () => {
        if (await askDelete(`ลบ scene "${shot.name}"?`, sceneDetail(shot))) await removeShot(i, shot.id);
      })),
    );
  }
  m.replaceChildren(...items);
  placeMenu({ left: e.clientX, top: e.clientY, bottom: e.clientY });
}

async function setHotkey(i, shot, code) {
  const l = cur.data.layers[i];
  if (code) {
    // one layer shows one thing at a time, so a key may not point at two of its tiles
    for (const s of l.shots) if (s.hotkey === code) delete s.hotkey;
    if (l.clearHotkey === code) delete l.clearHotkey;
  }
  const [o, k] = shot ? [shot, 'hotkey'] : [l, 'clearHotkey'];
  if (code) o[k] = code;
  else delete o[k];
  await save();
  renderLayers();
}

async function onCaptureKey(e) {
  e.preventDefault();
  if (e.code === 'Escape') {
    capture = null;
    $('addMenu').hidden = true;
    return;
  }
  // wait for a real key while only modifiers are down
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
  if (!e.ctrlKey) return toast('ต้องกด Ctrl ค้างไว้ด้วย', true);
  const { layer, shot } = capture;
  capture = null;
  $('addMenu').hidden = true;
  await setHotkey(layer, shot, e.code);
  toast(`${shot?.name ?? `ว่าง (layer ${layer + 1})`} = ${keyLabel(e.code)}`);
}

// put everything bound to this key into Preview; returns false when nothing is
function runHotkey(code) {
  // [layer, shot id]; null id = clear that layer
  const hits = [];
  cur.data.layers.forEach((l, i) => {
    if (l.clearHotkey === code) hits.push([i, null]);
    else if (l.shots.some(s => s.hotkey === code)) hits.push([i, l.shots.find(s => s.hotkey === code).id]);
  });
  // a shot (not a clear) on the topmost layer goes last, so the inspector ends on it
  for (const [i, id] of hits.sort((a, b) => !!a[1] - !!b[1] || b[0] - a[0])) selectShot(i, id);
  return hits.length > 0;
}

/* ---------- countdown (time left on live audio / video files) ---------- */

const PEERJS_URL = 'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js';
const QR_URL = 'https://unpkg.com/qrcode-generator@1.4.4/qrcode.js';
const ROOM_KEY = 'sgtobs-room';

// six digits: short enough to read out and type on a phone
const newRoom = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1e6).padStart(6, '0');
const fmtRoom = r => `${r.slice(0, 3)} ${r.slice(3)}`;

// Each operator's browser owns one room; only countdown pages opened with its id see it.
let room = localStorage.getItem(ROOM_KEY);
// (codes saved by earlier versions were letters and digits; those are replaced)
if (!/^\d{6}$/.test(room ?? '')) localStorage.setItem(ROOM_KEY, room = newRoom());

// same-browser windows get the countdown over this, with no network at all
let cdChan = openRoomChannel();
// other devices connect peer-to-peer (PeerJS); null until its library has loaded
let peer = null;
const conns = new Set();
// 'off' | 'on' | 'retry' | 'nolib'
let peerState = 'off';

// remote.html in this same browser sends its commands back over the channel
function openRoomChannel() {
  const ch = new BroadcastChannel(`sgtobs-countdown-${room}`);
  ch.onmessage = e => onRemote(e.data);
  return ch;
}

function loadScript(src) {
  return new Promise((res, rej) => {
    const sc = Object.assign(document.createElement('script'), { src, onload: res, onerror: () => rej(new Error(`โหลด ${src} ไม่ได้`)) });
    document.head.append(sc);
  });
}

// team = one cue-sheet team, or '' for the plain time-left page
const REMOTE = '@remote';

// what = '' for the plain time-left page, a cue-sheet team name for that team's page,
// or REMOTE for the phone / tablet remote control
function countdownUrl(what = $('cdTeam').value) {
  const page = new URL(what === REMOTE ? 'remote.html' : 'countdown.html', location.href).href;
  return `${page}#${room}${what && what !== REMOTE ? `/${encodeURIComponent(what)}` : ''}`;
}

/* ---------- remote control (remote.html on a phone / tablet) ---------- */

// everything the remote draws: the scenes of each layer, and what is on Preview / Live
function remoteState() {
  const pdf = pdfTarget();
  return {
    name: cur.data.name,
    trans,
    pv: sel.pv,
    live: sel.live,
    layers: cur.data.layers.map(l => l.shots.map(sh => ({ id: sh.id, name: sh.name, kind: tileKind(sh) }))),
    black,
    duck,
    notes: { pv: notesOf(sel.pv), live: notesOf(sel.live) },
    pdf: pdf && { name: pdf.name, page: pdf.page ?? 1 },
    // bookmarks of the file the seek bar is on (its position travels with the countdown tick)
    marks: (tp?.s.bookmarks ?? []).map(b => ({ t: b.t, name: b.name })),
    // the files the seek bar can be put on, when the selected scene has more than one
    files: (tp?.files ?? []).map(f => ({ id: f.id, name: f.name })),
  };
}

let lastState = '';

// sent whenever it changes (checked on the countdown tick), and on request
function sendState(force) {
  const st = cur ? remoteState() : null;
  const json = JSON.stringify(st);
  if (!force && json === lastState) return;
  lastState = json;
  cdChan.postMessage({ st });
  for (const c of conns) if (c.open) c.send({ st });
}

// ids of commands already carried out: a remote in this browser reaches us twice,
// once over the channel and once over its peer connection
const seenCmds = new Set();

function onRemote(m) {
  if (!m?.cmd) return;
  if (m.n != null) {
    if (seenCmds.has(m.n)) return;
    seenCmds.add(m.n);
    setTimeout(() => seenCmds.delete(m.n), 10000);
  }
  if (m.cmd === 'hello') return sendState(true);
  if (!cur) return;
  if (m.cmd === 'select') {
    // only a real layer index, and only a scene that really is on that layer (or null to empty it)
    const l = Number.isInteger(m.layer) ? cur.data.layers[m.layer] : null;
    if (l && (m.id === null || l.shots.some(sh => sh.id === m.id))) selectShot(m.layer, m.id);
  } else if (m.cmd === 'go') {
    go();
  } else if (m.cmd === 'duck') {
    toggleDuck();
  } else if (m.cmd === 'black') {
    toggleBlack();
  } else if (m.cmd === 'trans') {
    setTrans(m.t);
  } else if (m.cmd === 'page') {
    pdfKey(m.dir === -1 ? -1 : 1);
  } else if (m.cmd === 'pick') {
    pickFile(m.id);
  } else if (m.cmd === 'seek') {
    // same bar as on the control page: it moves whatever that bar is on right now
    if (Number.isFinite(m.t)) seekTo(m.t);
  }
  sendState();
}

// the code other devices type in to find this control page
function showRoom() {
  $('roomBtn').textContent = `รหัส ${fmtRoom(room)}`;
  $('cdCode').textContent = fmtRoom(room);
}

function setPeerState(st) {
  peerState = st;
  if (!$('cdPanel').hidden) renderCdPanel();
}

function startPeer() {
  peer = new Peer(`sgtobs-${room}`);
  peer.on('open', () => setPeerState('on'));
  peer.on('connection', c => {
    c.on('open', () => {
      conns.add(c);
      setPeerState(peerState);
      if (cur) c.send({ st: remoteState() });
    });
    c.on('data', onRemote);
    const gone = () => { conns.delete(c); setPeerState(peerState); };
    c.on('close', gone);
    c.on('error', gone);
  });
  peer.on('disconnected', () => {
    setPeerState('retry');
    setTimeout(() => { if (peer && !peer.destroyed) peer.reconnect(); }, 3000);
  });
  peer.on('error', e => {
    console.error(e);
    if (e.type === 'unavailable-id') {
      // another tab of this browser already holds the saved room: use a throwaway one here
      peer.destroy();
      cdChan.close();
      room = newRoom();
      cdChan = openRoomChannel();
      showRoom();
      return startPeer();
    }
    setPeerState('retry');
    if (peer.destroyed) setTimeout(startPeer, 5000);
  });
}

function fmtTime(sec) {
  const s = Math.max(0, Math.ceil(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor(s % 3600 / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

// where one team stands at `pos` seconds into the track; list is sorted by time
function teamState(list, pos) {
  const k = list.findIndex(c => c.t > pos);
  const at = k < 0 ? list.length : k;
  const cue = c => c && { in: c.t - pos, text: c.text };
  return { now: list[at - 1]?.text ?? null, next: cue(list[at]) ?? null, then: cue(list[at + 1]) ?? null };
}

function countdownTick() {
  // with several files live, count down the one that ends last
  let best = null;
  let bestEl = null;
  // cue sheets follow the clock of their own shot's file
  let teams = null;
  for (const m of stages.live?.el.querySelectorAll('video[src], audio[src]') ?? []) {
    // skip playlist tracks still waiting their turn, and shots that are fading out
    if (!Number.isFinite(m.duration) || isDone(m) || m.paused || m.closest('[data-out]')) continue;
    const left = Math.max(0, endOf(m) - m.currentTime);
    if (!best || left > best.left) {
      best = { left, total: endOf(m) - m._in, name: m.dataset.name };
      bestEl = m;
    }
    const cues = !teams && findShot(m.dataset.shot)?.cues;
    if (cues) teams = Object.fromEntries(Object.entries(cues).map(([t, list]) => [t, teamState(list, m.currentTime)]));
  }
  transportTick(bestEl);
  $('cd').textContent = best ? `−${fmtTime(best.left)}` : '';
  $('cd').title = best?.name ?? '';
  $('cd').classList.toggle('soon', !!best && best.left <= 10);
  // wrapped, because PeerJS cannot carry a bare null (nothing playing)
  const msg = {
    d: best && { ...best, teams },
    // where the seek bar stands, for the remote's copy of it
    p: tp && { mode: tp.mode, sid: tp.s.id, name: tp.s.name, pos: tpPos(), dur: tp.dur, end: tp.end },
  };
  cdChan.postMessage(msg);
  for (const c of conns) if (c.open) c.send(msg);
  sendState();
}

function drawQr(cv, text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const quiet = 3;
  const k = Math.floor(cv.width / (n + quiet * 2));
  const off = Math.floor((cv.width - n * k) / 2);
  const g = cv.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, cv.width, cv.height);
  g.fillStyle = '#000';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) if (qr.isDark(r, c)) g.fillRect(off + c * k, off + r * k, k, k);
  }
}

function renderCdPanel() {
  // one page per team that appears in any cue sheet of this project
  const names = cur ? [...new Set(allShots().flatMap(sh => Object.keys(sh.cues ?? {})))] : [];
  const was = $('cdTeam').value;
  $('cdTeam').replaceChildren(
    new Option('Countdown: เวลารวมของเพลง / วิดีโอ', ''),
    ...names.map(n => new Option(`Countdown: ทีม ${n}`, n)),
    new Option('Remote: ควบคุมจากมือถือ / tablet', REMOTE),
  );
  $('cdTeam').value = was === REMOTE || names.includes(was) ? was : '';
  $('cdWarn').hidden = $('cdTeam').value !== REMOTE;

  const url = countdownUrl();
  $('cdUrl').value = url;
  $('cdOpen').href = url;
  $('cdQr').hidden = !window.qrcode;
  if (window.qrcode) drawQr($('cdQr'), url);

  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  $('cdStatus').textContent = {
    on: `พร้อมใช้งาน · เชื่อมต่ออยู่ ${conns.size} เครื่อง`,
    off: 'กำลังเชื่อมต่อ…',
    retry: 'เชื่อมต่อ server ไม่ได้ กำลังลองใหม่… (เปิดในเครื่องนี้ยังใช้ได้)',
    nolib: 'ไม่มีอินเทอร์เน็ต: ใช้ได้เฉพาะหน้าต่างใน browser นี้',
  }[peerState] + (local ? ' · ตอนนี้เป็น localhost เครื่องอื่นจะเปิด URL นี้ไม่ได้' : '');
}

function toggleCdPanel() {
  const p = $('cdPanel');
  p.hidden = !p.hidden;
  if (p.hidden) return;
  renderCdPanel();
  const r = $('cdBtn').getBoundingClientRect();
  p.style.top = `${r.bottom + 6}px`;
  p.style.left = `${Math.max(8, Math.min(r.left, innerWidth - p.offsetWidth - 8))}px`;
}

async function copyCdUrl() {
  await navigator.clipboard.writeText(countdownUrl());
  toast('คัดลอก URL แล้ว');
}

/* ---------- transport: seek bar + bookmarks ---------- */

// What the bar controls right now, or null:
//   { mode: 'live', m, s, dur }  a file playing on Live (m = its media element)
//   { mode: 'pv', s, dur }       the selected shot's file, not live yet: the bar sets where it will start
let tp = null;
let tpKey = '';
// true while the user holds the slider, so the ticker does not fight the drag
let tpDrag = false;
// source id -> seconds: start positions picked on Preview, used up by the next Go
const starts = new Map();
// file src -> length in seconds (NaN until its metadata has loaded)
const durs = new Map();

// elapsed time rounds down (the countdown's fmtTime rounds up)
const fmtPos = sec => fmtTime(Math.floor(sec));

const srcOf = m => allShots().flatMap(sh => sh.sources).find(s => s.id === m.dataset.sid);

/* ---------- trim: skip seconds at the start and / or end of a file ---------- */

const trimIn = s => s?.trimIn ?? 0;
const trimOut = s => s?.trimOut ?? 0;
// where a playing file stops: its real end, less the trimmed tail
const endOf = m => m.duration - (m._out ?? 0);
// finished, either at its real end or at the trim point
const isDone = m => m.ended || !!m.dataset.done;
// length once trimmed (NaN until the file's length is known)
const lenOf = s => Math.max(0, durOf(s) - trimIn(s) - trimOut(s));

function setTrim(m, s) {
  m._in = trimIn(s);
  m._out = trimOut(s);
  m._loop = !!s.loop && !m._list;
  // the browser's own loop would go back to 0 and play the tail: loop by hand when trimmed
  m.loop = m._loop && !m._in && !m._out && !m._gain;
}

// a looping file with sound starts over by fading out, jumping back and fading in
function loopBack(m) {
  m.currentTime = m._in;
  if (m._gain) {
    m._fading = false;
    smoothRamp(m._gain, 1, loopFade(m));
  }
}

// list = a song in a playlist, which loops as part of its list, never on its own
function trimMedia(m, s, list) {
  m._list = list;
  setTrim(m, s);
  m.addEventListener('loadedmetadata', () => {
    if (m.currentTime < m._in) m.currentTime = m._in;
  });
  let timer = 0;
  const check = () => {
    clearTimeout(timer);
    const fades = m._loop && m._gain;
    if (m.paused || !Number.isFinite(m.duration) || !(m._out || fades)) return;
    const left = endOf(m) - m.currentTime;
    const f = fades ? loopFade(m) : 0;
    if (fades && !m._fading && f > 0 && left <= f) {
      m._fading = true;
      smoothRamp(m._gain, 0, Math.max(0, left));
    }
    if (left > 0.03) {
      // timeupdate comes only a few times a second: act on time, not up to 1/4 s late
      const next = left > f ? left - f : left;
      if (next < 0.4) timer = setTimeout(check, next * 1000 / (m.playbackRate || 1));
      return;
    }
    if (m._loop) {
      loopBack(m);
      return;
    }
    m.pause();
    m.dataset.done = 1;
    // what a natural end sends, so a playlist moves on the same way
    m.dispatchEvent(new Event('ended'));
  };
  m.addEventListener('timeupdate', check);
  m.addEventListener('play', () => delete m.dataset.done);
  m.addEventListener('seeking', () => {
    clearTimeout(timer);
    delete m.dataset.done;
    // moved by hand while fading out: back to full
    if (m._fading && endOf(m) - m.currentTime > loopFade(m)) {
      m._fading = false;
      smoothRamp(m._gain, 1, 0.1);
    }
  });
  // looped by hand and the real end came first: start over the same way
  m.addEventListener('ended', () => {
    if (m._loop && !m.loop && !m.dataset.done) {
      loopBack(m);
      tryPlay(m);
    }
  });
}

// typed in the inspector: applied to every copy now playing, without restarting it
async function setTrimOf(s, k, v) {
  const d = durOf(s);
  v = Math.max(0, Math.round(v * 10) / 10 || 0);
  // keep at least a second of the file
  const other = k === 'trimIn' ? trimOut(s) : trimIn(s);
  if (Number.isFinite(d)) v = Math.min(v, Math.max(0, d - other - 1));
  if (v) s[k] = v;
  else delete s[k];
  for (const st of Object.values(stages)) {
    for (const m of st.el.querySelectorAll(`video[data-sid="${s.id}"], audio[data-sid="${s.id}"]`)) {
      setTrim(m, s);
      if (m.currentTime < m._in) m.currentTime = m._in;
    }
  }
  if (starts.has(s.id) && starts.get(s.id) < trimIn(s)) starts.delete(s.id);
  await save();
  renderInsp();
}

function durOf(s) {
  if (!durs.has(s.src)) {
    durs.set(s.src, NaN);
    const probe = Object.assign(el(s.type), { preload: 'metadata' });
    probe.onloadedmetadata = () => durs.set(s.src, probe.duration);
    probe.src = urls.get(s.src);
  }
  return durs.get(s.src);
}

const tpPos = () => (tp.mode === 'live' ? tp.m.currentTime : starts.get(tp.s.id) ?? trimIn(tp.s));

// { shotId, sid }: which file the bar is on, when the scene it follows has several
// (a video and its music, say). null = the first file.
let tpPick = null;

// which stage the bar follows: 'pv' = the scene in the inspector (its start is set here before GO),
// 'live' = what is playing on Live. Remembered, so it stays where the operator left it.
const TP_KEY = 'sgtbs-bar';
let tpOn = localStorage.getItem(TP_KEY) === 'pv' ? 'pv' : 'live';

function setBar(on) {
  tpOn = on;
  localStorage.setItem(TP_KEY, on);
  paintBar();
  countdownTick();
}

function paintBar() {
  for (const b of $('tpSide').children) b.classList.toggle('active', b.dataset.b === tpOn);
}

function pickFile(sid) {
  // the list holds the files of the scene in the inspector, or of the scene on Live
  const shot = tpOn === 'live' ? allShots().find(sh => sh.sources.some(s => s.id === sid)) : editShot();
  if (!shot?.sources.some(s => s.id === sid)) return;
  tpPick = { shotId: shot.id, sid };
  countdownTick();
}

function transportTarget(liveBest) {
  return tpOn === 'live' ? liveTarget(liveBest) : previewTarget();
}

// Preview: the file of the scene in the inspector
function previewTarget() {
  const shot = editShot();
  const files = shot?.sources.filter(isFile) ?? [];
  if (!files.length) return null;
  // a choice only holds while its scene stays selected and still has that file
  if (tpPick && (tpPick.shotId !== shot.id || !files.some(f => f.id === tpPick.sid))) tpPick = null;
  const s = files.find(f => f.id === tpPick?.sid) ?? files.find(f => f.id === edit.srcId) ?? files[0];
  return { mode: 'pv', s, dur: durOf(s), end: durOf(s) - trimOut(s), files };
}

// Live: the chosen file, else the one playing with the most time left (liveBest), else the last to finish
function liveTarget(liveBest) {
  const on = [...(stages.live?.el.querySelectorAll('video[src], audio[src]') ?? [])]
    .filter(m => !m.closest('[data-out]') && srcOf(m));
  const m = (tpPick && on.find(x => x.dataset.sid === tpPick.sid)) || liveBest || on.findLast(isDone);
  if (!m) return null;
  // the other files of the same scene go in the list, as they do on Preview
  const files = on.filter(x => x.dataset.shot === m.dataset.shot).map(srcOf);
  return { mode: 'live', m, s: srcOf(m), dur: m.duration, end: endOf(m), files };
}

function transportTick(liveBest) {
  const t = cur ? transportTarget(liveBest) : null;
  tp = t && Number.isFinite(t.dur) ? t : null;
  const key = tp ? `${tp.mode}:${tp.s.id}:${tp.dur}` : '';
  if (key !== tpKey) {
    tpKey = key;
    renderBookmarks();
    renderRuler();
  }
  songListTick();
  $('transport').classList.toggle('off', !tp);
  $('tpSeek').disabled = $('bmAdd').disabled = !tp;
  $('tpMode').textContent = tp ? (tp.mode === 'live' ? 'LIVE' : 'PREVIEW') : '';
  $('tpMode').className = tp?.mode ?? '';
  $('tpName').textContent = tp ? tp.s.name : tpOn === 'live' ? 'ยังไม่มีเพลง / วิดีโอบน Live' : 'เลือก scene ที่มีเพลง / วิดีโอ';
  // several files in the scene: the name becomes a list to choose which one the bar moves
  const files = tp?.files ?? [];
  const many = files.length > 1;
  const listKey = files.map(f => `${f.id}:${f.name}`).join('|');
  if ($('tpPick').dataset.key !== listKey) {
    $('tpPick').dataset.key = listKey;
    $('tpPick').replaceChildren(...files.map(f => new Option(f.name, f.id)));
  }
  $('tpPick').hidden = !many;
  $('tpName').hidden = many;
  if (many && document.activeElement !== $('tpPick')) $('tpPick').value = tp.s.id;
  $('tpPos').textContent = tp ? fmtPos(tpPos()) : '';
  // counts down to where the file really stops, so a trimmed tail is not counted
  const left = tp ? tp.end - tpPos() : 0;
  $('tpLeft').textContent = tp ? `−${fmtTime(left)}` : '';
  $('tpLeft').classList.toggle('soon', tp?.mode === 'live' && left <= 10);
  if (!tp) return;
  $('tpSeek').max = tp.dur;
  if (!tpDrag) $('tpSeek').value = tpPos();
}

/* what is on Preview and on Live, layer by layer, shown inside the transport bar */

const isFile = s => (s.type === 'audio' || s.type === 'video') && urls.has(s.src);
const fmtDur = d => (Number.isFinite(d) ? fmtPos(d) : '');

function songListTick() {
  for (const [stage, ids] of [['live', sel.live], ['pv', sel.pv]]) {
    const box = $(stage === 'live' ? 'plLive' : 'plPv');
    // [layer index, scene] for every layer that shows something, top layer first
    const rows = cur ? ids.map((id, i) => [i, id && findShot(id)]).filter(r => r[1]) : [];
    // rebuilt only when something shown has changed; times and highlight update every tick
    const key = rows.map(([i, sh]) => [i, sh.id, sh.name, isList(sh), sh.playlist && sh.cross, !!sh.plLoop,
      ...sh.sources.map(s => `${s.id}:${s.name}:${!!s.loop}:${isFile(s) ? lenOf(s) : s.page ?? ''}`)].join('|')).join('||');
    if (box.dataset.key !== key) {
      box.dataset.key = key;
      box.replaceChildren(rows.length ? buildStageList(stage, rows) : el('p', 'dim', 'ว่าง'));
    }
    if (stage !== 'live') continue;
    for (const li of box.querySelectorAll('li.file')) {
      const m = stages.live?.el.querySelector(`audio[data-sid="${li._src.id}"], video[data-sid="${li._src.id}"]`);
      const on = !!m && !m.paused && !isDone(m) && !m.closest('[data-out]');
      // when a file starts, scroll its row to the middle of the list
      if (on && !li.classList.contains('on')) {
        const ol = li.parentNode;
        ol.scrollTop = li.offsetTop - (ol.clientHeight - li.offsetHeight) / 2;
      }
      li.classList.toggle('on', on);
      li.lastChild.textContent = on ? `−${fmtTime(endOf(m) - m.currentTime)}` : fmtDur(lenOf(li._src));
    }
  }
}

// one list per stage: a heading row per layer's scene, then a row per source in it
function buildStageList(stage, rows) {
  const ol = el('ol');
  for (const [i, sh] of rows) {
    const queue = queueOf(sh);
    const songs = sh.sources.filter(s => s.type === 'audio');
    const mode = !isList(sh) ? (songs.length < 2 ? '' : 'เล่นพร้อมกัน')
      : queue.length < 2 ? ''
        : [sh.playlist ? `cross ${sh.cross ?? 3} วิ` : 'เล่นต่อกัน', sh.plLoop && 'วน'].filter(Boolean).join(' · ');
    const head = el('li', 'head');
    head.append(el('span', 'no', i + 1), el('b', 'name', sh.name), el('span', 'dim', mode));
    ol.append(head);
    if (!sh.sources.length) ol.append(el('li', 'dim', 'ไม่มี source'));

    for (const s of sh.sources) {
      const li = el('li', isFile(s) ? 'file' : '');
      li._src = s;
      const info = isFile(s) ? fmtDur(lenOf(s)) : s.type === 'pdf' ? `หน้า ${s.page ?? 1}` : '';
      li.append(el('span', 'kind', srcKind(sh, s)), el('span', 'name', s.name), el('span', 'num', info));
      if (stage === 'live' && queue.includes(s) && isFile(s)) {
        li.classList.add('can');
        li.title = s.type === 'audio' ? 'คลิกเพื่อข้ามไปเพลงนี้' : 'คลิกเพื่อข้ามไปวิดีโอนี้';
        li.onclick = () => {
          const node = stages.live?.nodes[i];
          const m = node?.querySelector(`audio[data-sid="${s.id}"], video[data-sid="${s.id}"]`);
          node?._pl?.jump(node._pl.tracks.indexOf(m));
        };
      }
      ol.append(li);
    }
  }
  return ol;
}

function seekTo(t) {
  if (!tp) return;
  // stay inside the trimmed part, and stop just short of its end, or the track would
  // count as finished at once
  t = Math.max(trimIn(tp.s), Math.min(t, tp.end - 0.1));
  if (tp.mode === 'pv') {
    starts.set(tp.s.id, t);
    // show the frame it will start on
    const v = stages.pv.el.querySelector(`video[data-sid="${tp.s.id}"]`);
    if (v) {
      v.pause();
      v.currentTime = t;
    }
    return;
  }
  if (tp.m.paused) {
    // a playlist song that is not playing: switch the list to it, rather than
    // starting it on top of the one that is
    const node = tp.m.closest('.lyr');
    if (tp.m.dataset.pl && node._pl) node._pl.jump(node._pl.tracks.indexOf(tp.m));
    // a finished track starts again from the new spot
    else tryPlay(tp.m);
  }
  tp.m.currentTime = t;
  // keep the projector's copy of a video in step
  const twin = stages.out?.el.querySelector(`video[data-sid="${tp.s.id}"]`);
  if (twin) {
    twin.currentTime = t;
    twin.play().catch(() => {});
  }
}

// time scale under the slider: a label every 30 s and a line every 5 s,
// widened in step for long files so labels never overlap
function renderRuler() {
  const r = $('tpRuler');
  r.replaceChildren();
  if (!tp) return;
  const w = r.clientWidth || 1;
  const major = [30, 60, 120, 300, 600, 1800, 3600].find(sec => sec / tp.dur * w >= 44) ?? 3600;
  const minor = major / 6;
  for (let k = 0; k * minor <= tp.dur; k++) {
    const big = k % 6 === 0;
    const tick = el('i', big ? 'big' : '');
    tick.style.left = pct(k * minor / tp.dur);
    r.append(tick);
    if (big) {
      const lab = el('span', '', fmtPos(k * minor));
      lab.style.left = tick.style.left;
      r.append(lab);
    }
  }
}

function renderBookmarks() {
  const list = tp?.s.bookmarks ?? [];
  $('tpMarks').replaceChildren(...list.map(b => {
    const i = el('i');
    i.style.left = pct(b.t / tp.dur);
    return i;
  }));
  $('bmList').replaceChildren(...list.map(b => bookmarkChip(tp.s, b)));
}

function bookmarkChip(s, b) {
  const c = el('span', 'bm');
  const jump = el('button', 'jump');
  jump.append(el('span', 'name', b.name), el('span', 'at', fmtPos(b.t)));
  jump.title = 'คลิก = ไปที่จุดนี้ · ดับเบิลคลิก = เปลี่ยนชื่อ';
  jump.onclick = () => seekTo(b.t);
  jump.ondblclick = () => {
    const inp = Object.assign(el('input'), { type: 'text', value: b.name });
    let cancel = false;
    const commit = guard(async () => {
      if (cancel) return renderBookmarks();
      b.name = inp.value.trim() || b.name;
      await save();
      renderBookmarks();
    });
    inp.onblur = commit;
    inp.onkeydown = e => {
      cancel = e.key === 'Escape';
      if (e.key === 'Enter' || cancel) inp.blur();
    };
    jump.replaceWith(inp);
    inp.focus();
    inp.select();
  };
  const rm = el('button', 'rm', '×');
  rm.title = 'ลบ bookmark';
  rm.onclick = guard(async () => {
    if (!await askDelete(`ลบ bookmark "${b.name}" (${fmtPos(b.t)})?`)) return;
    s.bookmarks = s.bookmarks.filter(x => x !== b);
    await save();
    renderBookmarks();
  });
  c.append(jump, rm);
  return c;
}

async function addBookmark() {
  if (!tp) return;
  const s = tp.s;
  const t = Math.round(tpPos() * 10) / 10;
  s.bookmarks ??= [];
  s.bookmarks.push({ t, name: `จุด ${s.bookmarks.length + 1}` });
  s.bookmarks.sort((a, b) => a.t - b.t);
  await save();
  renderBookmarks();
}

/* ---------- cue sheets (per-team timed cues on an audio / video shot) ---------- */

const CUE_EXAMPLE = {
  note: 'time เขียนได้เป็น "นาที:วินาที" เช่น "1:05" หรือ "1:05.5", "ชั่วโมง:นาที:วินาที" เช่น "1:02:03", หรือจำนวนวินาที เช่น 65 — นับจากต้นเพลง/วิดีโอ ชื่อทีมตั้งเองได้ เพิ่มหรือลบทีมได้',
  teams: {
    Spotlight: [
      { time: '0:00', cue: 'ดับไฟทั้งหมด' },
      { time: '0:08', cue: 'เปิด spot กลางเวที' },
      { time: '0:45', cue: 'spot ตามนักร้องไปซ้าย' },
      { time: '1:30', cue: 'ดับ spot' },
    ],
    PAR: [
      { time: '0:04', cue: 'PAR สีน้ำเงิน 30%' },
      { time: '0:32.5', cue: 'PAR สีแดง เต็ม' },
      { time: '1:15', cue: 'PAR กระพริบตามจังหวะ' },
    ],
    Follow: [
      { time: '0:10', cue: 'follow นักแสดงคนที่ 1' },
      { time: 62, cue: 'เปลี่ยนไป follow นักแสดงคนที่ 2' },
    ],
  },
};

// "1:05.5" / "1:02:03" / 65 -> seconds, or null when it is not a time
function parseTime(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v !== 'string' || !/^\s*\d+(:\d{1,2}){0,2}(\.\d+)?\s*$/.test(v)) return null;
  return v.trim().split(':').reduce((sec, part) => sec * 60 + Number(part), 0);
}

// -> { team: [{ t, text }] } sorted by time; throws with the exact spot that is wrong
function parseCues(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch (e) {
    throw new Error(`JSON ไม่ถูกต้อง: ${e.message}`);
  }
  const teams = j?.teams;
  if (!teams || typeof teams !== 'object' || Array.isArray(teams)) throw new Error('ต้องมี "teams" ที่ข้างในเป็นรายชื่อทีม');
  const out = {};
  for (const [name, list] of Object.entries(teams)) {
    if (!Array.isArray(list)) throw new Error(`ทีม "${name}" ต้องเป็นรายการ cue ใน [ ]`);
    out[name] = list.map((c, k) => {
      const t = parseTime(c?.time);
      if (t == null) throw new Error(`ทีม "${name}" cue ที่ ${k + 1}: time "${c?.time}" ไม่ถูกต้อง`);
      if (typeof c.cue !== 'string' || !c.cue.trim()) throw new Error(`ทีม "${name}" cue ที่ ${k + 1}: ไม่มีข้อความ "cue"`);
      return { t, text: c.cue.trim() };
    }).sort((a, b) => a.t - b.t);
  }
  if (!Object.keys(out).length) throw new Error('ใน "teams" ยังไม่มีทีม');
  return out;
}

async function setCues(text) {
  const shot = editShot();
  if (!shot) return;
  shot.cues = parseCues(text);
  await save();
  renderInsp();
  toast(`ใส่ cue ให้ ${shot.name} แล้ว (${Object.keys(shot.cues).length} ทีม)`);
}

async function clearCues() {
  delete editShot().cues;
  await save();
  renderInsp();
}

function downloadCueExample() {
  const a = Object.assign(el('a'), {
    href: URL.createObjectURL(new Blob([JSON.stringify(CUE_EXAMPLE, null, 2)], { type: 'application/json' })),
    download: 'cue-example.json',
  });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ---------- inspector (the shot being edited) ---------- */

// folded away until asked for, so that running a show has the whole width
function showInsp(on) {
  $('insp').hidden = !on;
  $('inspBtn').classList.toggle('on', on);
  $('inspBtn').setAttribute('aria-expanded', on);
}

const editShot = () => (edit && findShot(edit.shotId)) || null;
const editSrc = () => editShot()?.sources.find(s => s.id === edit.srcId) ?? null;

function renderInsp() {
  try {
    renderInspBody();
  } finally {
    placeGizmo();
  }
}

function fillGeom(s) {
  for (const inp of document.querySelectorAll('#geom input')) {
    if (inp === document.activeElement) continue;
    inp.value = inp.dataset.k ? s[inp.dataset.k] ?? 0
      : inp.dataset.c ? s.crop[inp.dataset.c]
        : s.feather?.[inp.dataset.f] ?? 0;
  }
  // the numbers stay folded away in the panel; the row only shows where the picture is
  $('geomSum').textContent = `${s.w}×${s.h} ที่ ${s.x}, ${s.y}`;
}

// short label for a source: its type, or its place in the running order of a song list
const srcKind = (shot, s) => {
  const k = queueOf(shot).indexOf(s);
  return k < 0 ? s.type : `${s.type === 'audio' ? '♪' : '▶'}${k + 1}`;
};

// dropdown of the scene's sources: pick one to edit, reorder, or delete
function openSrcMenu() {
  const shot = editShot();
  if (!shot) return;
  const m = $('addMenu');
  const mini = (text, title, fn, off) => {
    const b = el('button', 'mini', text);
    b.title = title;
    b.disabled = !!off;
    b.onclick = guard(fn);
    return b;
  };
  const rows = shot.sources.map((s, k) => {
    const row = el('div', s.id === edit.srcId ? 'srcRow sel' : 'srcRow');
    row.append(
      menuItem(srcKind(shot, s), s.name, () => {
        edit.srcId = s.id;
        m.hidden = true;
        renderInsp();
      }),
      // top of the list is in front on screen (and first in a song list)
      mini('▲', 'เลื่อนขึ้น (มาข้างหน้า)', () => moveSource(shot, k, -1), k === 0),
      mini('▼', 'เลื่อนลง (ไปข้างหลัง)', () => moveSource(shot, k, 1), k === shot.sources.length - 1),
      mini('×', 'ลบ source', async () => {
        if (await askDelete(`ลบ source "${s.name}" ออกจาก scene นี้?`, 'ไฟล์ใน folder ไม่ถูกลบ')) await removeSource(shot, s.id);
      }),
    );
    return row;
  });
  m.replaceChildren(...(rows.length ? rows : [el('p', 'dim', 'ยังไม่มี source — กด "+ เพิ่ม"')]));
  placeMenu($('srcBtn').getBoundingClientRect(), 'src');
}

function renderInspBody() {
  const shot = editShot();
  $('inspEmpty').hidden = !!shot;
  $('inspBody').hidden = !shot;
  if (!shot) return;

  if (document.activeElement !== $('shotName')) $('shotName').value = shot.name;
  if (document.activeElement !== $('shotNote')) $('shotNote').value = shot.note ?? '';
  // a playlist opens on what it is pictured by
  if (!shot.sources.some(s => s.id === edit.srcId)) edit.srcId = (leadOf(queueOf(shot)) ?? shot.sources[0])?.id ?? null;

  $('plGrp').hidden = shot.sources.filter(s => s.type === 'audio' || s.type === 'video').length < 2;
  $('plOn').checked = !!shot.playlist;
  $('plCross').disabled = !shot.playlist;
  $('plLoop').checked = !!shot.plLoop;
  if (document.activeElement !== $('plCross')) $('plCross').value = shot.cross ?? 3;

  $('slGrp').hidden = shot.sources.filter(s => s.type === 'image').length < 2;
  $('slOn').checked = !!shot.slides;
  $('slSec').disabled = $('slFade').disabled = !shot.slides;
  if (document.activeElement !== $('slSec')) $('slSec').value = shot.slideSec ?? SLIDE_SEC;
  if (document.activeElement !== $('slFade')) $('slFade').value = shot.slideFade ?? SLIDE_FADE;
  // Preview shows the picture picked here
  slideTick();

  // the Sources button shows the selected source; the full list opens from it
  const k = shot.sources.findIndex(x => x.id === edit.srcId);
  const picked = shot.sources[k];
  $('srcBtn').replaceChildren(
    ...(picked ? [el('span', 'kind', srcKind(shot, picked)), el('span', 'name', picked.name)] : [el('span', 'name dim', 'ยังไม่มี')]),
    el('span', 'more', shot.sources.length > 1 ? `${k + 1}/${shot.sources.length} ▾` : '▾'),
  );
  // reordering or deleting from the open list keeps it open
  if (!$('addMenu').hidden && $('addMenu').dataset.kind === 'src') openSrcMenu();

  // cue sheets run on a file's clock, so only shots with an audio / video file take one
  $('splitBtn').hidden = shot.sources.filter(s => VISUAL.includes(s.type)).length < 2;
  $('cueGrp').hidden = !shot.sources.some(s => s.type === 'audio' || s.type === 'video');
  const teams = Object.entries(shot.cues ?? {});
  $('cueBtn').textContent = `${teams.length ? `Cue: ${teams.map(([n, l]) => `${n} ${l.length}`).join(' · ')}` : 'Cue ทีม'} ▾`;

  const s = editSrc();
  const vis = !!s && VISUAL.includes(s.type);
  // the card is always there, so picking a source never changes the panel's height
  $('srcSet').classList.toggle('none', !s);
  $('geomBtn').hidden = !vis;
  if (!vis) {
    $('geomPanel').hidden = true;
    $('geomSum').textContent = '';
  }
  const loopable = !!s && (s.type === 'video' || (s.type === 'audio' && !isList(shot)));
  $('loopLbl').hidden = !loopable;
  $('loopOn').checked = !!s?.loop;
  $('trimGrp').hidden = !s || !isFile(s);
  $('levelGrp').hidden = !s || !isFile(s);
  if (s && isFile(s)) {
    for (const k of ['trimIn', 'trimOut']) if (document.activeElement !== $(k)) $(k).value = s[k] ?? 0;
    const len = lenOf(s);
    $('trimLen').textContent = Number.isFinite(len) ? `เหลือ ${fmtDur(len)}` : '';
    $('lvlAcross').checked = levelAcross(s);
    $('lvlWithin').checked = levelWithin(s);
    $('lvlInfo').textContent = levelText(s);
  }
  $('noGeom').hidden = !s || vis || loopable;
  // which picture goes with this song
  const pics = shot.sources.filter(x => x.type === 'image');
  $('picGrp').hidden = s?.type !== 'audio' || !isList(shot) || !pics.length;
  if (!$('picGrp').hidden) {
    const names = pics.map(p => `${p.id}:${p.name}`).join('|');
    if ($('songPic').dataset.key !== names) {
      $('songPic').dataset.key = names;
      $('songPic').replaceChildren(new Option('อัตโนมัติ (ตามลำดับ)', ''), ...pics.map(p => new Option(p.name, p.id)));
    }
    $('songPic').value = pics.some(p => p.id === s.pic) ? s.pic : '';
  }
  $('coverGrp').hidden = s?.type !== 'video' || !urls.has(s.src);
  if (!$('coverGrp').hidden) $('coverInfo').textContent = coverText(s);
  $('srcName').disabled = !s;
  if (document.activeElement !== $('srcName')) $('srcName').value = s?.name ?? '';
  $('urlGrp').hidden = s?.type !== 'stream';
  if (s?.type === 'stream' && document.activeElement !== $('srcUrl')) {
    $('srcUrl').value = s.url;
    $('srcUrl').dataset.sid = s.id;
  }
  $('pdfNav').hidden = s?.type !== 'pdf';
  if (s?.type === 'pdf') {
    if (document.activeElement !== $('pdfPage')) $('pdfPage').value = s.page ?? 1;
    $('pdfCount').textContent = '/ …';
    pdfDoc(s.src).then(d => {
      if (editSrc() !== s) return;
      $('pdfCount').textContent = `/ ${d.numPages}`;
      $('pdfPage').max = d.numPages;
    }, () => { $('pdfCount').textContent = '/ ?'; });
  }
  if (!vis) return;
  fillGeom(s);
  $('repickBtn').hidden = s.type !== 'screen';
}

/* ---------- move / resize on the preview ---------- */

const MIN_SIZE = 16;
const giz = el('div');
giz.id = 'gizmo';
giz.hidden = true;
for (const h of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
  const i = el('i');
  i.dataset.h = h;
  giz.append(i);
}

// frame the selected source, when its shot is the one showing in preview
function placeGizmo() {
  const s = editSrc();
  const on = !!s && VISUAL.includes(s.type) && sel.pv.includes(edit.shotId);
  giz.hidden = !on;
  if (!on) return;
  if (giz.parentNode !== $('pvStage')) $('pvStage').append(giz);
  const { width: W, height: H } = cur.data.canvas;
  Object.assign(giz.style, { left: pct(s.x / W), top: pct(s.y / H), width: pct(s.w / W), height: pct(s.h / H) });
}

// how: 'move', or the edges being dragged ('n', 'se', ...)
function startDrag(e, s, how) {
  e.preventDefault();
  // screen pixels -> canvas pixels
  const k = cur.data.canvas.width / $('pvStage').getBoundingClientRect().width;
  const o = { x: s.x, y: s.y, w: s.w, h: s.h };

  const move = ev => {
    const dx = Math.round((ev.clientX - e.clientX) * k);
    const dy = Math.round((ev.clientY - e.clientY) * k);
    if (how === 'move') {
      s.x = o.x + dx;
      s.y = o.y + dy;
    } else {
      if (how.includes('e')) s.w = Math.max(MIN_SIZE, o.w + dx);
      if (how.includes('s')) s.h = Math.max(MIN_SIZE, o.h + dy);
      // dragging the left / top edge keeps the opposite edge where it is
      if (how.includes('w')) {
        s.w = Math.max(MIN_SIZE, o.w - dx);
        s.x = o.x + o.w - s.w;
      }
      if (how.includes('n')) {
        s.h = Math.max(MIN_SIZE, o.h - dy);
        s.y = o.y + o.h - s.h;
      }
    }
    regeom(s);
    fillGeom(s);
  };
  const up = () => {
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', up);
    removeEventListener('pointercancel', up);
    saveSoon();
  };
  addEventListener('pointermove', move);
  addEventListener('pointerup', up);
  addEventListener('pointercancel', up);
}

function onStagePointerDown(e) {
  const shot = editShot();
  if (e.button || !shot || e.target.closest('.tag')) return;

  const h = e.target.closest('#gizmo i');
  if (h) return startDrag(e, editSrc(), h.dataset.h);

  // topmost source of the edited shot under the pointer, even if another layer covers it
  const box = document.elementsFromPoint(e.clientX, e.clientY)
    .map(x => x.closest('#pvStage .src'))
    .find(b => b && shot.sources.some(s => s.id === b.dataset.src));
  if (!box) return;
  const s = shot.sources.find(x => x.id === box.dataset.src);
  if (edit.srcId !== s.id) {
    edit.srcId = s.id;
    renderInsp();
  }
  startDrag(e, s, 'move');
}

// everything showing this shot is rebuilt, then the change is saved
async function shotChanged(shot) {
  rerender(sh => sh.id === shot.id);
  gcStreams();
  await save();
  renderLayers();
  renderInsp();
}

async function addSource(shot, def) {
  if (def.src) await loadUrl(def.src);
  const s = newSource(cur.data.canvas, def);
  levelOf(s);
  s.added = 1 + Math.max(0, ...shot.sources.map(x => x.added ?? 0));
  // pictures go on top, in front; sounds go last, so a playlist grows in play order, and so
  // do its videos and a picture loop
  const last = (shot.slides || isList(shot)) && s.type === 'image' ? shot.sources.map(x => x.type).lastIndexOf('image') : -1;
  if (last >= 0) shot.sources.splice(last + 1, 0, s);
  else if (isList(shot) && s.type === 'video') shot.sources.push(s);
  else if (VISUAL.includes(s.type)) shot.sources.unshift(s);
  else shot.sources.push(s);
  edit.srcId = s.id;
  await shotChanged(shot);
}

async function moveSource(shot, k, d) {
  const [s] = shot.sources.splice(k, 1);
  shot.sources.splice(k + d, 0, s);
  shot.ordered = true;
  await shotChanged(shot);
}

async function removeSource(shot, id) {
  shot.sources = shot.sources.filter(s => s.id !== id);
  await shotChanged(shot);
}

const OPPOSITE = { l: 'r', r: 'l', t: 'b', b: 't' };

function onGeomInput(inp) {
  const s = editSrc();
  const v = Number(inp.value);
  if (!s || inp.value === '' || !Number.isFinite(v)) return;
  if (inp.dataset.k) {
    const k = inp.dataset.k;
    if (k === 'radius') {
      if (v > 0) s.radius = v;
      else delete s.radius;
    } else {
      s[k] = k === 'w' || k === 'h' ? Math.max(1, v) : v;
    }
  } else if (inp.dataset.f) {
    // the two fades of one axis may meet in the middle, but not cross
    const e = inp.dataset.f;
    s.feather ??= { l: 0, t: 0, r: 0, b: 0 };
    s.feather[e] = Math.max(0, Math.min(v, 100 - s.feather[OPPOSITE[e]]));
  } else {
    // opposite edges may not crop away the whole picture
    const c = inp.dataset.c;
    s.crop[c] = Math.max(0, Math.min(v, 99 - s.crop[OPPOSITE[c]]));
  }
  regeom(s);
  saveSoon();
}

function fitSource() {
  const s = editSrc();
  if (!s) return;
  Object.assign(s, { x: 0, y: 0, w: cur.data.canvas.width, h: cur.data.canvas.height, crop: { l: 0, t: 0, r: 0, b: 0 } });
  delete s.feather;
  delete s.diag;
  delete s.radius;
  regeom(s);
  saveSoon();
  renderInsp();
}

// crop (in %) that makes a source fill a box of the given aspect ratio, cut evenly from both sides
function fillCrop(s, boxAspect) {
  const { width: W, height: H } = cur.data.canvas;
  const m = stages.pv.el.querySelector(`[data-src="${s.id}"] .view > *`);
  const iw = m && (m.naturalWidth || m.videoWidth);
  // until the picture has loaded, assume it has the shape of the canvas
  const a = iw ? iw / (m.naturalHeight || m.videoHeight) : W / H;
  const cut = v => Math.round((1 - v) / 2 * 1000) / 10;
  return a > boxAspect
    ? { l: cut(boxAspect / a), r: cut(boxAspect / a), t: 0, b: 0 }
    : { l: 0, r: 0, t: cut(a / boxAspect), b: cut(a / boxAspect) };
}

// how wide the blend between the two pictures is, as a share of the screen
const BLEND = 0.3;

// Lay out the scene's first two pictures as one blended split. The front one (a)
// takes the left / top side and fades into the other across the middle.
//   'lr' | 'tb'  each picture gets its half plus half the blend, cropped to fill it
//   'd1' | 'd2'  both stay full-screen; a is cut along a diagonal ("/" or "\")
async function splitBlend(mode) {
  const shot = editShot();
  const [a, b] = shot.sources.filter(s => VISUAL.includes(s.type));
  if (!b) return;
  const { width: W, height: H } = cur.data.canvas;
  for (const s of [a, b]) {
    Object.assign(s, { x: 0, y: 0, w: W, h: H, crop: { l: 0, t: 0, r: 0, b: 0 } });
    delete s.feather;
    delete s.diag;
  }
  // share of a's own box that lies in the overlap, i.e. how far its fade must reach
  const reach = Math.round(BLEND / (0.5 + BLEND / 2) * 1000) / 10;
  if (mode === 'lr') {
    const w = Math.round(W * (0.5 + BLEND / 2));
    Object.assign(a, { w, crop: fillCrop(a, w / H) });
    Object.assign(b, { x: W - w, w, crop: fillCrop(b, w / H) });
    a.feather = { l: 0, t: 0, r: reach, b: 0 };
  } else if (mode === 'tb') {
    const h = Math.round(H * (0.5 + BLEND / 2));
    Object.assign(a, { h, crop: fillCrop(a, W / h) });
    Object.assign(b, { y: H - h, h, crop: fillCrop(b, W / h) });
    a.feather = { l: 0, t: 0, r: 0, b: reach };
  } else {
    // "/" keeps a's top-left corner, "\" keeps its bottom-left corner
    a.diag = { to: mode === 'd1' ? 'bottom right' : 'top right', soft: BLEND * 100 };
  }
  regeom(a);
  regeom(b);
  await save();
  renderInsp();
}

function openSplitMenu() {
  const m = $('addMenu');
  const pick = mode => async () => {
    m.hidden = true;
    await splitBlend(mode);
  };
  m.replaceChildren(
    menuItem('◧', 'ซ้าย | ขวา', pick('lr')),
    menuItem('⬒', 'บน / ล่าง', pick('tb')),
    menuItem('◩', 'เฉียง ⟋ (หน้าอยู่มุมซ้ายบน)', pick('d1')),
    menuItem('◣', 'เฉียง ⟍ (หน้าอยู่มุมซ้ายล่าง)', pick('d2')),
  );
  placeMenu($('splitBtn').getBoundingClientRect());
}

/* ---------- add menu (pick a source) ---------- */

function menuItem(kind, name, fn) {
  const b = el('button');
  b.append(el('span', 'kind', kind), el('span', 'name', name));
  b.onclick = guard(fn);
  return b;
}

// onPick(def) receives the chosen source definition (null = empty shot)
// sections of the add menu the user has folded shut; everything starts open
const MENU_CLOSED_KEY = 'sgtobs-menu-closed';
const menuClosed = new Set(JSON.parse(localStorage.getItem(MENU_CLOSED_KEY) ?? '[]'));

// one foldable group of the add menu: a header that opens / closes the rows under it
function menuSection(key, title, rows) {
  const sec = el('section', menuClosed.has(key) ? 'sec closed' : 'sec');
  const head = el('button', 'secHead');
  head.append(el('span', 'arrow'), el('span', 'name', title), el('span', 'n', rows.filter(r => r.tagName === 'BUTTON').length || ''));
  head.onclick = () => {
    if (!sec.classList.toggle('closed')) menuClosed.delete(key);
    else menuClosed.add(key);
    localStorage.setItem(MENU_CLOSED_KEY, JSON.stringify([...menuClosed]));
    // the menu changed height: keep it sitting against its button
    placeMenu($('addMenu')._anchor, $('addMenu').dataset.kind);
  };
  const body = el('div', 'secBody');
  body.append(...rows);
  sec.append(head, body);
  return sec;
}

const FILE_GROUPS = [['image', 'ภาพ'], ['video', 'วิดีโอ'], ['audio', 'เพลง / เสียง'], ['pdf', 'สไลด์ PDF']];

async function openAddMenu(btn, onPick, withEmpty) {
  const m = $('addMenu');
  const items = [];
  const pick = def => async () => {
    m.hidden = true;
    await onPick(def);
  };

  if (withEmpty) items.push(menuItem('+', 'Scene เปล่า', pick(null)));

  if (navigator.mediaDevices?.getDisplayMedia) items.push(menuSection('screen', 'โปรแกรมอื่น', [
    menuItem('screen', 'หน้าต่าง / แท็บ browser / ทั้งจอ…', async () => {
      m.hidden = true;
      let stream;
      try {
        stream = await askScreen();
      } catch (e) {
        if (e.name === 'NotAllowedError') return;
        throw e;
      }
      await onPick({ type: 'screen', name: 'จับหน้าจอ', stream });
    }),
  ]));

  for (const [type, head, ask] of [['camera', 'กล้อง', 'video'], ['mic', 'เสียงเข้า (ไมค์)', 'audio']]) {
    const devs = await listDevices(type);
    let rows;
    if (!devs.length) {
      rows = [el('p', 'dim', 'ไม่พบอุปกรณ์')];
    } else if (!devs[0].label) {
      // labels stay blank until the user grants access once
      rows = [menuItem('+', 'อนุญาตเพื่อแสดงรายการ…', async () => {
        const st = await navigator.mediaDevices.getUserMedia({ [ask]: true });
        st.getTracks().forEach(t => t.stop());
        await openAddMenu(btn, onPick, withEmpty);
      })];
    } else {
      rows = devs.map(d => menuItem(type === 'camera' ? 'cam' : 'mic', d.label,
        pick({ type, name: d.label, deviceId: d.deviceId, label: d.label })));
    }
    items.push(menuSection(type, head, rows));
  }

  // a network address typed in (see streamForm)
  const ndiHelp = Object.assign(el('a', 'helpLink', 'กล้อง NDI? ดูคู่มือต่อกล้อง'), { href: 'ndi.html', target: '_blank', rel: 'noopener' });
  items.push(menuSection('stream', 'IP (URL)', [streamForm(onPick, m), ndiHelp]));

  // there is no media/ folder to drop files into here, so they are brought in from this menu
  if (IN_BROWSER) items.push(menuItem('+', 'เพิ่มไฟล์จากเครื่อง…', () => addMediaFiles(btn, onPick, withEmpty)));

  // files from media/, one section per kind; kinds with no files are left out
  const media = await listMedia(cur.dir);
  for (const [kind, title] of FILE_GROUPS) {
    const files = media.filter(f => f.kind === kind);
    if (!files.length) continue;
    items.push(menuSection(kind, title, files.map(f => menuItem(kind, f.name,
      pick({ type: kind, name: f.name, src: `${MEDIA_DIR}/${f.name}` })))));
  }
  if (!media.length) items.push(el('p', 'dim', IN_BROWSER ? 'ยังไม่มีไฟล์สื่อในโปรเจคนี้' : `ยังไม่มีไฟล์ใน ${MEDIA_DIR}/`));

  m.replaceChildren(...items);
  placeMenu(btn.getBoundingClientRect());
}

// show the menu above the anchor rect, or below it when there is no room above;
// kind names what the menu is showing, for code that needs to refresh it in place
function placeMenu(r, kind = '') {
  const m = $('addMenu');
  m._anchor = r;
  m.dataset.kind = kind;
  m.hidden = false;
  const h = m.offsetHeight;
  m.style.left = `${Math.max(8, Math.min(r.left, innerWidth - m.offsetWidth - 8))}px`;
  m.style.top = `${Math.max(8, r.top - h - 6 >= 8 ? r.top - h - 6 : Math.min(r.bottom + 6, innerHeight - h - 8))}px`;
}

/* ---------- theme (dark / light, and a colour), remembered per browser ---------- */

const THEME_KEY = 'sgtbs-theme';
const isLight = () => document.documentElement.dataset.theme === 'light';
const COLOR_KEY = 'sgtbs-color';
// the colours themselves are in theme.css
const THEME_COLORS = [['teal', 'เขียวน้ำทะเล', '#14b8a6'], ['blue', 'น้ำเงิน', '#3b82f6'], ['purple', 'ม่วง', '#8b5cf6'], ['orange', 'ส้ม', '#f97316']];
const themeColor = () => document.documentElement.dataset.color || 'teal';

function setTheme(light) {
  if (light) document.documentElement.dataset.theme = 'light';
  else delete document.documentElement.dataset.theme;
  try {
    localStorage.setItem(THEME_KEY, light ? 'light' : 'dark');
  } catch { /* private window: the choice just won't be remembered */ }
}

function setColor(color) {
  document.documentElement.dataset.color = color;
  try {
    localStorage.setItem(COLOR_KEY, color);
  } catch { /* as above */ }
}

// stays open after a choice, so the colours can be tried one after another
function openThemeMenu(anchor) {
  const choice = (mark, name, on, pick) => {
    const b = el('button', on ? 'chosen' : '');
    b.append(mark, el('span', 'name', name));
    b.onclick = () => {
      pick();
      openThemeMenu(anchor);
    };
    return b;
  };
  const dot = hex => {
    const d = el('span', 'dot');
    d.style.background = hex;
    return d;
  };
  $('addMenu').replaceChildren(
    el('h3', '', 'โหมด'),
    choice(el('span', 'kind', '●'), 'มืด', !isLight(), () => setTheme(false)),
    choice(el('span', 'kind', '○'), 'สว่าง', isLight(), () => setTheme(true)),
    el('h3', '', 'สี'),
    ...THEME_COLORS.map(([id, name, hex]) => choice(dot(hex), name, themeColor() === id, () => setColor(id))),
  );
  placeMenu(anchor, 'theme');
}

/* ---------- projects kept in the browser ---------- */

// Browsers without a folder picker (Safari, so every iPad) keep projects in the browser's
// private storage instead. It hands out the same directory handles as a real folder, so the
// rest of the app does not care. The browser may drop that storage, so each project can be
// saved out as one .zip (a backup to keep in the Files app) and brought back from it.
const IN_BROWSER = !('showDirectoryPicker' in window);
const BROWSER_OK = !!navigator.storage?.getDirectory && 'createWritable' in (window.FileSystemFileHandle?.prototype ?? {});
const BROWSER_ID = 'browser:';
// project name -> updatedAt of the version that was last saved out
const BACKUP_KEY = 'sgtbs-backup';

const browserRoot = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('projects', { create: true });

const backups = () => {
  try { return JSON.parse(localStorage.getItem(BACKUP_KEY)) ?? {}; } catch { return {}; }
};
function markBackup(name, updatedAt) {
  try {
    localStorage.setItem(BACKUP_KEY, JSON.stringify({ ...backups(), [name]: updatedAt }));
  } catch { /* private window: it will just say "not backed up" again */ }
}

async function browserList() {
  const out = [];
  for await (const [name, dir] of (await browserRoot()).entries()) {
    if (dir.kind !== 'directory') continue;
    const fh = await findProjectFile(dir, EXT) ?? await findProjectFile(dir, OLD_EXT);
    if (!fh) continue;
    let updatedAt = '';
    // a damaged file still gets listed, so it can be opened (with its error) or deleted
    try { updatedAt = JSON.parse(await (await fh.getFile()).text()).updatedAt ?? ''; } catch {}
    out.push({ id: BROWSER_ID + name, name, handle: dir, updatedAt, openedAt: Date.parse(updatedAt) || 0 });
  }
  return out.sort((a, b) => b.openedAt - a.openedAt);
}

// the name, or "name (2)" and so on: nothing already stored is ever written over
async function freeName(name) {
  const taken = new Set();
  for await (const n of (await browserRoot()).keys()) taken.add(n.toLowerCase());
  let free = name;
  for (let k = 2; taken.has(free.toLowerCase()); k++) free = `${name} (${k})`;
  return free;
}

async function createInBrowser(name) {
  if (await freeName(name) !== name) throw new Error(`มีโปรเจค "${name}" อยู่แล้ว ใช้ชื่ออื่น`);
  // ask the browser not to clear this storage when the device runs short of space
  navigator.storage.persist?.();
  await openFolder(await (await browserRoot()).getDirectoryHandle(name, { create: true }));
}

function browserRow(r) {
  const li = el('li');
  const open = el('button', 'open');
  const stale = backups()[r.name] !== r.updatedAt;
  open.append(el('span', 'name', r.name), el('span', 'when', `${r.openedAt ? fmtDate(r.openedAt) : ''}${stale ? ' · ยังไม่ได้สำรอง' : ''}`));
  open.onclick = guard(() => openFolder(r.handle));

  const save = el('button', 'backup', 'สำรอง');
  save.title = 'ส่งออกเป็นไฟล์ .zip เก็บไว้ในแอป Files';
  save.onclick = guard(() => exportProject(r.handle));

  const rm = el('button', 'remove', '×');
  rm.title = 'ลบโปรเจคออกจากเครื่องนี้';
  rm.onclick = guard(async () => {
    const detail = stale ? 'โปรเจคนี้มีการแก้ไขที่ยังไม่ได้สำรอง ลบแล้วกู้คืนไม่ได้' : 'ไฟล์ทั้งหมดของโปรเจคในเบราว์เซอร์จะหายไป ไฟล์สำรองที่บันทึกไว้ยังอยู่';
    if (!await askDelete(`ลบโปรเจค "${r.name}" ออกจากเครื่องนี้?`, detail)) return;
    await (await browserRoot()).removeEntry(r.name, { recursive: true });
    await renderRecent();
  });

  li.append(open, save, rm);
  return li;
}

function setupBrowserHome() {
  if (!BROWSER_OK) {
    $('newBtn').disabled = $('pickBtn').disabled = true;
    $('unsupported').textContent = 'Browser นี้ไม่รองรับ ต้องใช้ Safari / iPadOS 26 ขึ้นไป หรือ Chrome / Edge บนคอมพิวเตอร์';
    $('unsupported').hidden = false;
    return;
  }
  const text = (sel, t) => { document.querySelector(sel).textContent = t; };
  text('#newBtn span', 'ตั้งชื่อ แล้วเก็บไว้ในเครื่องนี้');
  text('#pickBtn b', 'นำเข้าไฟล์สำรอง');
  text('#pickBtn span', 'ไฟล์ .zip หรือเลือก .sgtbs พร้อมไฟล์สื่อ');
  text('.steps li:nth-child(1) span', 'เก็บในเบราว์เซอร์ของเครื่องนี้');
  text('.steps li:nth-child(2) b', 'เพิ่มไฟล์');
  text('.steps li:nth-child(2) span', 'กด + ในชั้น แล้วเลือกรูป วิดีโอ เพลง หรือ PDF');
  text('#recentBox h2', 'โปรเจคในเครื่องนี้');
  text('#recentEmpty', 'ยังไม่มีโปรเจคในเครื่องนี้ สร้างใหม่ หรือนำเข้าจากไฟล์สำรอง');
  text('#recentBox .foot', 'โปรเจคเก็บในเบราว์เซอร์ ซึ่งอาจถูกล้างได้ กด "สำรอง" หลังแก้ไขทุกครั้ง แล้วเก็บไฟล์ไว้ในแอป Files · เพิ่มหน้านี้ไว้บนหน้าจอโฮมจะปลอดภัยกว่า');
  text('#newDlg p.dim', 'โปรเจคจะเก็บในเบราว์เซอร์ของเครื่องนี้ อย่าลืมส่งออกไฟล์สำรอง');
  text('#newDlg button.primary', 'สร้าง');
  $('pickBtn').onclick = () => $('importFile').click();
}

/* files into the project */

const kindOf = name => Object.keys(KINDS).find(k => KINDS[k].includes(name.split('.').pop().toLowerCase()));

async function writeFile(dir, name, blob) {
  const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await w.write(blob);
  await w.close();
}

// copy picked files into media/; returns what is now there as { kind, name }
async function importMedia(files) {
  const media = await cur.dir.getDirectoryHandle(MEDIA_DIR, { create: true });
  const added = [], skipped = [];
  for (const f of files) {
    const kind = kindOf(f.name);
    if (!kind) { skipped.push(f.name); continue; }
    toast(`กำลังเก็บ ${f.name}…`);
    // an iPad names every photo from the library alike, so a different file gets a new name;
    // the same name and size is taken to be the file that is already there
    const dot = f.name.lastIndexOf('.');
    let name = f.name, have = false;
    for (let k = 2; ; k++) {
      try {
        if ((await (await media.getFileHandle(name)).getFile()).size === f.size) { have = true; break; }
      } catch (e) {
        if (e.name !== 'NotFoundError') throw e;
        break;
      }
      name = `${f.name.slice(0, dot)} (${k})${f.name.slice(dot)}`;
    }
    if (!have) await writeFile(media, name, f);
    added.push({ kind, name });
  }
  if (skipped.length) toast(`ใช้ไฟล์ชนิดนี้ไม่ได้: ${skipped.join(', ')}`, true);
  else if (added.length) toast(`เพิ่ม ${added.length} ไฟล์แล้ว`);
  return added;
}

function addMediaFiles(btn, onPick, withEmpty) {
  const inp = $('mediaFile');
  inp.onchange = guard(async () => {
    const files = [...inp.files];
    inp.value = '';
    const added = await importMedia(files);
    // one file: that is the one wanted, so use it straight away
    if (added.length === 1) {
      $('addMenu').hidden = true;
      const [{ kind, name }] = added;
      await onPick({ type: kind, name, src: `${MEDIA_DIR}/${name}` });
    } else if (added.length) {
      await openAddMenu(btn, onPick, withEmpty);
    }
  });
  // must happen inside the tap, or the browser will not open the picker
  inp.click();
}

function warnMissing() {
  const missing = [...new Set(allShots().flatMap(sh => sh.sources).filter(s => s.src && !urls.has(s.src)).map(s => s.src.split('/').pop()))];
  if (missing.length) toast(`ไม่พบไฟล์สื่อ ${missing.length} ไฟล์: ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ' …' : ''}`, true);
}

/* backup file (.zip) */

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});

// read in pieces, so a long video is never held in memory whole
async function crc32(blob) {
  let c = 0xffffffff;
  const reader = blob.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return (c ^ 0xffffffff) >>> 0;
    for (let i = 0; i < value.length; i++) c = CRC_TABLE[(c ^ value[i]) & 255] ^ (c >>> 8);
  }
}

// little-endian record from [bytes, value] pairs
function record(fields) {
  const v = new DataView(new ArrayBuffer(fields.reduce((n, [size]) => n + size, 0)));
  let at = 0;
  for (const [size, value] of fields) {
    if (size === 2) v.setUint16(at, value, true);
    else v.setUint32(at, value, true);
    at += size;
  }
  return v.buffer;
}

// entries: [{ path, blob }]. Stored, not compressed: pictures, video and music do not shrink,
// and the files themselves can then be handed to the Blob without being read into memory.
async function makeZip(entries) {
  const parts = [], central = [];
  let offset = 0;
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const { path, blob } of entries) {
    const name = new TextEncoder().encode(path);
    const crc = await crc32(blob);
    // version 20, UTF-8 names, stored
    const common = [[2, 20], [2, 0x0800], [2, 0], [2, time], [2, date], [4, crc], [4, blob.size], [4, blob.size], [2, name.length], [2, 0]];
    parts.push(record([[4, 0x04034b50], ...common]), name, blob);
    central.push(record([[4, 0x02014b50], [2, 20], ...common, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]), name);
    offset += 30 + name.length + blob.size;
    // the plain zip format stops at 4 GB
    if (offset > 0xfffffff0) throw new Error('โปรเจคใหญ่เกิน 4 GB ทำไฟล์สำรองไม่ได้');
  }
  const size = central.reduce((n, p) => n + p.byteLength, 0);
  const end = record([[4, 0x06054b50], [2, 0], [2, 0], [2, entries.length], [2, entries.length], [4, size], [4, offset], [2, 0]]);
  return new Blob([...parts, ...central, end], { type: 'application/zip' });
}

// the files in a zip, including one made by the Files app or Finder: [{ path, size, stream() }]
async function readZip(file) {
  const bad = () => new Error(`อ่านไฟล์ ${file.name} ไม่ได้ (ไม่ใช่ zip หรือใหญ่เกิน 4 GB)`);
  const view = async (from, to) => new DataView(await file.slice(from, to).arrayBuffer());
  const tail = await view(Math.max(0, file.size - 65557), file.size);
  let end = tail.byteLength - 22;
  while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw bad();
  const count = tail.getUint16(end + 10, true);
  const size = tail.getUint32(end + 12, true);
  const start = tail.getUint32(end + 16, true);
  if (count === 0xffff || start === 0xffffffff) throw bad();
  const dir = await view(start, start + size);
  const out = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (dir.getUint32(at, true) !== 0x02014b50) throw bad();
    const method = dir.getUint16(at + 10, true);
    const packed = dir.getUint32(at + 20, true);
    const full = dir.getUint32(at + 24, true);
    const nameLen = dir.getUint16(at + 28, true);
    const local = dir.getUint32(at + 42, true);
    const path = new TextDecoder().decode(new Uint8Array(dir.buffer, at + 46, nameLen));
    at += 46 + nameLen + dir.getUint16(at + 30, true) + dir.getUint16(at + 32, true);
    if (path.endsWith('/') || path.startsWith('__MACOSX/')) continue;
    out.push({
      path,
      size: full,
      async stream() {
        if (method !== 0 && method !== 8) throw bad();
        const head = await view(local, local + 30);
        const from = local + 30 + head.getUint16(26, true) + head.getUint16(28, true);
        const raw = file.slice(from, from + packed).stream();
        return method ? raw.pipeThrough(new DecompressionStream('deflate-raw')) : raw;
      },
    });
  }
  return out;
}

async function exportProject(dir) {
  if (cur && saveTimer) await save();
  toast('กำลังเตรียมไฟล์สำรอง…');
  const name = dir.name;
  const fh = await findProjectFile(dir, EXT) ?? await findProjectFile(dir, OLD_EXT);
  const project = await fh.getFile();
  const { updatedAt = '' } = JSON.parse(await project.text());
  const entries = [{ path: `${name}/${fh.name}`, blob: project }];
  for (const m of await listMedia(dir)) {
    entries.push({ path: `${name}/${MEDIA_DIR}/${m.name}`, blob: await fileAt(dir, `${MEDIA_DIR}/${m.name}`) });
  }
  const file = new File([await makeZip(entries)], `${name}.zip`, { type: 'application/zip' });
  // the share sheet and downloads need a fresh tap, and zipping can take a while
  if (!await ask('ไฟล์สำรองพร้อมแล้ว', `${file.name} (${(file.size / 1e6).toFixed(1)} MB) บันทึกไว้ในแอป Files หรือ iCloud`, 'บันทึกไฟล์', false)) return;
  let shared = false;
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      shared = true;
    } catch (e) {
      // closed without saving: it is not backed up
      if (e.name === 'AbortError') return;
    }
  }
  if (!shared) {
    const a = Object.assign(el('a'), { href: URL.createObjectURL(file), download: file.name });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  markBackup(name, updatedAt);
  if (!cur) await renderRecent();
}

// a backup zip (or a zipped project folder), or the .sgtbs picked together with its media files
async function importProject(files) {
  const zipped = files.length === 1 && /\.zip$/i.test(files[0].name);
  const entries = zipped ? await readZip(files[0]) : files.map(f => ({ path: f.name, size: f.size, file: f }));
  const base = p => p.split('/').pop();
  const found = [EXT, OLD_EXT].flatMap(ext => entries
    .filter(e => !base(e.path).startsWith('.') && e.path.toLowerCase().endsWith(ext))
    .sort((a, b) => a.path.split('/').length - b.path.split('/').length))[0];
  if (!found) throw new Error(`ไม่พบไฟล์โปรเจค (${EXT}) เลือกไฟล์สำรอง .zip หรือเลือก ${EXT} พร้อมไฟล์สื่อในครั้งเดียว`);

  // read and check the project before anything is written
  const text = await new Response(found.file ?? await found.stream()).text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`ไฟล์ ${base(found.path)} ไม่ใช่ JSON ที่ถูกต้อง`); }
  if (!APP_IDS.includes(data?.app)) throw new Error(`ไฟล์ ${base(found.path)} ไม่ใช่โปรเจค SGT Backstage`);
  data = normalize(data);

  const prefix = `${found.path.slice(0, found.path.length - base(found.path).length)}${MEDIA_DIR}/`;
  const media = entries.filter(e => {
    if (e === found || base(e.path).startsWith('.') || !kindOf(e.path)) return false;
    return !zipped || (e.path.startsWith(prefix) && !e.path.slice(prefix.length).includes('/'));
  });

  const original = base(found.path).replace(/\.[^.]+$/, '');
  const name = await freeName(original);
  if (name !== original) data.name = name;
  navigator.storage.persist?.();
  const root = await browserRoot();
  const dir = await root.getDirectoryHandle(name, { create: true });
  try {
    const into = await dir.getDirectoryHandle(MEDIA_DIR, { create: true });
    for (const [i, e] of media.entries()) {
      toast(`กำลังนำเข้า ${i + 1}/${media.length}…`);
      if (e.file) {
        await writeFile(into, base(e.path), e.file);
      } else {
        const fh = await into.getFileHandle(base(e.path), { create: true });
        await (await e.stream()).pipeTo(await fh.createWritable());
        if ((await fh.getFile()).size !== e.size) throw new Error(`ไฟล์ ${base(e.path)} ใน zip เสียหาย`);
      }
    }
    await writeProject(await dir.getFileHandle(name + EXT, { create: true }), data);
  } catch (e) {
    // half a project is worse than none
    await root.removeEntry(name, { recursive: true });
    throw e;
  }
  // it came from a backup, so it is backed up
  markBackup(name, data.updatedAt ?? '');
  await openFolder(dir);
}

/* ---------- init ---------- */

// wrap handlers so failures surface in the UI instead of the console only
function guard(fn) {
  return async (...a) => {
    try {
      await fn(...a);
    } catch (e) {
      console.error(e);
      toast(e.name === 'NotFoundError' ? 'ไม่พบ folder นี้แล้ว (อาจถูกย้ายหรือลบ)' : e.message, true);
    }
  };
}

$('newBtn').onclick = openNewDialog;
$('importFile').onchange = guard(async () => {
  const files = [...$('importFile').files];
  // so the same file can be picked again
  $('importFile').value = '';
  if (files.length) await importProject(files);
});
for (const id of ['themeBtn', 'themeTopBtn']) $(id).onclick = () => openThemeMenu($(id).getBoundingClientRect());
$('pickBtn').onclick = guard(openExisting);
$('newForm').onsubmit = e => {
  e.preventDefault();
  createProject();
};
$('newCancel').onclick = () => $('newDlg').close();
const IS_MAC = /Mac|iP(hone|ad)/.test(navigator.platform);
const MOD = IS_MAC ? '⌘' : 'Ctrl+';
$('menuBtn').onclick = () => {
  const m = $('addMenu');
  const close = fn => async () => {
    m.hidden = true;
    await fn();
  };
  m.replaceChildren(
    menuItem('+', 'สร้างโปรเจคใหม่…', close(openNewDialog)),
    menuItem('▤', 'เปิดโปรเจคอื่น…', close(IN_BROWSER ? goHome : openExisting)),
    ...(IN_BROWSER ? [menuItem('⇩', 'ส่งออกไฟล์สำรอง…', close(() => exportProject(cur.dir)))] : []),
    menuItem('↶', `ย้อนกลับ (${MOD}Z)`, close(undo)),
    menuItem('↷', `ทำซ้ำ (${MOD}${IS_MAC ? '⇧Z' : 'Y'})`, close(redo)),
    menuItem('◐', 'ธีมและสี…', () => openThemeMenu($('menuBtn').getBoundingClientRect())),
    menuItem('⌂', 'หน้าแรก', close(goHome)),
  );
  placeMenu($('menuBtn').getBoundingClientRect());
};

$('slOn').onchange = guard(async () => {
  const shot = editShot();
  // Each picture added went on top of the list. The first time the loop is turned on, turn
  // them over, so that the list reads, and plays, in the order they were added.
  if ($('slOn').checked && shot.slides === undefined) {
    const pictures = shot.sources.filter(s => s.type === 'image').reverse();
    shot.sources = shot.sources.map(s => (s.type === 'image' ? pictures.shift() : s));
  }
  shot.slides = $('slOn').checked;
  await shotChanged(shot);
});
for (const [id, key, min, max, def] of [['slSec', 'slideSec', 1, 600, SLIDE_SEC], ['slFade', 'slideFade', 0, 10, SLIDE_FADE]]) {
  $(id).onchange = guard(async () => {
    const v = $(id).value === '' ? NaN : Number($(id).value);
    // no rebuild: the next tick reads the new time, and whatever else is playing goes on
    editShot()[key] = Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : def;
    await save();
    renderInsp();
  });
}
$('plOn').onchange = guard(async () => {
  const shot = editShot();
  if ($('plOn').checked) {
    const was = isList(shot);
    shot.playlist = true;
    shot.cross ??= 3;
    if (!was) orderQueue(shot);
  } else {
    delete shot.playlist;
  }
  await shotChanged(shot);
});
$('plCross').onchange = guard(async () => {
  const shot = editShot();
  const v = Number($('plCross').value);
  shot.cross = Number.isFinite(v) ? Math.max(0, Math.min(30, v)) : 3;
  await shotChanged(shot);
});
$('songPic').onchange = guard(async () => {
  const s = editSrc();
  if ($('songPic').value) s.pic = $('songPic').value;
  else delete s.pic;
  await shotChanged(editShot());
});
/* ---------- cover: the frame of a video that stands for its scene ---------- */

// chosen in a window with a player of its own, so that looking for the frame moves neither
// what is on Preview and Live nor where they will start
let coverFor = null;
const coverVideos = shot => shot.sources.filter(s => s.type === 'video' && urls.has(s.src));
const coverSource = () => coverFor && findShot(coverFor.shotId)?.sources.find(s => s.id === coverFor.srcId);
const fmtMark = t => `${fmtPos(t)}.${Math.floor(t * 10) % 10}`;
const coverText = s => (s.cover == null ? 'ปก: อัตโนมัติ' : `ปก: ${fmtMark(s.cover)}`);

function openCover(shot, srcId) {
  const list = coverVideos(shot);
  if (!list.length) return;
  const s = list.find(x => x.id === srcId) ?? list.find(x => x.cover != null) ?? list[0];
  coverFor = { shotId: shot.id, srcId: s.id };
  $('coverPick').replaceChildren(...list.map(x => new Option(x.name, x.id)));
  $('coverPick').value = s.id;
  $('coverPick').hidden = list.length < 2;
  loadCover(s);
  if (!$('coverDlg').open) $('coverDlg').showModal();
}

function loadCover(s) {
  const v = $('coverVideo');
  $('coverErr').textContent = '';
  $('coverOk').disabled = $('coverSeek').disabled = true;
  $('coverAuto').disabled = s.cover == null;
  $('coverNow').textContent = coverText(s);
  $('coverAt').textContent = '';
  v.onloadeddata = () => {
    $('coverSeek').max = Number.isFinite(v.duration) ? v.duration : 0;
    $('coverOk').disabled = $('coverSeek').disabled = false;
    v.currentTime = s.cover ?? Math.min(trimIn(s) + 0.1, v.duration || 0);
  };
  v.onerror = () => { $('coverErr').textContent = 'เบราว์เซอร์นี้อ่านภาพจากไฟล์นี้ไม่ได้'; };
  v.src = urls.get(s.src);
}

function coverTick() {
  const v = $('coverVideo');
  $('coverSeek').value = v.currentTime;
  $('coverAt').textContent = fmtMark(v.currentTime);
}

function coverStep(sec) {
  const v = $('coverVideo');
  v.pause();
  v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + sec));
}

async function coverDone() {
  $('coverDlg').close();
  await save();
  drawThumbs();
  renderInsp();
}

$('coverVideo').ontimeupdate = $('coverVideo').onseeking = coverTick;
$('coverVideo').onplay = () => { $('coverPlay').textContent = '⏸'; };
$('coverVideo').onpause = () => { $('coverPlay').textContent = '▶'; };
$('coverVideo').onclick = $('coverPlay').onclick = () => {
  const v = $('coverVideo');
  if (v.paused) v.play().catch(() => {});
  else v.pause();
};
$('coverSeek').oninput = () => {
  $('coverVideo').pause();
  $('coverVideo').currentTime = Number($('coverSeek').value);
};
for (const [id, sec] of [['coverBack1', -1], ['coverBack', -0.1], ['coverFwd', 0.1], ['coverFwd1', 1]]) $(id).onclick = () => coverStep(sec);
$('coverPick').onchange = () => {
  coverFor.srcId = $('coverPick').value;
  loadCover(coverSource());
};
$('coverOk').onclick = guard(async () => {
  const v = $('coverVideo');
  const s = coverSource();
  if (!s) return $('coverDlg').close();
  v.pause();
  if (v.seeking) await loaded(v, 'seeked');
  s.cover = Math.round(v.currentTime * 100) / 100;
  // the frame on show is the picture: no need to read the file again
  frames.set(frameKey(s), small(v, v.videoWidth, v.videoHeight));
  holdPreview(s);
  await coverDone();
});
$('coverAuto').onclick = guard(async () => {
  const s = coverSource();
  if (s) {
    delete s.cover;
    holdPreview(s);
  }
  await coverDone();
});
$('coverNo').onclick = () => $('coverDlg').close();
$('coverDlg').onclick = e => { if (e.target === $('coverDlg')) $('coverDlg').close(); };
$('coverDlg').addEventListener('close', () => {
  const v = $('coverVideo');
  v.onloadeddata = v.onerror = null;
  v.pause();
  v.removeAttribute('src');
  v.load();
  coverFor = null;
});
$('coverBtn').onclick = () => openCover(editShot(), edit.srcId);

$('goBtn').onclick = guard(go);
$('duckBtn').onclick = () => {
  toggleDuck();
  $('duckBtn').blur();
};
$('blackBtn').onclick = () => {
  toggleBlack();
  // a focused button would also be pressed by the Space meant for GO
  $('blackBtn').blur();
};
$('unmute').onclick = unmute;
$('outBtn').onclick = guard(openOutput);
$('fullBtn').onclick = () => {
  outputFull();
  $('fullBtn').blur();
};
$('cdBtn').onclick = guard(toggleCdPanel);
$('roomBtn').onclick = guard(toggleCdPanel);
showRoom();
$('cdCopy').onclick = guard(copyCdUrl);
$('cdUrl').onfocus = () => $('cdUrl').select();
$('cdTeam').onchange = renderCdPanel;

$('tpSeek').onpointerdown = () => { tpDrag = true; };
// a click that leaves the value where it was fires no change event: end the drag on release
for (const ev of ['pointerup', 'pointercancel']) addEventListener(ev, () => { tpDrag = false; });
$('tpSeek').oninput = () => seekTo(Number($('tpSeek').value));
$('tpSeek').onchange = () => {
  tpDrag = false;
  // a focused slider would swallow Space / Enter meant for Go
  $('tpSeek').blur();
};
$('bmAdd').onclick = guard(addBookmark);
$('tpPick').onchange = () => {
  pickFile($('tpPick').value);
  $('tpPick').blur();
};
for (const b of $('tpSide').children) b.onclick = () => {
  setBar(b.dataset.b);
  b.blur();
};
paintBar();
// the bar starts open (see #transport in index.html)
$('tpToggle').onclick = () => {
  const open = $('transport').hidden;
  $('transport').hidden = !open;
  $('tpToggle').classList.toggle('on', open);
  $('tpToggle').textContent = `แถบเวลา ${open ? '▴' : '▾'}`;
  $('tpToggle').blur();
};
new ResizeObserver(renderRuler).observe($('tpRuler'));
// lets the GO column match the screens' height (see #takeCol in style.css)
new ResizeObserver(() => $('stages').style.setProperty('--stageH', `${$('pvStage').offsetHeight}px`)).observe($('pvStage'));

$('cueBtn').onclick = () => {
  const m = $('addMenu');
  const close = fn => async () => {
    m.hidden = true;
    await fn();
  };
  const items = [
    menuItem('↑', 'อัปโหลด JSON…', close(() => $('cueFile').click())),
    menuItem('⎘', 'วาง JSON…', close(openCuePaste)),
  ];
  if (editShot()?.cues) items.push(menuItem('×', 'ลบ cue ของ scene นี้', close(async () => {
    if (await askDelete(`ลบ cue ทั้งหมดของ scene "${editShot().name}"?`)) await clearCues();
  })));
  items.push(menuItem('↓', 'ดาวน์โหลดตัวอย่าง JSON', close(downloadCueExample)));
  m.replaceChildren(...items);
  placeMenu($('cueBtn').getBoundingClientRect());
};

for (const k of ['trimIn', 'trimOut']) {
  $(k).onchange = guard(() => setTrimOf(editSrc(), k, Number($(k).value)));
  $(k).onkeydown = e => { if (e.key === 'Enter' || e.key === 'Escape') $(k).blur(); };
}
$('loopOn').onchange = guard(async () => {
  const src = editSrc();
  if ($('loopOn').checked) src.loop = true;
  else delete src.loop;
  const shot = editShot();
  // in a playlist this takes a video out of the queue or puts it back, so the scene starts anew
  if (isList(shot) && src.type === 'video') return shotChanged(shot);
  // switch it on whatever is already playing, without restarting it
  for (const st of Object.values(stages)) {
    for (const m of st.el.querySelectorAll(`[data-sid="${src.id}"]`)) setTrim(m, src);
  }
  await save();
});
$('plLoop').onchange = guard(async () => {
  const shot = editShot();
  const was = isList(shot);
  if ($('plLoop').checked) shot.plLoop = true;
  else delete shot.plLoop;
  if (!was) orderQueue(shot);
  // without Playlist ticked, Loop is what switches the songs between "in turn" and "all at once"
  if (was !== isList(shot)) await shotChanged(shot);
  else await save();
});
$('cueFile').onchange = guard(async () => {
  const f = $('cueFile').files[0];
  // let the same file be picked again after it has been fixed
  $('cueFile').value = '';
  if (f) await setCues(await f.text());
});
function openCuePaste() {
  $('cueText').value = '';
  $('cueErr').textContent = '';
  $('cueDlg').showModal();
}
$('cueOk').onclick = async () => {
  // a toast would sit behind the dialog, so report bad JSON inside it
  try {
    await setCues($('cueText').value);
    $('cueDlg').close();
  } catch (e) {
    $('cueErr').textContent = e.message;
  }
};
$('cueCancel').onclick = () => $('cueDlg').close();

$('askYes').onclick = () => askDone?.(true);
$('askNo').onclick = () => askDone?.(false);
// a click on the dimmed area around the box
$('askDlg').onclick = e => { if (e.target === $('askDlg')) askDone?.(false); };
// closed some other way (Esc)
$('askDlg').addEventListener('close', () => askDone?.(false));

setInterval(countdownTick, 200);
setInterval(drawThumbs, 1000);
setInterval(slideTick, SLIDE_TICK);

// neither library is needed to run a show, so load them without holding up the page
loadScript(PEERJS_URL).then(startPeer, () => setPeerState('nolib'));
loadScript(QR_URL).then(() => { if (!$('cdPanel').hidden) renderCdPanel(); }, e => console.error(e));

$('inspBtn').onclick = () => {
  showInsp($('insp').hidden);
  // Space and Enter are GO again, not another press of this button
  $('inspBtn').blur();
};
$('inspClose').onclick = () => showInsp(false);

$('srcBtn').onclick = () => {
  if (!$('addMenu').hidden && $('addMenu').dataset.kind === 'src') $('addMenu').hidden = true;
  else openSrcMenu();
};
$('addSrcBtn').onclick = guard(() => openAddMenu($('addSrcBtn'), def => addSource(editShot(), def), false));
$('fitBtn').onclick = guard(fitSource);
// the picture settings open from a button, like the Sources list, and stay open while editing
$('geomBtn').onclick = () => {
  const p = $('geomPanel');
  p.hidden = !p.hidden;
  $('geomBtn').classList.toggle('on', !p.hidden);
  if (p.hidden) return;
  const r = $('geomBtn').getBoundingClientRect();
  p.style.left = `${Math.max(8, Math.min(r.left, innerWidth - p.offsetWidth - 8))}px`;
  p.style.top = `${Math.max(8, r.top - p.offsetHeight - 6)}px`;
};
$('pdfPrev').onclick = guard(() => setPage(editSrc(), (editSrc().page ?? 1) - 1));
$('pdfNext').onclick = guard(() => setPage(editSrc(), (editSrc().page ?? 1) + 1));
$('pdfPage').onchange = guard(() => setPage(editSrc(), Number($('pdfPage').value)));
$('pdfPage').onkeydown = e => { if (e.key === 'Enter') $('pdfPage').blur(); };
$('splitBtn').onclick = openSplitMenu;
$('repickBtn').onclick = guard(() => pickScreen(editSrc()));
$('pvStage').addEventListener('pointerdown', onStagePointerDown);

$('shotName').oninput = () => {
  const shot = editShot();
  if (!shot) return;
  shot.name = $('shotName').value;
  const t = document.querySelector(`#layers .shot[data-id="${shot.id}"]`);
  if (t) {
    t.title = shot.name;
    t.querySelector('.name').textContent = shot.name;
  }
  saveSoon();
};
$('srcName').oninput = () => {
  const s = editSrc();
  const v = $('srcName').value.trim();
  // an empty box keeps the old name rather than leaving a nameless source
  if (!s || !v) return;
  s.name = v;
  // the countdown and seek bar read the name off the media that is already playing
  for (const st of Object.values(stages)) {
    for (const m of st.el.querySelectorAll(`[data-sid="${s.id}"]`)) m.dataset.name = v;
  }
  $('srcBtn').querySelector('.name').textContent = v;
  saveSoon();
};
$('srcName').onchange = renderInsp;
$('srcName').onkeydown = e => {
  if (e.key === 'Enter' || e.key === 'Escape') $('srcName').blur();
};
$('srcUrl').onchange = guard(async () => {
  const s = editSrc();
  const url = $('srcUrl').value.trim();
  // the field may still hold another source's address (the remote or an undo moved the selection)
  if (s?.type === 'stream' && s.id === $('srcUrl').dataset.sid && url !== s.url && checkUrl(url)) await setUrl(s, url);
  renderInsp();
});
$('srcUrl').onkeydown = e => {
  if (e.key === 'Escape') $('srcUrl').value = editSrc()?.url ?? '';
  if (e.key === 'Enter' || e.key === 'Escape') $('srcUrl').blur();
};
$('shotNote').oninput = () => {
  const shot = editShot();
  if (!shot) return;
  const v = $('shotNote').value.trim();
  if (v) shot.note = v;
  else delete shot.note;
  const t = document.querySelector(`#layers .shot[data-id="${shot.id}"]`);
  if (t) {
    t.title = shot.note ? `${shot.name}\n✎ ${shot.note}` : shot.name;
    t.classList.toggle('noted', !!shot.note);
  }
  showNotes();
  saveSoon();
};
$('shotNote').onkeydown = e => {
  if (e.key === 'Enter' || e.key === 'Escape') $('shotNote').blur();
};
$('shotName').onkeydown = e => {
  if (e.key === 'Enter' || e.key === 'Escape') $('shotName').blur();
};

for (const inp of document.querySelectorAll('#geom input')) {
  inp.oninput = () => onGeomInput(inp);
  // show the clamped value once editing ends
  inp.onchange = renderInsp;
}

for (const b of document.querySelectorAll('.trans')) b.onclick = () => setTrans(b.dataset.t);

document.addEventListener('pointerdown', e => {
  if (!e.target.closest('#cdPanel, #cdBtn, #roomBtn')) $('cdPanel').hidden = true;
  // dragging on Preview is part of editing the picture, so it leaves the panel open
  if (!e.target.closest('#geomPanel, #geomBtn, #pvStage')) {
    $('geomPanel').hidden = true;
    $('geomBtn').classList.remove('on');
  }
  if (e.target.closest('#addMenu, .addShot, #addSrcBtn, #srcBtn, #splitBtn, #menuBtn, #cueBtn, #themeBtn, #themeTopBtn')) return;
  $('addMenu').hidden = true;
  capture = null;
});

// Ctrl+key = shot shortcut, Space / Enter = Go
document.addEventListener('keydown', e => {
  if (!cur || e.repeat) return;
  // while a dialog is up, keys belong to it (Enter must not fire GO behind it)
  if (document.querySelector('dialog[open]')) return;
  if (capture) return guard(onCaptureKey)(e);
  if (e.target.closest('input, textarea, select, [contenteditable]')) return;
  // Ctrl+Z / Ctrl+Y undo unless the user has given that key to a scene
  const z = e.code === 'KeyZ' ? (e.shiftKey ? redo : undo) : e.code === 'KeyY' ? redo : null;
  if (e.ctrlKey && !e.metaKey && !e.altKey) {
    if (runHotkey(e.code)) e.preventDefault();
    else if (z) {
      e.preventDefault();
      guard(z)();
    }
    return;
  }
  if (e.metaKey && !e.ctrlKey && !e.altKey && z) {
    e.preventDefault();
    return guard(z)();
  }
  // arrows, and the PageUp / PageDown that presentation clickers send, turn the PDF
  const turn = { ArrowRight: 1, PageDown: 1, ArrowLeft: -1, PageUp: -1 }[e.code];
  if (turn && !e.metaKey && !e.altKey) {
    if (pdfKey(turn)) e.preventDefault();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.code === 'KeyB') {
    e.preventDefault();
    return toggleBlack();
  }
  if (e.code === 'KeyD') {
    e.preventDefault();
    return toggleDuck();
  }
  if (e.code !== 'Space' && e.code !== 'Enter' && e.code !== 'NumpadEnter') return;
  e.preventDefault();
  // otherwise the key would also re-click whichever button has focus
  if (document.activeElement instanceof HTMLButtonElement) document.activeElement.blur();
  go();
});

addEventListener('pagehide', () => outWin?.close());

// Keep the computer awake while a window of the app is in view. The browser drops the
// lock whenever that window is hidden (or may drop it, e.g. on low battery), so it is
// asked for again. Output holds its own: it stays in view when the control page is not.
function keepAwake(w) {
  if (!w.navigator.wakeLock) return;
  let lock = null, asking = false;
  const ask = async () => {
    if (w.closed || asking || w.document.visibilityState !== 'visible' || (lock && !lock.released)) return;
    asking = true;
    // refused: the next try may work
    try { lock = await w.navigator.wakeLock.request('screen'); } catch { /* keep going */ }
    asking = false;
  };
  w.document.addEventListener('visibilitychange', ask);
  w.addEventListener('pointerdown', ask);
  const timer = w.setInterval(ask, 30000);
  w.addEventListener('pagehide', () => w.clearInterval(timer));
  ask();
}
keepAwake(window);

if (IN_BROWSER) setupBrowserHome();

for (const db of [0, -6, -12, -24, -36, -48]) {
  const t = el('span', '', db);
  t.style.bottom = pct(1 - db / DB_FLOOR);
  $('meterScale').append(t);
}
meterTick();

guard(renderRecent)();
guard(async () => {
  try {
    await resumeProject();
  } catch (e) {
    // moved or deleted since: just stay on the home page
    sessionStorage.removeItem(OPEN_KEY);
    throw e;
  }
})();
