# Code audit — 31 October 2026

Full review of the extension after the initial build. Every defect below was
reproduced with a test before being fixed, and each fix is covered by a
regression test that fails against the old code.

Suites: **160 checks across 8** (`npm test`).

---

## Critical

### 1. Pagination could never terminate
`paginate()` advanced its cursor with `rr.bookmark ?? rr.options?.bookmarks?.[0]`.
The second half of that expression is **the cursor we just sent, echoed back in
the request options** — so whenever Pinterest returned a page without a fresh
top-level bookmark, the crawler re-requested the same page forever.

Reproduced: a 50-pin board emitted **9,975 duplicate pins across 404 requests**
and was still going when the harness cut it off. In a browser this grows
`job.assets` without limit until the tab dies, while hammering Pinterest hard
enough to earn a rate-limit.

Fixed: only a new top-level `bookmark` advances the feed; repeated cursors stop
the walk; a 2,000-page ceiling and an empty-page run-length guard backstop it.
→ `tests/pagination.test.mjs`

### 2. Two ways to hang a download job permanently
`chrome.downloads.download()` resolving and `onChanged` firing are separate IPC
round-trips with no ordering guarantee.

- **Event beats registration.** A cached or tiny file can report `complete`
  before `active.set(id, task)` runs. The delta was dropped, the task sat in
  `active` forever, and the drain promise never settled — job stuck on
  "downloading" until the extension was reloaded.
- **Event never arrives.** A dropped notification left the same deadlock with no
  recovery path at all.

Fixed: terminal deltas arriving before registration are parked in a bounded
buffer and replayed; a 20-second watchdog reconciles `active` against
`chrome.downloads.search()`. A download Chrome still reports as in-progress is
*not* killed early. → `tests/download-queue.test.mjs` (6 scenarios)

### 3. "Retry failed" silently did nothing
A filtered selection is re-numbered before download, so the failure records
carried paths that existed only in the dispatched list — but `retryFailed()`
matched them against `job.assets`. The filter returned empty and the button
appeared to work while doing nothing.

Fixed: the dispatched list is retained as `job.runAssets` and matched against
that; an unmatchable retry now says so instead of pretending.

---

## Significant

### 4. The offscreen document leaked, pinning the worker awake forever
`ensureOffscreen()` ran at job start, but the `ready` pause (review-and-select
and every ZIP job) returned before `closeOffscreen()`. The document's keepalive
port kept reconnecting on a 21-second cycle indefinitely, holding the service
worker resident long after the job finished — a battery drain with no upside.
Fixed: every terminal and paused path now releases it.

### 5. Megabytes of JSON re-serialised hundreds of times per run
`persistSoon()` wrote the entire job — including every asset — on each progress
tick. A 5,000-pin board meant re-serialising multi-megabyte JSON every 800 ms
for the length of the download.
Fixed: storage is split. The summary is hot and cheap; the asset arrays are
written only at milestones.

### 6. CSV export would break on large boards
Sidecars were handed to `chrome.downloads` as `data:` URLs. A 5,000-pin CSV
base64-encodes to roughly 2.7 MB, past the point where that is dependable.
Fixed: the offscreen document serves blob URLs instead, and the worker waits for
those downloads to finish before tearing the document down.

### 7. ZIP and PDF exports could not be cancelled
Cancel only messaged the worker; the manager's own fetch loop ran to completion.
Fixed: both loops poll an abort flag, and a cancelled ZIP still writes its
central directory rather than leaving a corrupt archive.

### 8. PDF export had no memory ceiling
A PDF is assembled entirely in memory. Several hundred full-size JPEGs plus the
output buffer will kill the tab.
Fixed: a 400-page ceiling with an explicit prompt, and the long edge scales down
as page count climbs. ZIP is recommended instead for large boards.

### 9. `manager.html` was exposed to pinterest.com
It was listed in `web_accessible_resources`, letting any page on pinterest.com
(or anything with script execution there) frame a privileged extension page and
drive it through URL parameters. Nothing ever loaded it from a web page — the
extension opens it itself.
Fixed: `web_accessible_resources` removed entirely; nothing needed it.

### 10. The worker claimed every message
The `onMessage` listener returned `true` unconditionally, promising an async
reply to messages intended for the offscreen document and leaving those senders
waiting on a port that never answered.
Fixed: it answers only the types it handles.

---

## Polish

11. **Unactionable errors.** A private board surfaced as `HTTP 403`. Statuses now
    map to plain instructions ("Sign in to Pinterest in this tab…").
12. **The in-page button ignored navigation.** Pinterest is a single-page app;
    the button mounted once at load, appeared on pages that cannot be downloaded,
    and never changed. It now hides itself where it does not apply and relabels
    itself ("Download pin" / "Download results" / "Download all boards").
