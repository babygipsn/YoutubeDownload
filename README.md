# YouTube Download Button

A Chromium MV3 extension that adds a download pill to YouTube's watch-page action row, styled to
sit alongside *Teilen* / *Speichern* / *Herunterladen*. Pick a container (mp4, mkv, mp3, ogg) and a
resolution; the file lands in your normal downloads folder.

Everything runs in the browser. There is no native host, no local server, and nothing to install
beyond the extension itself.

## Setup

```bash
npm run setup
```

That runs two generators — neither needs npm packages installed:

- `tools/fetch-vendor.mjs` downloads the pinned `@ffmpeg/core` tarball from the npm registry,
  verifies it against the registry's own integrity hash, and unpacks `ffmpeg-core.js` /
  `ffmpeg-core.wasm` (~31 MB) into `extension/vendor/`. MV3 forbids loading remote code, so the
  muxer has to ship inside the extension rather than come from a CDN at runtime. A record of what
  was installed is written to `extension/vendor/INTEGRITY.json`; a later run whose tarball hash
  differs refuses to overwrite it without `--force`.
- `tools/make-icons.mjs` rasterises the extension icons analytically — no image dependency.

Then load it:

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. **Load unpacked** → select the `extension/` directory

## How it works

```
content script ──► service worker ──► offscreen document ──► ffmpeg worker
  pill + menu       InnerTube call      chunked download        wasm mux
                    format model        blob delivery
```

**Getting stream URLs.** YouTube's web player no longer receives per-format URLs at all — its
`streamingData` carries only a `serverAbrStreamingUrl` and media is negotiated over SABR. The
mobile clients still return a plain `url` per format, so `src/lib/innertube.js` calls
`/youtubei/v1/player` with an iOS client context and falls back through ANDROID_VR and TVHTML5.

That call runs in the **content script**, not the service worker. YouTube answers 403 to any
request carrying an `Origin: chrome-extension://…` header, and an extension page cannot suppress
that header — `Origin` is forbidden to `fetch`. From a content script on youtube.com the request
is same-origin, so no `Origin` is attached and it looks like the page's own. The response is
handed straight to the service worker, which builds the model and keeps the stream URLs; the
isolated world is unreachable from YouTube's own scripts. Media fetches from googlevideo are
unaffected and run in the offscreen document, which accepts an extension origin fine.

Those URLs have a useful property: **no `n` parameter and no `signatureCipher`**. That removes the
usual weak point of a browser-based downloader — there is no signature to decipher, no throttle
parameter to transform, no `base.js` to parse, and therefore no `eval` sandbox. Full link speed,
and nothing that breaks when YouTube reshuffles its player bundle.

**Downloading.** `src/lib/fetcher.js` issues ranged `GET`s in 4 MB chunks, **strictly one at a
time**. That is a hard requirement, not a simplification: googlevideo answers 403 to overlapping
range requests on the same URL — nine parallel 4 MB ranges return 403 for eight of them, while the
same sequence run sequentially downloads the whole file. Concurrency gains nothing regardless,
because the server paces a single connection faster than the chunk loop consumes it.

Two further server limits shape the code: a single request may not span more than ~12 MB, and a
range-less request is refused outright, so every request carries a range. A 403 mid-download means
the URL is spent or expired; the job re-resolves a fresh one through the service worker (which
asks the tab) and retries the same offset, up to eight times per track.

**Muxing.** `src/lib/ffmpeg-jobs.js` holds the container table. No video is ever re-encoded — every
video container is a stream copy, which is both fast and the only way a large job fits in wasm's
32-bit address space:

| Container | Inputs | ffmpeg |
|---|---|---|
| mp4 | avc1 + m4a | `-c copy -movflags +faststart` |
| mp4 | vp9/av01 or opus | `-c copy -strict -2 -movflags +faststart` |
| mkv | any video + any audio | `-c copy` |
| mp3 | best audio | `-c:a libmp3lame -b:a 192k` |
| ogg | opus source | `-c:a copy -f ogg` |
| ogg | aac source | `-c:a libvorbis -q:a 5` |

Track bytes move into MEMFS one chunk at a time with each JS reference released as it goes, and the
ffmpeg worker is terminated before the output blob is allocated — wasm memory is never returned to
the OS, so tearing the worker down is the only way to reclaim it between jobs.

Stream URLs never reach the page's process. The content script receives labels and sizes only.

## Limits

- **Memory.** wasm32 caps out near 2 GB and a copy-remux holds input and output at once, so the
  practical ceiling is roughly 1080p at 60–90 minutes, or 4K at ~20 minutes. Jobs estimated above
  1.2 GB show a warning before they start. mkv is the cheapest container when you are near the
  limit.
- **Live streams** are not supported.
- **Age-restricted, members-only and region-blocked videos** usually fail on the mobile clients,
  which are not signed in. The dropdown says so rather than hanging.
- **Some individual videos** refuse media requests with 403 at every quality even though their
  player response resolves normally. That is a per-video restriction on YouTube's side, not
  something the extension can route around.
- **Client versions age.** If YouTube starts rejecting the client contexts in
  `src/lib/innertube.js`, bump `clientVersion` there — it is the only thing that needs touching.

## Layout

```
extension/
  manifest.json
  _locales/{en,de}/messages.json
  src/
    content/content.js        pill injection, dropdown, progress, same-origin player fetch
    content/ui.css            styled from YouTube's own CSS custom properties
    background/service-worker.js  format model, job + download lifecycle
    offscreen/offscreen.js    download + ffmpeg orchestration
    offscreen/ffmpeg-worker.js    wraps the wasm core
    lib/innertube.js          player-response client ladder
    lib/formats.js            stream table -> menu model, choice -> concrete streams
    lib/fetcher.js            ranged sequential download, resumable via URL refresh
    lib/ffmpeg-jobs.js        per-container ffmpeg argv
    lib/filename.js           filename template and sanitising
    lib/messages.js           message types, phases, error codes
  vendor/                     ffmpeg core (generated, git-ignored)
tools/
  fetch-vendor.mjs
  make-icons.mjs
```
