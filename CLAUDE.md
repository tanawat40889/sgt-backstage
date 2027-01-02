# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

SGT Backstage: a browser-based show controller for projectors (Preview/Live switching of layered scenes, playlists, PDF slides, per-team cue countdowns, a phone remote). The UI is in Thai.

## Commands

No build step, no dependencies, no test suite. Plain HTML/CSS/JS served as static files.

```bash
python3 -m http.server 5184 -d .     # run locally → http://localhost:5184 (preview config "sgt-backstage")
node --check app.js                  # the only automated check: syntax
git push origin main                 # deploy → https://tanawat40889.github.io/sgt-backstage/
```

After a push, confirm the deploy by comparing `shasum` of the served file with the local one. GitHub Pages has once failed to start a build on its own; an empty commit pushed to `main` kicked it off.

Folder mode requires Chrome or Edge on desktop (File System Access API); other browsers use browser storage (below). Third-party code is loaded from CDNs only when needed: PeerJS (unpkg), qrcode-generator (unpkg), pdf.js (cdnjs), Noto Sans Thai (Google Fonts). The app must keep working when these fail to load.

## Architecture

### Pages
- `index.html` + `app.js` + `style.css`: the control page. Almost all logic lives in `app.js`, organised in `/* ---------- section ---------- */` blocks.
- `output.html`: the projector window. It has no logic of its own: the control page opens it with `window.open`, the page calls `opener.outputReady(window)`, and from then on the control page builds DOM directly inside it (`stages.out`).
- The scene panel (`#insp`, the right-hand column under the top bar) is closed by default so that the screens have the width; `showInsp()` opens it from a double click on a scene, the top bar button, "เปลี่ยนชื่อ" and a new empty scene. `#deck` is exactly as tall as its three layer rows. Each layer has its own colour (`--c1`–`--c3`, also in `remote.html`).
- `theme.css`: the colour themes (`data-color` on `<html>`, `sgtbs-color`), used by `style.css` and `ndi.html`; light / dark is `data-theme` (`sgtbs-theme`). Use the `--t…` variables for anything tinted; red and green stay reserved for Live and Preview. Both are picked in `openThemeMenu()`. Countdown, Remote and Output keep their own dark look.
- `countdown.html`, `remote.html`: standalone pages for other devices. They only talk to the control page through the "room" (below).
- `ndi.html` + `ndi/`: how to connect NDI cameras, which a browser cannot read. The page (linked from the add menu's "IP (URL)" section) builds copyable Terminal commands; `ndi/setup.command` installs once, without Homebrew (the owner's Mac is Apple Silicon with an old Intel brew that cannot install): GStreamer from the project's PyPI wheels into `gst/` (its `gst-launch` entry point is a Python wrapper that breaks background use, so `gst-env.sh` puts the real programs on PATH), NDI's `libNDI_for_Mac.pkg`, and go2rtc (`go2rtc_darwin_*.tar.gz`). `ndi/start.command` then runs on every use (bash 3.2): `ndisrc` encodes each camera to H.264 and pushes it into go2rtc, and the app reads `rtsp://127.0.0.1:8554/camN` like any rtsp camera. `ndi/go2rtc.yaml` must keep the `exec` / `ffmpeg` modules out: with `origin: "*"` any web page can talk to that socket. `NDI_TEST=1` sends test pictures instead of cameras. The camera IPs prefilled in `ndi.html` are the owner's. Install steps worked on the owner's Mac, and a real NDI camera's picture has arrived there (2027-01-01); two cameras at once is not yet confirmed.
- `ipad-test.html`: a temporary, unlinked page that checks on a real iPad what the app would need (output window, sound, browser storage, touch). Delete it once the iPad question is settled.

### Project = a folder on disk
Browsers without `showDirectoryPicker` (Safari, iPad; needs `createWritable`, Safari 26) keep projects in OPFS under `projects/<name>/` with the same layout, so everything that takes a directory handle works unchanged (section "projects kept in the browser"; `IN_BROWSER`). Media is added from the add menu, and each project is backed up / restored as a `.zip`, because the browser may drop its storage. To try it in Chrome, delete `window.showDirectoryPicker` before the page scripts run.

A project is a folder holding `<name>.sgtbs` (JSON) and `media/`. Files are referenced by relative path (`media/x.png`) and turned into blob URLs at load (`urls` map). Older `.sgtobs` files are opened by copying them to `.sgtbs`; the old file is never modified. `normalize()` upgrades older JSON shapes on load (v1 single-source shots → `sources[]`, 3 layers).

