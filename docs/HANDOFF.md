# Handoff — 5 November 2026

State: feature-complete against the Pin Toolbox audit, two independent code
reviews absorbed, **254 checks across 12 suites** passing, working tree clean.

```bash
npm test          # everything
npm run zip       # package to dist/
```

Install: `chrome://extensions` → Developer mode → Load unpacked → this folder.

---

## The one thing I could never verify

Every claim in this repo was tested except one, because it needs your signed-in
session: **a real board with sections**.

Pinterest excludes section pins from the board feed by default
(`filter_section_pins: true`), so a downloader that ignores sections silently
loses most of a well-organised board. The code fetches them separately and it is
covered by mocks, but mocks are my own assumptions reflected back.

**Five-minute check:** run one sectioned board and compare the pin count
Pinterest shows against the files you get. That single number validates the
section path. If it is short, the place to look is `crawlBoard` in
`src/content/content.js` — specifically `listSections` and `crawlSectionPins`.

Also unverified for the same reason: secret boards, and your own profile's
board list.

---

## Verified in a real browser — 8 December 2026

The packaged extension was loaded into Chrome for Testing and driven end to end
(`tools/e2e.mjs`). Results against live Pinterest, logged out:

- Extension and service worker load; content script injects; launcher shows.
- `westelm/bedding` (4 sections): 452 pins collected in ~20s = 354 board-feed
  pins + 98 section pins, zero overlap by pin ID — the section path is right.
  Pinterest's own pin count (352) excludes section pins.
- `pinterest/official-news`: 58/58 files saved, 0 failed, 65 MB, named
  `PLM Pinterest/Official news/001. Title.jpg`, every file's extension matches
  its real content (JPG, PNG, GIF, MP4), `pins.csv` has a row per file.
- Fixed from this run: when the same image sits at board level and in a
  section, dedupe kept the board copy and dropped the section label. It now
  keeps the label.

Still unverified: secret boards (need a signed-in session).

## What is open, in the order I would do it

### 1. Job serialisation (correctness, moderate effort)
Starting a second job while one runs lets the first job's tail write its result
onto the second — including `closeOffscreen()`, which kills the new job's
keepalive mid-crawl. `job` and `queue` are module globals that every entry point
mutates freely.

Fix: mint a token per job, capture it in the queue callbacks and in
`runDownloads`' tail, and make every write a no-op when the token is stale.
Reject a `START_JOB` that arrives while one is running, or cancel the first
cleanly including its crawl (today `startJob` cancels the download queue but
leaves the old crawl hammering Pinterest's endpoints).

Single-user, single-tab usage does not hit this. Two manager tabs does.

### 2. Alternate-URL extension (small, visible)
`asset.path` and `asset.ext` are fixed before download. When a `.jpg` 404s and
the `.png` alternate succeeds, a PNG is written to `001. Title.jpg` and an
animated GIF loses its association. `DownloadQueue#begin` should rewrite the
path's extension when `urlIndex > 0` and record which URL actually served.

### 3. Sidecar on resume and retry (small, matters for your workflow)
`writeSidecars` always writes `pins.csv` with `conflictAction: 'overwrite'`
using only the current run's assets. Resume a 1,000-file job at 600 and the
400-row CSV replaces the 1,000-row one. The CSV also lists assets that failed,
asserting files that are not on disk. Merge against the existing manifest, and
either filter failures or add an outcome column.

### 4. `maxPins` means two different things (small)
The crawler caps on **pins**; `startJob` then slices on **assets**. One pin can
be several assets, so a carousel-heavy board capped at 50 collects 50 pins and
keeps ~50 files covering roughly 12 of them. Also `crawlBoard` spends the cap
per section rather than sharing a budget — the fix already applied to
`crawlProfile` was never carried across.

### 5. Host allowlist (defence in depth)
The DOM-harvest engine matches `img[src*="pinimg.com"]`, a substring test, so a
URL merely *containing* that string is harvested and handed to
`chrome.downloads`. The API engine is equally unvalidated. In normal use this
shows up as junk files mixed into a board; the hardening is a real host check in
`pin-model` plus an assert in `DownloadQueue#begin`.

---

## Things deliberately not done

- **Transmuxing HLS to MP4.** Pinterest serves MPEG-TS segments; concatenating
  them gives a valid `.ts` that plays in VLC/IINA and remuxes losslessly with
  `ffmpeg -i in.ts -c copy out.mp4`. Real transmuxing means parsing PES packets
  and rebuilding a container — a library's worth of work, easy to get subtly
  wrong. Verified end to end: ffprobe decodes the output as h264 720x1080 + aac.
- **`skipExisting` defaulting on.** A stale ledger (files moved or deleted)
  would silently produce an incomplete download. Duplicates are visible and
  harmless; a silent gap is not. Off by default, count always reported,
  resettable in Settings.
- **Masonry / `object-fit: contain`.** The grid hard-crops to 3:4. For choosing
  which pins to keep, that arguably fights the task — but it is a design call,
  so it is yours.

---

## Where things live

```
src/common/     context (URL -> target), pin-model (normalise), filename,
                ledger (what's been saved), hls, pdf, export, settings
src/content/    page transport: resource API client + DOM-harvest fallback
src/background/ service worker, download queue
src/offscreen/  ZIP writer, HLS stitching, CSV/JSON blobs
src/manager/    windowed grid, ZIP/PDF/print
docs/AUDIT.md   the Pin Toolbox competitive audit + protocol findings
docs/REVIEW.md  both code-audit rounds, with measurements
```

The fragile layer is `src/content/content.js`: it depends on Pinterest's
undocumented `/resource/` endpoints. If Pinterest changes them, the DOM-harvest
fallback keeps images working but loses video, metadata and section awareness.
`tests/fixtures/live-board.json` holds 50 real pins captured from a live board;
`tests/live-fixture.test.mjs` is the regression net over the whole data pipeline.
