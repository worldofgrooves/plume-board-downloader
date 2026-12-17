# Handoff — 17 December 2026

State: feature-complete against the Pin Toolbox audit; three independent code
reviews absorbed; **503 checks across 19 suites** passing; two real-browser
scripts passing against live Pinterest. Working tree clean.

```bash
npm test                         # everything offline
npm run zip                      # package to dist/
node tools/e2e.mjs download <board-url>   # real browser, live Pinterest
node tools/e2e-manager.mjs       # real browser: manager never shows the wrong board
```

The two `tools/` scripts need `npm i --no-save playwright-core` and a cached
Chrome-for-Testing build (they load the unpacked extension). Branded Chrome
ignores `--load-extension`. In a network-sandboxed shell they must run
unsandboxed.

---

## What the third review changed

See `docs/REVIEW.md`. In one paragraph: job state used to be global and recovery
leaned on a cross-run download history, which let resume skip files that were
never saved to the current folder, let two jobs overwrite each other, and let a
profile's metadata land in the wrong board's folder. Every job now owns a manifest
and a per-job done/failed record; every long-running flow checks it still owns the
job; manifests are per folder; incomplete crawls are reported, never "done".

The most useful lesson: **the real-browser script found a bug the review and the
unit tests both missed** — the manager page was mistaken for the Pinterest tab
because a URL check searched the whole string. Keep running `tools/e2e*.mjs`
after changes to the worker or manager.

---

## What is open, in the order I would do it

### 1. Ledger storage (performance, moderate effort)
The cross-run download history is one object rewritten whole on every flush.
Serialising it fixed lost updates and batching cut the cost, but at tens of
thousands of entries each flush is megabytes. Move it to IndexedDB with
per-signature writes. Only skip-existing depends on it now.

### 2. Run the new code against a real secret board
Everything was verified on public boards in an isolated browser, and the API path
was exercised against a signed-in account's boards earlier, secret ones included.
The *new* code has not run against a secret board. Do one board and one profile,
then check: the folder name, `pins.csv` beside the files, and no **Incomplete**
warning.

### 3. A board folder nested inside a second folder of the same name
Seen once, on one machine: files landed in `<root>/<Board>/<Board>/`. No code path
produces it and it did not recur. If it happens again, note the **Settings →
Sub-folder per download** value at the time.

### 4. Manager ZIP without a file picker
Below 1,000 files it is still built in memory. Fine in practice; streaming only
would be tidier.

---

## Things deliberately not done

- **Transmuxing HLS to MP4.** Pinterest serves MPEG-TS; concatenating segments
  gives a valid `.ts` that plays in VLC/IINA and remuxes losslessly with
  `ffmpeg -i in.ts -c copy out.mp4`. Real transmuxing means parsing PES packets
  and rebuilding a container.
- **`skipExisting` on by default.** A stale history would silently produce an
  incomplete download. Off by default, count always reported, resettable.
- **Masonry / `object-fit: contain`.** The grid crops to 3:4. For choosing pins
  that arguably fights the task — a design call, so it is yours.
- **A combined cross-board manifest for profile downloads.** Per-folder only, so
  sharing one board's folder can never expose another board's names.

---

## Where things live

```
src/common/     context (URL -> target, isPinterestUrl), pin-model, filename,
                ledger, bitset, media-url (the URL allowlist), hls, pdf, export
src/content/    page transport: resource API client + DOM-harvest fallback
src/background/ service worker (job ownership), download queue
src/offscreen/  ZIP writer, HLS stitching, CSV/JSON blobs, keepalive pings
src/manager/    windowed grid, asset-store (job binding), export-helpers
docs/AUDIT.md   the Pin Toolbox competitive audit + protocol findings
docs/REVIEW.md  all three code-audit rounds
tests/          19 suites; worker-harness.mjs is a scriptable Chrome stub
```

The fragile layer is still `src/content/content.js`: it depends on Pinterest's
undocumented `/resource/` endpoints. If they change, the DOM-harvest fallback
keeps images working but loses video, metadata and section awareness — and now
says so instead of reporting success.
