# Plume Board Downloader

Save entire boards from Pinterest at original resolution — images, video, idea
pins, carousels and sections — into neatly named folders. Free, open source,
and with no pin cap of its own.

> Not affiliated with or endorsed by Pinterest, Inc. It downloads only what your
> own signed-in account can already see.

## Why it exists

The popular paid tool for this caps its free tier at 15 pins and charges
$14.99 a month for the rest. Saving your own moodboards shouldn't be a
subscription. This is a complete, independent replacement — no code was taken
from any existing extension.

## What it does

- **Whole boards, sections, profiles, searches and single pins**
- **True original resolution** — tries the uploaded original first (often a
  multi-megabyte PNG), and only falls back to Pinterest's resized copies when
  the original isn't available
- **Video** as direct MP4. The few videos Pinterest only streams (HLS) are
  stitched into a `.ts` file; if any piece of one can't be fetched, that video is
  reported as failed instead of being saved broken
- **Secret boards**, through your own signed-in session
- **Named and numbered files** — `Board Name/001. Pin title.jpg`, ready for
  Photoshop, InDesign or Figma; naming is fully templated
- **ZIP, PDF and print sheet** exports, plus `pins.csv` / `pins.json` metadata
  (titles, source links, dimensions, sections)
- **Resume** after a browser restart, and **skip what you've already saved**
  when re-pulling a board
- A review grid to pick individual pins, with search, sort and range selection,
  that stays fast on boards of thousands of pins

## Install

Not in the Chrome Web Store — load it directly. Works in Chrome, Brave, Edge
and other Chromium browsers (version 116+).

1. Download this repository (green **Code** button → **Download ZIP**) and unzip
   it somewhere permanent — the browser loads it from that folder every time.
2. Open `chrome://extensions` (or `brave://extensions`) and turn on
   **Developer mode**.
3. Click **Load unpacked** and choose the folder.
4. Sign into Pinterest in that browser, open a board, and click the extension.

To update, replace the folder with a newer download and click the reload arrow
on the extension's card.

## Use

Open a board and click the extension → **Download all**, or **Review & select**
to choose pins first. Keep the Pinterest tab open while pins are being
collected; downloading carries on in the background after that.

Expect more files than Pinterest's pin count: its count leaves out pins inside
sections, and carousels and idea pins become several files each.

### Good to know

- **If something couldn't be read, it says so.** A section Pinterest refuses, or
  a board that ends far short of its own pin count, shows an **Incomplete**
  warning in the manager and in the status line. A run is never reported as a
  clean success when part of it is missing.
- **Searches stop at 500 results** unless you set a higher limit in the popup,
  because a search feed is effectively endless. Boards, sections and profiles
  have no cap unless you set one; a limit counts pins, not the files they
  expand into.
- **One download at a time.** Starting another while one runs is refused; cancel
  the first, or wait.
- **Big ZIPs need the save dialog.** The archive streams to a file you choose.
  If your browser blocks that, boards over 1,000 files are refused rather than
  held in memory — use **Files in a folder** instead.
- **It remembers the last board you collected** (titles, descriptions, links) so
  you can resume. **Settings → Clear collected board data** removes it.
- **Metadata is per folder.** Each board's `pins.csv` sits next to its own
  files and lists only the files that were actually saved.

## Use responsibly

Images belong to the people who made them. This is for personal reference and
moodboards — clear the rights before using anything commercially. Pinterest's
terms restrict automated access; the extension paces its requests and works
only within your own session.

## Development

```bash
npm test                       # 503 checks, no network needed
node tools/e2e.mjs ...         # real-browser crawl + download against live Pinterest
node tools/e2e-manager.mjs     # real-browser check that the manager never shows the wrong board
```

`docs/` holds the competitive audit, all three code-review rounds and the handoff
notes.

---

Designed and built by [Made by Plume](https://madebyplume.com). MIT licensed.
