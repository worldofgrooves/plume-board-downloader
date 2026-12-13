# Pin Toolbox — competitive audit

Research date: 23 August 2026. Sources are public: the vendor's site and pricing page,
the Chrome Web Store listing, third-party comparisons, and direct protocol testing
against live Pinterest. No Pin Toolbox code was obtained, decompiled or reused —
this audit covers **advertised behaviour**, and everything in this repository is an
independent implementation written from the protocol facts verified below.

---

## 1. The product

| | |
|---|---|
| Name | Pin Toolbox — Pinterest Board Downloader |
| Extension ID | `dcbgifpfidkhblnocnmkgjglblfmefna` |
| Version seen | 1.14.3 (updated 22 Apr 2026) |
| Users | ~40,000 |
| Rating | 3.7 / 5 across 284 ratings |
| Platform | Chrome desktop only (explicitly not mobile) |
| Affiliation | States it is not affiliated with Pinterest, Inc. |

### Pricing

| Tier | Price | What you get |
|---|---|---|
| Demo | Free | **First 15 pins of any board.** Full-size media, unlimited time |
| Pro | **$14.99 / month** | Unlimited downloads and printing, boards over 5,000 pins |
| Teams | $14.99 / user / month | Pro per seat, central Stripe billing, 17% off annually |

The free tier is a **hard 15-pin cap** — a demo, not a usable free product. Third-party
comparisons describe the cap as 15 pins total rather than per batch, and note Pro is the
most expensive option among dedicated Pinterest downloaders. There is no lifetime licence:
the cost recurs indefinitely.

### Advertised feature set

- Bulk-download whole boards, or hand-pick individual images and videos
- Full-size photos **and** videos
- Download **sections** of boards
- Over 5,000 pins in one run (Pro)
- Output as **.zip** or **.pdf**
- **Print** Pinterest boards
- Automatic file naming and numbering — e.g. `1. Orange Curtains.jpg` — pitched as
  import-ready for Photoshop, InDesign and Canva

### Gaps in their offering

- No CSV/JSON metadata export (titles, links, dimensions are lost)
- Boards, sections and hand-picked pins only — no whole-profile, search-result or
  single-pin targets described
- No Figma integration; the documented path is ZIP → manual import
- Chrome only, subscription only

---

## 2. How a Pinterest downloader actually works

I verified the mechanics directly against a live board rather than inferring them.

### Pinterest's internal resource API

Pinterest's own web app is driven by endpoints shaped like:

```
GET /resource/{Name}Resource/get/?source_url=<path>&data=<url-encoded JSON>
```

`data` carries `{"options": {...}, "context": {}}`. Responses arrive as
`resource_response.data`, with `resource_response.bookmark` as the pagination cursor.

Endpoints that matter:

| Resource | Purpose |
|---|---|
| `BoardResource` | Resolve `username/slug` → board id, pin count, section count |
| `BoardFeedResource` | Paginated pins in a board |
| `BoardSectionsResource` | List a board's sections |
| `BoardSectionPinsResource` | Paginated pins inside a section |
| `BoardsResource` | All boards on a profile |
| `UserActivityPinsResource` | Pins a user created |
| `BaseSearchResource` | Search results |
| `PinResource` | One pin in detail |

### Three findings that shape any correct implementation

**1. The endpoint rejects out-of-browser callers.** Maintainers of the open-source
`gallery-dl` report `BoardFeedResource` returning **403 "Invalid Resource Request"** while
sibling resources still answer. The identical request issued **from inside a Pinterest tab**
— same origin, the page's own cookies and headers — returns **200**. Confirmed live:
board resolve 200, feed 200, 24 pins, valid bookmark.

*Consequence:* crawling must run in a content script on the page. An extension that calls
from its own origin or a background worker is one Pinterest tweak away from breaking.

**2. End-of-feed is an absent bookmark, not a sentinel.** Documentation and prior art
describe `-end-`. Paginating a 51-pin board live returned 24 + 22 + 4 pins and then simply
**omitted the bookmark field**. Code that only tests for `-end-` loops forever or stops early.
This implementation treats missing, `-end-`, and the encoded `Y2JOb25lO…` cursor as terminal.

**3. `is_video` lies.** A pin was observed with `is_video: false` while carrying a fully
populated `videos.video_list`. Video detection must key off the list's presence.

**4. Idea-pin images 403 on the URL Pinterest advertises.** Two different image maps exist,
and they do not behave the same way:

| Pin type | Full-size key | Result |
|---|---|---|
| Regular pin | `orig` | Serves reliably (200) |
| Idea / story pin | `originals` | **403 — verified 11/11 on a live board** |

For idea pins the largest *numbered* size (`1200x`) served 11/11. Any downloader that
assumes "rewrite the size segment to `/originals/`" — the standard trick, and what this
implementation did in its first draft — silently produces a broken file for every idea-pin
page. The fix is to use the map Pinterest declares, keyed on which full-size key is present,
and keep the remaining sizes as an ordered fallback ladder. After the fix, **59/59 asset
URLs from the test board resolved 200**.

### Media resolution

`images.orig.url` gives the true original — one sampled pin was **6016 × 4016**. Thumbnails
live under a size segment (`/236x/`, `/474x/`, `/736x/`) which rewrites to `/originals/`.
The stored original is sometimes a different format than the thumbnail, so alternate
extensions are worth retrying on a 404.

Videos expose `videos.video_list` keyed by variant. `V_HLSV4` and friends are `.m3u8`
streams needing segment stitching; `V_720P` and `V_EXP*` are **direct MP4**. Selecting by
URL extension rather than key name matters: on the live board this caught `expMp4` variants
and resolved **12 of 12 videos to direct MP4, zero HLS**.

Idea/story pins nest media in `story_pin_data.pages[].blocks[]`, and carousels in
`carousel_data.carousel_slots[]` — both expand to several files per pin.

**The section trap:** `BoardFeedResource` is normally called with
`filter_section_pins: true`, so pins filed into sections are *excluded* from the board feed.
A downloader that ignores sections silently loses most of a well-organised board. Sections
must be enumerated and fetched separately.

---

## 3. This implementation vs. Pin Toolbox

| Capability | Pin Toolbox | PLM Pinterest Downloader |
|---|---|---|
| Price | $14.99/mo, recurring | Free, self-hosted |
| Free-tier cap | **15 pins** | None |
| Whole board | Yes | Yes |
| Board sections | Yes | Yes, fetched explicitly so none are lost |
| Pick individual pins | Yes | Yes — review grid with filters |
| Full-resolution images | Yes | Yes, `/originals/` with format fallback |
| Videos | Yes | Yes, direct MP4 preferred over HLS |
| Idea/story pins, carousels | Not stated | Yes, expanded per page/slide |
| 5,000+ pins | Pro only | Unlimited; ZIP64 and streaming keep it flat in memory |
| ZIP | Yes | Yes, streamed to disk |
| PDF export | Yes | Yes, images embedded losslessly |
| Print sheet | Yes | Yes, contact sheet |
| Smart naming/numbering | Yes | Yes, fully templated with 14 tokens |
| **Whole profile (every board)** | No | **Yes** |
| **Search results** | No | **Yes** |
| **Single pin** | Not stated | **Yes** |
| **CSV / JSON metadata** | No | **Yes** |
| **Fallback when the API changes** | Unknown | **Yes — DOM scroll-harvest engine** |
| **Resume / retry failed** | Not stated | **Yes** |

### Where this design is deliberately different

- **Two engines, automatic failover.** The fast resource API is primary; if Pinterest
  changes a contract, it falls back to scrolling the page and harvesting what renders.
  A single-path tool breaks outright.
- **Bytes never pass through the extension** in folder mode — `chrome.downloads` fetches
  each URL straight to disk, so a 5,000-pin board costs the same memory as a 5-pin one.
- **Metadata is a first-class output.** For moodboarding and research, the source link and
  description are often worth more than the JPEG.

---

## 4. Legal and ethical position

Downloading pins your account can already see, for personal reference and moodboarding, is
ordinary browser behaviour. Worth stating plainly:

- Pinterest's Terms prohibit automated scraping at scale. This tool paces its requests and
  is built for your own boards, not bulk harvesting.
- **Downloaded images remain the property of their creators.** Use for reference and
  moodboards; clear rights before anything client-facing or commercial.
- This project is not affiliated with Pinterest or Pin Toolbox.

## Sources

- Pin Toolbox — https://pintoolbox.com/ and /pricing
- Chrome Web Store listing — https://chromewebstore.google.com/detail/pin-toolbox-pinterest-boa/dcbgifpfidkhblnocnmkgjglblfmefna
- Third-party comparison — https://pinpasta.hehe.studio/learn/pin-toolbox-vs-pinpasta
- `gallery-dl` issue #6513 (403 on BoardFeedResource) — https://github.com/mikf/gallery-dl/issues/6513
- Direct protocol verification against a live board, 23 Aug 2026