13. **Dead settings.** `imageQuality` and `openManagerOnStart` were stored and
    surfaced in the UI but read by nothing. Removed, with a test asserting every
    control maps to a real setting.
14. **Empty `X-APP-VERSION`.** Sent as a blank header when the page blob was
    missing; now omitted, which is less conspicuous.
15. **No range selection.** Picking 300 of 500 tiles one click at a time.
    Shift-click now selects a range.
16. **Alarm period.** `0.4` minutes is clamped by Chrome to 30 s, exactly racing
    the worker's idle timeout. Set to 0.5 and documented as a backstop only.
17. **MIT licence added.**

---

## Backlog — built 5 November 2026

Four of the five gaps are now closed. See the section below.

### Remaining

**HLS video.** Streaming-only videos are recorded but cannot be saved as a single
file without segment stitching (fetch the m3u8, concatenate the TS segments, and
ideally remux to MP4). Rare in practice — the live test board resolved 12 of 12
videos to direct MP4 — and skippable by setting. Lowest value, highest effort.

---

# Follow-up build — 5 November 2026

## Resume and skip-existing

Both answer the same question — "did we already save this?" — so both are backed
by one **download ledger**: a persisted set of media content signatures.

The signature is the 32-hex content hash in a pinimg URL, which is **identical
across every size variant**. That matters: idea-pin images download at `1200x`
while regular pins use `/originals/`, and a re-pin of the same image on another
board is the same file. Signature identity catches all three.

An early version truncated the hash to 16 chars to save storage. A test fixture
with zero-padded ids collided every entry into one key and exposed the trade for
what it was — a few hundred KB against the risk of silently skipping a file the
user asked for. Now the full 128 bits are kept.

- **Resume.** The dispatch list is persisted *before* a run starts, and
  completions are flushed to the ledger every 10 files or 2 seconds. A worker
  restart mid-run now marks the job `interrupted` rather than failed, and Resume
  downloads exactly the difference. Verified end-to-end: a stalled 20-file run
  recorded 6, restarted into a fresh module against the same storage, and
  resumed to fetch precisely the remaining 14.
- **Skip-existing.** Off by default, deliberately: a stale ledger (files moved or
  deleted) would otherwise cause a silently incomplete download, which is worse
  than the duplicates you get without it. The count skipped is reported in the
  popup and manager, and Settings has a "Forget download history" reset.

## Manager

Title search (debounced), sort by board order / title / largest / newest, and
shift-click range selection. The selection count distinguishes selected from
shown. Verified against the 59-asset live fixture in a real browser: search
narrowed 59 → 10, largest-first led with 6016×4016, video filter returned exactly
the 10 MP4 assets.

## Profile crawl budget

`maxPins` was spent per board, so a cap of 100 across ten boards could crawl a
thousand pins. It is now a single budget for the whole profile, and the crawl
stops visiting boards once spent. A 3-board profile capped at 40 now collects 50
(one page of overshoot) instead of up to 300.

## Test coverage

**205 checks across 10 suites**, up from 143 at first build. New: the ledger
(20), a worker end-to-end suite that drives the real service worker through its
message interface including a simulated crash and resume (19), and module-load
smoke tests under a stubbed `chrome` API (11).


---

# Second audit — 5 November 2026

Two independent reviews (background/content, and UI/scale) were run against the
codebase, then every claim was verified against the code or the live CDN before
anything was changed. Several were real; a few were not, and are noted below.

## Silent data loss — the worst class

**A failed HLS download was recorded as a success.** `waitForDownloads` resolved
on `complete` **or** `interrupted` **or** its own timeout, and the HLS path read
"it stopped" as "it saved": the file was counted complete *and written to the
ledger*, so resume and skip-existing would never fetch it again. Self-
perpetuating, with no error shown. It now reports per-id outcomes and asks
`chrome.downloads.search` for ground truth on timeout rather than guessing.

**Cancelling during the crawl downloaded everything anyway.** `startJob`
discarded the crawl's result and never re-checked status, so a cancelled job
fell straight through to the download phase and the UI flipped from "Cancelled"
back to "Downloading".

## Hangs

**The queue deadlocked after cancel.** `#fail` re-queued a task's alternate URL
even once cancelled, stranding it in `pending` where `#pump` refuses to start
it — `remaining` never reached zero and the drain promise never settled.
Reproduced with a story-pin-shaped asset failing `SERVER_FORBIDDEN`.

**`CLEAR_JOB` left the queue running** into a null job, throwing on every
completion and leaking the offscreen document again.

## Scale — the manager at 5,000 assets

Measured in a real browser, before and after:

| | before | after |
|---|---|---|
| DOM nodes | 30,790 | **232** |
| Tiles rendered | 5,000 | **25** |
| Select all | 734ms | **2.8ms** |
| Filter change | 447ms | **10.3ms** |
| Scroll, per frame | ~400ms | **37ms** |
| Keyboard tab stops | 5,016 | **17** |
| Scroll-height drift | 12px | **0px** |
| Grid payload (50-pin board) | 48.7 MB | **2.4 MB** |