Data model: `layers[].shots[].sources[]`. The UI calls a shot a **scene**; the code still says `shot`. Source `type` is one of `image | video | audio | camera | mic | screen | pdf | stream`. A `stream` source is a network address (`url`): an MJPEG picture or an HLS `.m3u8` (hls.js first, the browser's own player second: Chrome 142+ claims HLS but fails on some streams). Its address can be edited in the inspector (`setUrl()`), which swaps only that picture on every stage. An `rtsp://` camera goes through go2rtc on the operator's own computer (`rtspPlay()`, `ws://127.0.0.1:1984/api/ws`, MP4 pieces into a MediaSource, reconnects by itself); Chrome asks for permission the first time. Such an address often holds the camera's password: it is saved as typed in the `.sgtbs`, but never goes into names, messages, logs or the room. go2rtc runs with this `go2rtc.yaml`, which leaves nothing open to the network:

```yaml
app:
  modules: [api, ws, rtsp, mp4]
api:
  listen: "127.0.0.1:1984"
  origin: "*"
  allow_paths: [/api/ws]
rtsp:
  listen: ""
```
 Browsers block `http://` addresses on an https page, so on the GitHub Pages site a stream must be `https://`. Audio / video sources may carry `trimIn` / `trimOut` (seconds; see `trimMedia()`, and use `endOf()` / `isDone()` rather than `duration` / `ended`). Picture sources carry geometry in canvas pixels (`x y w h`, canvas 1920×1080) plus `crop`/`feather` (percent), `diag`, `radius`. Shot-level options: `playlist`, `cross`, `plLoop`, `slides` / `slideSec` / `slideFade` (a scene's image sources shown one at a time in list order, looping; `slideTick()` runs every 50 ms here and in the Output window, and Preview holds on the selected picture. The pictures cross-fade inside an isolated `.slideGroup` with `plus-lighter` and one shared curve, so brightness never dips; `output.html` repeats those rules), `hotkey`, `note`, `cues`; `layer.clearHotkey` is the shortcut of the layer's empty ("ว่าง") tile. Saves go through `save()` / `saveSoon()` (debounced for keystroke-level edits). Every save is an undo step: `track()` keeps whole-project JSON snapshots (PDF page turns excluded), `stepHistory()` swaps one back in and rebuilds only the scenes that changed.

### Stages
`setStage(stage, ids, ms, mode)` diffs a per-layer selection into a stage; `mode` is `pv | live | out`. Each stage builds **its own copy** of every visible source with `shotNode()`, so Preview, Live and Output are three independent DOM trees: anything with state (video position, PDF page) has to be pushed to every copy (see `seekTo`, `setPage`, `regeom`). Rules that follow from this: sound plays only from `live`; Preview holds videos on a still frame; Output is always muted.

Source DOM is `.src > .view > media`. `applyGeom()` places it: the box uses canvas-pixel percentages, `.view` is the cropped picture sized with CSS container units, soft edges are CSS masks built by `fadeStops()`.

### Audio
Each live media element → its own gain (`_gain`, used by playlist crossfades) → `_duck` (lower the music) → `_lvl` (loudness leveling: each audio / video file is measured once by `levelOfFile()` (one gain per file, plus a gain curve per half second that `levelFollow()` plays along with the file), cached in localStorage and in the `levels` map; each source has two opt-in checkboxes, `level` and `flat`, on only when `true`) → the shot node's bus (`_bus`, used by Fade transitions) → `master` → speakers and two analysers (the meter). `runPlaylist()` sequences a shot's songs and videos and returns `{ tracks, jump(k) }`.

### Playlists
`queueOf(shot)` is what a Playlist / Loop scene plays, in source order: its audio files and its videos. A video with its own Loop ticked is not queued, it stays as a background. While a song plays, `songPictures()` / `pictureFor()` decide the picture: the one picked for the song (`pic` on the audio source), else song *n* takes picture *n*, else the picture loop (`slides`) runs. Pictures are paired like this only in a queue that has videos, or when a song has a picked picture; otherwise they stay as arranged. `showScene()` (driven by `slideTick()` and each change of track) shows whose turn it is; Output has no queue, `followLive()` copies the Live videos. `added` on a source records the order of adding, used once by `orderQueue()` when a playlist is first switched on (`ordered` stops it after that, or after ▲▼).

### Heartbeat
`countdownTick()` runs every 200 ms and drives everything time-based: the countdown, the seek bar (`transportTick` → `tp`), the Preview/Live song lists, and broadcasting to other devices (`{ d, p }` every tick, `{ st }` via `sendState()` only when changed). Many tests call it directly because timers are throttled in a hidden tab.

### Room (other devices)
A 6-digit code in `localStorage`. Two transports carry the same messages: `BroadcastChannel('sgtobs-countdown-<room>')` within one browser, and PeerJS (peer id `sgtobs-<room>`) across devices. Remote commands are `{ cmd, n }`; a remote in the same browser arrives over both transports, so `onRemote()` drops repeated `n`. Commands only act on scene/source ids that really exist in the project. Anyone with the code can control the show.

### Identifiers that still say "sgtobs"
IndexedDB `sgtobs` (recent folder handles), the room key and channel names, the PeerJS prefix and the picker ids keep the old name on purpose: renaming them would wipe users' recent-folder lists and change their room codes. `sessionStorage['sgtbs-open']` reopens the current project after a refresh, per tab.

## Conventions

- The product was renamed away from "Wirecast". Keep Wirecast's vocabulary out of the UI (shot → scene, Clear Layer → ว่าง, Smooth → Fade, the GO button).
- Bars and panels have fixed heights so the screens never jump while working; overflowing content scrolls sideways instead of wrapping.
- Destructive actions go through `askDelete()`; general confirmations through `ask()`.
- Comments explain why, not what.
- Removed on purpose; do not bring back without asking: Live-to-YouTube with a local Node/ffmpeg helper (commit `e86b5f4`, reverted in `4c6540a`), and a picture monitor on the remote.

## Verifying changes in the browser preview

- No real folder picker is available to an agent. Use the browser's private file system instead: `const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('Demo', { create: true }); await openFolder(d);`, and stub `window.showDirectoryPicker` to test the pick flows.
- Make test media in the page: PNGs from a canvas, WAV bytes by hand, a PDF by hand. Delete the test folder and its recent-list entry afterwards.
- The preview tab is usually hidden: `requestAnimationFrame` and `ResizeObserver` may not run, and screenshots can show a stale frame. Measure the DOM rather than trusting a screenshot.
- The preview browser caches `index.html` aggressively. After editing, run `fetch(f, { cache: 'reload' })` for `./` and each changed file, then navigate again.

## Project context (added 2026-12-14)

- Audience: operators running projector shows. Goal: free public web version.
- Status: `main` clean. Last deployed commit `1a53ff7` (2026-11-30). Feature history since 2026-11-25 is in `git log`.
- Recent changes (newest first):
  - `1a53ff7`, `2de0e72`: two loudness checkboxes ("ทุกไฟล์ดังเท่ากัน" across files, "เท่ากันตลอดไฟล์" within a file). Both start unticked. Files that relied on the old ticked default come back unticked after refresh; users must re-tick.
  - `3039452` to `25c0b08`: per-file loudness leveling, then within-file gain per half second.
  - `9830ea1`: scene editing controls moved to a side panel right of the scenes. Time bar open by default.
  - `6c53195`: selected scene keeps green or red frame on hover. Computer kept awake while app is visible (`keepAwake()`, Wake Lock API).
  - `cdc6149`: looping song fades out before restart and fades back in.
  - `6de53db`: trim start and end of a song or video, two separate values in seconds.
  - `615f855`, `6e0ab44`: ducking ("ลดเสียง", D key, remote) lowers music to 20% (`DUCK = 0.2`), after trying 50% and 35%.
  - `f8c5aed`: blackout (B key, remote), undo and redo, scene notes on Preview, Live and remote.
  - `de18b1f`: fullscreen button top right of the Output window. `0f6d532`: Output always opens at a fresh address.
  - `6ba1fa9`: one folder picker at a time, with a message if one is already open. Fixes the `showDirectoryPicker` "already active" error.
- Decisions (why):
  - Loudness leveling is opt-in and off by default. Music has intentional quiet and loud passages; leveling the whole file flattens them.
  - Output window URL bar cannot be hidden from the page (browser chrome). Fullscreen button is the workaround.
- UI spec from owner (2026-10-12), keep when changing UI:
  - Layers are shown as 1, 2, 3. The word "Layer" is not shown.
  - Scene shortcuts: one layer may not reuse a shortcut. Different layers may share one.
  - Scene tiles show a small picture of the scene, with its name below (owner changed this on 2027-01-02: the generated abbreviations read as nonsense and are gone, old files may still hold `abbr`). `drawThumb()` composes it from file frames; a camera, screen or stream is captured only while Preview or Live shows it. Remote tiles show the name.
  - A video source may carry `cover` (seconds), picked in `openCover()` (scene menu or source card) for its tile. Without it the tile takes the first frame that is not black. `cover` is left out of undo, like PDF pages. Preview holds a video on the same frame as the tile (`holdAt()`) until its start position is moved on the time bar; Live still starts from the beginning.
- Open and untested:
  - Playlist crossfade with loudness leveling: only a single file was tested. Test with a real playlist.
- Known issues:
  - Control page can be cached up to 10 min after deploy. Hard refresh (⌘⇧R) forces the new copy.
  - Output window always shows the browser URL bar.
