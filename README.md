# Plume Board Downloader

Save entire boards from Pinterest at original resolution — images, video, idea
pins, carousels and sections — into neatly named folders. Free, open source,
and with no pin limits.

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
- **Video** as direct MP4, and HLS-only videos stitched into a playable `.ts`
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

## Use responsibly

Images belong to the people who made them. This is for personal reference and
moodboards — clear the rights before using anything commercially. Pinterest's
terms restrict automated access; the extension paces its requests and works
only within your own session.

## Development

```bash
npm test                 # 265 checks, no network needed
node tools/e2e.mjs ...   # real-browser test against live Pinterest (see file)
```

`docs/` holds the competitive audit, both code-review rounds and the handoff
notes.

---

Designed and built by [Made by Plume](https://madebyplume.com). MIT licensed.
