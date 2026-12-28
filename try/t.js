(async () => {
  const MUX = 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8';
  const IMG = 'https://tanawat40889.github.io/sgt-backstage/icon-180.png';
  const out = document.createElement('pre');
  out.id = 'T';
  out.style.cssText = 'position:fixed;left:0;bottom:0;z-index:9999;background:#fff;color:#000;font:11px/1.35 monospace;margin:0;padding:6px;max-width:62vw;max-height:60vh;overflow:auto;white-space:pre-wrap';
  document.body.append(out);
  const log = (...a) => { out.textContent += a.join(' ') + '\n'; };
  const ok = (name, yes, more = '') => log(yes ? 'PASS' : 'FAIL', name, more);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const until = async (fn, ms = 15000) => { for (const t = Date.now(); Date.now() - t < ms; await wait(200)) if (fn()) return true; return false; };
  addEventListener('error', e => log('PAGE ERROR', e.message));
  addEventListener('unhandledrejection', e => log('REJECTION', e.reason));
  const st = m => stages[m].el;
  const el1 = (m, id) => st(m).querySelector(`[data-src="${id}"] .view`)?.firstChild;
  const playing = v => v?.videoWidth > 0 && v.currentTime > 0.5 && !v.paused;
  const tags = m => [...st(m).querySelectorAll('.tag')].map(t => t.textContent).join(' | ');
  const how = v => (v._hls ? 'hls.js' : v.src.startsWith('http') ? 'native' : 'none');
  // sound may only start after a click, and the scenes under test have some
  const go1 = Object.assign(document.createElement('button'), { textContent: 'START TEST' });
  go1.style.cssText = 'position:fixed;left:40%;top:40%;z-index:10000;font-size:30px;background:#fff;color:#000';
  document.body.append(go1);
  await new Promise(r => { go1.onclick = r; });
  go1.remove();
  try {
    log(TRY.old ? 'LIVE SITE CODE' : 'NEW CODE', navigator.userAgent.match(/Chrome\/\d+/)?.[0]);
    log('canPlayType HLS =', JSON.stringify(document.createElement('video').canPlayType('application/vnd.apple.mpegurl')));

    // a camera made from a canvas
    const cv = Object.assign(document.createElement('canvas'), { width: 320, height: 180 });
    setInterval(() => { const c = cv.getContext('2d'); c.fillStyle = `hsl(${Date.now() / 20 % 360} 80% 50%)`; c.fillRect(0, 0, 320, 180); }, 50);
    navigator.mediaDevices.getUserMedia = async () => cv.captureStream(20);
    navigator.mediaDevices.enumerateDevices = async () => [{ kind: 'videoinput', deviceId: 'cam1', label: 'fake cam' }];

    const root = await browserRoot();
    await root.removeEntry('ZZtest', { recursive: true }).catch(() => {});
    await openFolder(await root.getDirectoryHandle('ZZtest', { create: true }));
    const media = await cur.dir.getDirectoryHandle('media', { create: true });
    await writeFile(media, 'a.mp4', await (await fetch(TRY.media)).blob());
    await writeFile(media, 'p.png', await (await fetch(IMG)).blob());

    // a second document standing in for the Output window
    const fr = Object.assign(document.createElement('iframe'), { src: 'output.html' });
    fr.style.cssText = 'position:fixed;right:0;bottom:0;width:36vw;height:20vw;z-index:9998;border:2px solid red';
    document.body.append(fr);
    ok('output attached', await until(() => stages.out));

    setTrans('cut');
    const add = async def => { await addShot(0, def); return editSrc(); };

    // 1. full address
    let s = await add({ type: 'stream', name: streamName(MUX), url: MUX });
    go();
    for (const m of ['pv', 'live', 'out']) {
      const good = await until(() => playing(el1(m, s.id)));
      const v = el1(m, s.id);
      ok(`HLS plays on ${m}`, good, `${how(v)} ${v.videoWidth}x${v.videoHeight} t=${v.currentTime.toFixed(1)} err=${v.error?.code ?? '-'} ${v.error?.message ?? ''}`);
    }
    log('  tags:', tags('live') || '(none)');

    // 2. host only
    const h = await add({ type: 'stream', name: 'test-streams.mux.dev', url: 'https://test-streams.mux.dev' });
    await until(() => tags('pv'), 10000);
    log('host only ->', tags('pv') || '(no message)');

    if (TRY.old) return log('DONE');
    ok('host only is explained', /m3u8/.test(tags('pv')));

    // 3. edit it in the inspector, as a person would, while it is on Live next to a playing video
    const vid = newSource(cur.data.canvas, { type: 'video', name: 'a.mp4', src: 'media/a.mp4' });
    await loadUrl(vid.src);
    editShot().sources.push(vid);
    await shotChanged(editShot());
    edit.srcId = h.id;
    renderInsp();
    go();
    await until(() => el1('live', vid.id)?.currentTime > 2);
    const vEl = el1('live', vid.id), t0 = vEl.currentTime;
    ok('URL field shows for a stream', !$('urlGrp').hidden && $('srcUrl').value === h.url, $('srcUrl').value);
    const type = async (text, key = 'Enter') => {
      const f = $('srcUrl');
      f.focus();
      f.select();
      document.execCommand('insertText', false, text);
      f.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      await wait(300);
    };
    await type('not a url');
    ok('bad address refused', h.url === 'https://test-streams.mux.dev' && $('srcUrl').value === h.url, $('toast').textContent);
    await type('https://example.com/x', 'Escape');
    ok('Esc leaves it as it was', h.url === 'https://test-streams.mux.dev' && $('srcUrl').value === h.url);
    await type(MUX);
    for (const m of ['pv', 'live', 'out']) ok(`edited address plays on ${m}`, await until(() => playing(el1(m, h.id))), how(el1(m, h.id)));
    ok('old message is gone', !tags('live').includes('m3u8'), tags('live'));
    ok('the video beside it did not restart', el1('live', vid.id) === vEl && vEl.currentTime > t0 + 0.3 && !vEl.paused, `${t0.toFixed(1)} -> ${vEl.currentTime.toFixed(1)}`);
    const disk = async () => JSON.parse(await (await cur.fh.getFile()).text()).layers[0].shots.at(-1).sources[0];
    ok('saved in the project', (await disk()).url === MUX);

    // 4. undo / redo
    await undo();
    ok('undo puts the address back', editSrc().url === 'https://test-streams.mux.dev' && (await disk()).url === 'https://test-streams.mux.dev' && $('srcUrl').value === editSrc().url);
    await redo();
    ok('redo', editSrc().url === MUX && await until(() => playing(el1('live', h.id))));

    // 5. name rules
    await type(IMG);
    ok('name follows the host', editSrc().name === 'tanawat40889.github.io', editSrc().name);
    ok('picture address shows on all', await until(() => ['pv', 'live', 'out'].every(m => el1(m, h.id).naturalWidth > 0)));
    $('srcName').value = 'กล้องหน้า'; $('srcName').oninput();
    await type(MUX);
    ok('own name is kept', editSrc().name === 'กล้องหน้า');

    // 6. failures
    await type('https://test-streams.mux.dev/none/none.m3u8');
    await until(() => tags('pv').includes('สตรีม'), 40000);
    ok('dead .m3u8 is explained', tags('pv').includes('สตรีมไม่ตอบ'), tags('pv'));
    await type('http://192.168.1.50/stream.m3u8');
    await until(() => tags('pv').includes('http'), 40000);
    ok('http on https is explained', tags('pv').includes('http://'), tags('pv'));
    ok('one message only', st('pv').querySelectorAll('.tag').length === 2, tags('pv'));

    // 7. the browser's own player as second choice
    const was = Hls.isSupported;
    Hls.isSupported = () => false;
    await type(MUX);
    const nat = await until(() => playing(el1('pv', h.id)), 20000);
    log(nat ? 'INFO own player plays Mux too' : 'INFO own player does NOT play Mux', how(el1('pv', h.id)), 'err=', el1('pv', h.id).error?.message ?? '-', tags('pv'));
    Hls.isSupported = was;

    // 8. the other kinds
    const cam = await add({ type: 'camera', name: 'cam', deviceId: 'cam1', label: 'fake cam' });
    go();
    ok('camera', await until(() => playing(el1('live', cam.id)) && playing(el1('out', cam.id))));
    ok('URL field hidden for others', $('urlGrp').hidden);
    const pic = await add({ type: 'image', name: 'p.png', src: 'media/p.png' });
    go();
    ok('image', await until(() => el1('live', pic.id).naturalWidth > 0 && el1('out', pic.id).naturalWidth > 0));
    const v2 = await add({ type: 'video', name: 'a.mp4', src: 'media/a.mp4' });
    go();
    ok('video', await until(() => playing(el1('live', v2.id)) && playing(el1('out', v2.id))));

    // 9. nothing keeps downloading
    const s2 = await add({ type: 'stream', name: 'x', url: MUX });
    go();
    await until(() => playing(el1('out', s2.id)));
    const outV = el1('out', s2.id), livV = el1('live', s2.id);
    outputClosed();
    ok('closing Output stops its player', !outV._hls && !outV.src);
    fr.remove();
    await closeProject();
    ok('closing the project stops the rest', !livV._hls && !livV.src);
    await root.removeEntry('ZZtest', { recursive: true });
    // leave one on screen to look at
    await openFolder(await root.getDirectoryHandle('ZZtest', { create: true }));
    await add({ type: 'stream', name: streamName(MUX), url: MUX });
    go();
    await until(() => playing(el1('live', editSrc().id)));
    log('DONE');
  } catch (e) { log('CRASH', e.stack); }
})();