Four changes got there. The grid is **windowed** — only rows near the viewport
exist, with spacers holding the scroll height. **Selection no longer re-renders**;
it mutates the tiles already in the DOM. Tiles are **recycled** across scroll
windows. And the grid's offset is **cached** — reading `getBoundingClientRect`
on every scroll forced a full layout of a 300,000px document, which alone
accounted for roughly 10x of the scroll cost.

**Thumbnails were the full originals.** `thumbUrl` pointed at `/originals/`, so
158px tiles fetched multi-megabyte files — 48.7 MB for a 50-pin board, and
gigabytes for a large one. Now a `474x` variant. Verified against the live CDN
that Pinterest transcodes every sized variant to JPEG, so a resized `.png` path
returns 403; the extension is normalised. Video posters have no sized variant
and are left alone.

## Accessibility

`aria-live="polite"` sat on the grid, so a screen reader was asked to announce
all 5,000 tiles on every filter, sort or Select all — while the status text,
selection count and error boxes, which should be announced, were in no live
region at all. Both are now the right way round. The grid gained roving
tabindex with arrow/Home/End/PageUp/PageDown navigation, Shift+Arrow range
extension and Ctrl/Cmd+A. Tiles carry one clean `aria-label` instead of three
competing fragments. The filter segment exposes `aria-checked`.

Contrast: the **light** theme was the failing one, not dark. `--ink-3` was
3.94:1 on paper (AA needs 4.5) at 10–11px, now 5.1:1. `--line` was 1.37:1
against WCAG 1.4.11's 3:1 for control boundaries, so a separate `--line-strong`
now draws inputs, selects and buttons.

## Quality

`input[type="search"]` was never in the theme's selector, so the manager's
search box rendered as a native white square Arial field in the middle of a
dark toolbar. `color-scheme: light dark` was missing, so native selects,
scrollbars, spinners and `confirm()` dialogs all rendered light on a dark page.
The sticky toolbar's offset was a hard-coded 62px against a 68px header — it
tucked under by 6px at desktop widths and 41px at 360px; it is now driven by a
ResizeObserver and measures 0px overlap from 360 to 1280.

## Claims that did not survive verification

- *"Arrow keys don't move focus."* They do — the first test dispatched the
  event on the wrong element.
- *"Video posters should be resized too."* They have no sized variant (236x
  returns 403) and are ~80KB already.
- Two review findings about duplicated listeners and lost scroll position were
  explicitly checked by the reviewer and found not to exist.

## Still open

- **Job serialisation.** Starting a second job while one runs can let the first
  job's tail stamp its result onto the second. Single-user, single-tab usage
  does not hit it; a proper fix means a job token threaded through the
  callbacks rather than reading module globals.
- **Alternate-URL extension.** When a `.jpg` 404s and the `.png` alternate
  succeeds, the file keeps the `.jpg` name.
- **Sidecar on resume/retry** overwrites the full CSV with only that run's
  subset, and lists assets that failed.
- **`maxPins` counts pins while crawling but assets afterwards**, so a
  carousel-heavy board can discard most of a capped run.


---

# Third audit — independent review by Codex (gpt-6.3-astra), December 2026

A full read-only review of the published repository. Every finding came with a
reproduction; each was re-verified against the code before anything changed, and
each fix is backed by a test that failed first. 15 findings: 7 high, 6 medium,
2 low, plus performance, privacy and test-quality notes.

## Fixed

**High**

1. **Resume trusted the global download history.** Download into folder A, change
   the destination to B, get interrupted, resume: it reported "Already complete"
   and put nothing in B. Resume now reads *the job's own* completion record (a
   per-job bitmap saved every 150 ms); the cross-run ledger is used only for
   skip-existing. Repeated interruptions also compounded the dispatch list (3, 5,
   then 12 entries); resume and retry now re-dispatch a *subset of an immutable
   manifest* and never append to it.
2. **The manager could show one board's heading over another board's pins, and
   export the wrong one.** Assets and selection are now bound to one job id
   (`AssetStore`); a different job clears the page at once; exporting is refused
   unless the pins on screen belong to the current job; the worker rejects a
   selection for a job id that is no longer current. Verified in a real browser.
3. **Overlapping jobs corrupted each other.** A second start while one runs is
   refused. Every long-running flow now captures the job it owns and checks it
   after each await, so a finishing run can no longer stamp "Finished" onto a job
   that replaced it. Every live queue now hears every download event (a cancelled
   queue's terminal events were routed to the newest queue and never settled).
4. **A profile's pins.csv leaked private board names.** One manifest went into
   the *first* board's folder listing *every* board. Manifests are now written
   per destination folder, listing only files saved there.
5. **A failed section vanished into a "successful" result.** The crawl fell back
   to scrolling, found nothing, and reported done. Feeds that cannot be read are
   now recorded as `partial` and shown as an **Incomplete** warning; the DOM
   fallback runs only when nothing at all was read, only on the page being
   downloaded, and never merges with API results. A feed that ends far short of
   the board's own pin count is flagged as a note.
6. **HLS recorded corrupt videos as successes.** The segment fetcher never
   checked `response.ok`, so a 403 page was stitched into a "video", saved, and
   written to the ledger. Every playlist and segment is now checked (status,
   non-empty, valid transport-stream sync byte, allowed host). ZIP export used to
   archive the `.m3u8` playlist text; it now stitches.
7. **Untrusted URLs reached `chrome.downloads`.** The DOM engine matched
   `pinimg.com` as a substring. One allowlist (`media-url.js`: https, Pinterest
   CDN host, media file types only; no SVG) now guards the normaliser, the queue
   (immediately before the download call), HLS playlists, and the manager's ZIP
   fetches. The DOM engine checks the parsed host.

**Medium**

8. **Retry forgot failures beyond the first 100** (it used the display-capped
   error list as its source). Retry now reads an uncapped per-job record.
9. **The keepalive never worked.** A port the offscreen document disconnects
   itself never fires its own `onDisconnect`, and an open port stopped resetting
   Chrome's idle timer in version 114. The offscreen document now sends a message
   every 20 s, which does.
10. **Metadata was overwritten, inaccurate or silently missing.** Manifests are now
    cumulative across resume/retry, list only files that were saved, use the real
    served URL and path, honour the CSV/JSON settings (including in ZIP), and
    report failures (`metadataError`) instead of discarding them.
11. **Cancel could still start downloads** (a cancel during a URL probe, or while
    `download()` was in flight). Both paths now check, and a download that
    registers after cancel is cancelled at once. A cancelled run writes no
    manifest.
12. **Ledger writes lost updates** (concurrent read-modify-write). Writes are
    serialised, failed batches are kept for retry, and flushes are far less
    frequent now that the ledger is no longer the crash-recovery record.
13. **A pin limit counted pins while crawling but files afterwards.** It now counts
    pins everywhere, through one shared budget across a board and its sections.
    Early stops (stuck cursor, page ceiling) are reported as incomplete; the
    500-result default for searches is stated in the UI and README.

**Low and other**

14. The ZIP output selector now opens on the job's mode; local export results
    survive a refresh.
15. Form captions are real `<label for>`s (11 controls had no accessible name).
16. Filenames: byte limits (a 95-character CJK title was 294 bytes), per-value
    sanitising (a board called "AC/DC" no longer becomes two folders), a hostile
    pin id can no longer inject path segments, and collision numbering is linear
    (5,000 identical titles: ~9 s, now well under a second).
17. Settings gained **Clear collected board data**.
18. ZIP built in memory (no file picker) is refused above 1,000 files rather than
    exhausting the tab.
19. `tools/e2e.mjs` exits non-zero on a fatal error or an incomplete result.

## Found by real-browser testing, not by the review

**The manager was mistaken for the Pinterest tab.** Checks like
`/pinterest\./.test(tab.url)` searched the *whole URL*, and the manager's own URL
carries the board it shows in a `?url=` parameter. From a manager opened by the
popup, "New download…" selected the manager itself and the crawl failed trying to
inject into an extension page. Four call sites now parse the host
(`isPinterestUrl`). This pre-dates this round and no unit test would have found
it; `tools/e2e-manager.mjs` did.

## Disputed

- **"Alternate-URL extension is still open"** — already fixed earlier; the
  handoff was stale.
- Codex could not exercise a live signed-in session; neither could the test
  suite until a signed-in account's secret boards were tried by hand.

## Still open

- **The ledger is rewritten whole on each flush.** Serialising it fixed the lost
  updates and batching cut the cost, but at tens of thousands of entries a flush
  is still megabytes. The real fix is an indexed store (IndexedDB).
- **A manager-built ZIP below 1,000 files without a file picker is still held in
  memory.** Acceptable at that size; streaming-only would be cleaner.
- **A board folder nested inside a second folder of the same name**, seen once on
  one machine, is unexplained. No code path produces it, and it did not recur in
  testing.

## Test coverage

**503 checks across 19 suites** (from 254). New: the URL allowlist (38), the
bitset (15), filenames (20), the manager's job binding and export helpers (34),
the offscreen keepalive (5), accessibility (11), the Pinterest-URL check (12), and
45 worker scenarios that each reproduce a review finding against the real service
worker. Plus two real-browser scripts against live Pinterest: `tools/e2e.mjs`
(crawl and download) and `tools/e2e-manager.mjs` (the stale-manager defect).
