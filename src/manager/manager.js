import { MSG } from '../common/messages.js';
import { formatBytes } from '../common/util.js';
import { ZipWriter } from '../offscreen/zip.js';
import { buildPdf } from '../common/pdf.js';
import { AssetStore } from './asset-store.js';
import { entryName, zipManifest, outputModeFor, canBuildInMemory, ZIP_MEMORY_LIMIT_FILES } from './export-helpers.js';
import { stitchHls } from '../common/hls.js';
import { isAllowedMediaUrl } from '../common/media-url.js';
import { isPinterestUrl } from '../common/context.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

// Assets and the selection are bound to ONE job id. They used to be separate
// globals updated at different times, so a job started elsewhere left one
// board's heading over another board's pins.
const store = new AssetStore();
let exportNote = '';          // result of the last local export (ZIP/PDF); survives refresh()
let modeTouched = false;      // has the person chosen an output mode themselves?
let filter = 'all';
let query = '';
let sortBy = 'board';
let job = null;
let busy = false;
let abort = false;   // set by Cancel; ZIP/PDF loops poll it between items
let lastToggled = null;   // anchor for shift-click range selection

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const SORTERS = {
  board: null,                                                   // collection order
  title: (a, b) => (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base' }),
  largest: (a, b) => (b.width * b.height) - (a.width * a.height),
  newest: (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0),
};

/** Tiles currently shown, after type filter, text query and sort. */
function visible() {
  const q = query.trim().toLowerCase();
  let out = store.assets.filter((a) => filter === 'all' || a.kind === filter
    || (filter === 'image' && a.kind === 'story'));
  if (q) {
    out = out.filter((a) => `${a.title} ${a.description} ${a.altText}`.toLowerCase().includes(q));
  }
  const cmp = SORTERS[sortBy];
  // Sort a copy: `assets` order is the numbering the download uses.
  return cmp ? [...out].sort(cmp) : out;
}

function renderStats() {
  const t = job?.totals || {};
  $('sCollected').textContent = t.collected || 0;
  $('sAssets').textContent = store.assets.length || t.assets || 0;
  $('sDone').textContent = t.completed || 0;
  $('sBytes').textContent = formatBytes(t.bytes || 0);
}

function renderStatus() {
  if (!job) return;
  $('statusText').textContent = job.statusText || job.status;
  $('headTarget').textContent = job.label || 'Pinterest';
  const running = ['crawling', 'downloading'].includes(job.status);
  $('cancelBtn').hidden = !running && !busy;
  $('resumeBtn').hidden = job.status !== 'interrupted';

  const bar = $('bar');
  bar.classList.toggle('indeterminate', job.status === 'crawling');
  const total = store.assets.length || job.totals?.assets || 0;
  const pct = total ? Math.round(((job.totals?.completed || 0) / total) * 100) : 0;
  bar.querySelector('i').style.width = job.status === 'crawling' ? '35%' : `${pct}%`;

  const notes = [];
  if (job.totals?.skipped) notes.push(`${job.totals.skipped} pins were already downloaded and skipped.`);
  if (job.status === 'interrupted') notes.push('This run stopped early — Resume picks up the remaining files.');
  if (job.engineUsed === 'dom') notes.push('Collected by scrolling the page (API unavailable).');
  if (job.status === 'crawling') notes.push('Keep the Pinterest tab open while pins are collected.');
  for (const n of job.notes || []) notes.push(n);
  if (exportNote) notes.push(exportNote);
  $('statusDetail').textContent = notes.join(' ');

  // Anything the crawl could not read, or a manifest that failed, is a WARNING
  // — never folded quietly into the normal status line.
  const warnings = [];
  for (const p of job.partial || []) warnings.push(`Incomplete: ${p.feed} could not be fully read. ${p.error || ''}`.trim());
  if (job.metadataError) warnings.push(job.metadataError);
  $('warnBox').hidden = warnings.length === 0;
  $('warnBox').textContent = warnings.join('  ');

  if (job.status === 'error' && job.error) showError(job.error);
  renderFailures();
}

function showError(text) {
  $('errorBox').hidden = !text;
  $('errorBox').textContent = text || '';
}

function renderFailures() {
  const errs = job?.errors || [];
  $('failures').hidden = errs.length === 0;
  // renderStatus runs on every completed file; rebuilding the list each time
  // scrolled it back to the top under anyone trying to read it.
  if (errs.length === lastErrorCount) return;
  lastErrorCount = errs.length;
  if (!errs.length) return;
  const shown = Math.min(errs.length, 60);
  $('failTitle').textContent = errs.length > shown
    ? `${errs.length} failed downloads (showing first ${shown})`
    : `${errs.length} failed download${errs.length === 1 ? '' : 's'}`;
  $('failList').innerHTML = '';
  for (const e of errs.slice(0, 60)) {
    const li = document.createElement('li');
    li.textContent = `${e.path || e.url || 'unknown'} — ${e.reason}`;
    $('failList').appendChild(li);
  }
}

// --- windowed grid ---------------------------------------------------------
//
// A board can hold thousands of assets. Rendering every tile produced ~30,000
// DOM nodes and a ~730ms main-thread freeze on every filter, sort or Select
// all. Only the rows near the viewport are built; two spacer rows hold the
// scroll height so the scrollbar stays honest.

const OVERSCAN_ROWS = 3;
const ESTIMATED_ROW_H = 282;

let shownList = [];       // the filtered/sorted list the window indexes into
let cols = 1;
let rowH = ESTIMATED_ROW_H;
let windowFrom = -1;
let windowTo = -1;
let gridTopCache = 0;     // grid offset; only changes on layout, never on scroll
let renderedTiles = new Map();   // path -> element, recycled between windows
let focusedPath = null;   // roving tabindex anchor
let lastErrorCount = -1;

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function measureGrid() {
  const grid = $('grid');
  gridTopCache = grid.getBoundingClientRect().top + window.scrollY;
  const gs = getComputedStyle(grid);
  const nextCols = Math.max(1, gs.gridTemplateColumns.split(' ').filter(Boolean).length);
  const tiles = grid.querySelectorAll('.tile');
  let nextRowH = rowH;
  if (tiles.length > nextCols) {
    // Pitch between two rows is exact — it already includes the gap, and it
    // cannot drift from whatever the grid actually laid out.
    nextRowH = tiles[nextCols].getBoundingClientRect().top - tiles[0].getBoundingClientRect().top;
  } else if (tiles[0]) {
    nextRowH = tiles[0].getBoundingClientRect().height + (parseFloat(gs.rowGap) || 12);
  }
  const changed = nextCols !== cols || Math.abs(nextRowH - rowH) > 1;
  cols = nextCols;
  if (nextRowH > 0) rowH = nextRowH;
  return changed;
}

function buildTile(a) {
  const tile = document.createElement('div');
  const on = store.selected.has(a.path);
  tile.className = `tile${on ? ' sel' : ''}`;
  tile.dataset.path = a.path;
  tile.setAttribute('role', 'checkbox');
  tile.setAttribute('aria-checked', String(on));
  // Everything inside is decorative; one clean label beats three fragments.
  tile.setAttribute('aria-label', a.title || a.path.split('/').pop());
  tile.tabIndex = a.path === focusedPath ? 0 : -1;

  const img = document.createElement('img');
  img.loading = 'lazy';
  img.decoding = 'async';
  // A resized variant: the full original is up to 70x larger and this is a
  // 158px box. The download still fetches a.url.
  img.src = a.thumbUrl || a.url;
  img.alt = '';
  img.referrerPolicy = 'no-referrer';
  // If a derived thumbnail 404s, fall back to the real asset rather than a gap.
  img.addEventListener('error', () => {
    if (img.src !== a.url) img.src = a.url;
  }, { once: true });

  const tick = document.createElement('div');
  tick.className = 'tick';
  tick.setAttribute('aria-hidden', 'true');
  tick.textContent = on ? '\u2713' : '';

  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.setAttribute('aria-hidden', 'true');
  const name = document.createElement('div');
  name.className = 'name';
  name.textContent = a.title || a.path.split('/').pop();
  const dim = document.createElement('div');
  dim.className = 'dim';
  dim.textContent = a.width && a.height ? `${a.width}\u00d7${a.height}` : a.kind;
  meta.append(name, dim);

  tile.append(img, tick, meta);
  if (a.kind !== 'image') {
    const badge = document.createElement('div');
    badge.className = 'badge';
    badge.setAttribute('aria-hidden', 'true');
    badge.textContent = a.kind === 'video' ? (a.isHls ? 'HLS' : 'MP4') : 'STORY';
    tile.appendChild(badge);
  }
  return tile;
}

function spacer(height) {
  const d = document.createElement('div');
  d.className = 'row-spacer';
  d.style.height = `${height}px`;
  d.setAttribute('aria-hidden', 'true');
  return d;
}

/** Render only the rows near the viewport. */
function renderWindow(force = false) {
  const grid = $('grid');
  const total = shownList.length;
  const rows = Math.ceil(total / cols);
  // Reading getBoundingClientRect here forced a full layout of a 300,000px
  // document on every scroll event. The offset only moves on layout changes.
  const scrolled = window.scrollY - gridTopCache;

  const firstRow = clamp(Math.floor(scrolled / rowH) - OVERSCAN_ROWS, 0, Math.max(rows - 1, 0));
  const lastRow = clamp(Math.ceil((scrolled + window.innerHeight) / rowH) + OVERSCAN_ROWS, 0, rows);
  const from = firstRow * cols;
  const to = Math.min(lastRow * cols, total);

  if (!force && from === windowFrom && to === windowTo) return;
  windowFrom = from;
  windowTo = to;

  // Recycle tiles that stay on screen: scrolling a window of 25 usually
  // changes only a row or two, so rebuilding all of them is wasted work.
  const next = new Map();
  const children = [spacer(firstRow * rowH)];
  for (let i = from; i < to; i++) {
    const a = shownList[i];
    const existing = renderedTiles.get(a.path);
    const tile = existing || buildTile(a);
    next.set(a.path, tile);
    children.push(tile);
  }
  children.push(spacer(Math.max(rows - lastRow, 0) * rowH));
  renderedTiles = next;

  grid.replaceChildren(...children);

  // Keep a focusable tile in the window so Tab lands somewhere sensible.
  if (!grid.querySelector('.tile[tabindex="0"]')) {
    const first = grid.querySelector('.tile');
    if (first) first.tabIndex = 0;
  }
}

function renderCount() {
  const shown = shownList.length;
  $('selCount').textContent = shown === store.assets.length
    ? `${store.selected.size} selected`
    : `${store.selected.size} selected \u00b7 ${shown} shown`;
}

function renderGrid() {
  shownList = visible();
  const crawling = ['crawling', 'downloading'].includes(job?.status);
  $('empty').hidden = store.assets.length > 0 || crawling;
  $('toolbar').hidden = store.assets.length === 0;

  windowFrom = windowTo = -1;
  renderedTiles = new Map();
  renderWindow(true);
  // Measuring needs real tiles, so it happens after the first paint; only pay
  // for a second pass when the geometry actually changed.
  if (measureGrid()) renderWindow(true);
  renderCount();
  renderStats();
}

/** Flip selection on the tiles already in the DOM — no rebuild. */
function applySelection() {
  for (const tile of $('grid').children) {
    if (!tile.classList?.contains('tile')) continue;
    const on = store.selected.has(tile.dataset.path);
    tile.classList.toggle('sel', on);
    tile.setAttribute('aria-checked', String(on));
    const tick = tile.querySelector('.tick');
    if (tick) tick.textContent = on ? '\u2713' : '';
  }
  renderCount();
}

/**
 * Select every shown tile between two paths.
 * Returns false when the anchor is no longer visible so the caller can fall
 * back to a plain toggle instead of the click doing nothing at all.
 */
function selectRange(fromPath, toPath) {
  const list = shownList.map((a) => a.path);
  const a = list.indexOf(fromPath);
  const b = list.indexOf(toPath);
  if (a < 0 || b < 0) return false;
  const on = store.selected.has(fromPath);
  for (const p of list.slice(Math.min(a, b), Math.max(a, b) + 1)) {
    if (on) store.selected.add(p); else store.selected.delete(p);
  }
  lastToggled = toPath;
  applySelection();
  return true;
}

function toggle(path) {
  if (store.selected.has(path)) store.selected.delete(path); else store.selected.add(path);
  const tile = $('grid').querySelector(`.tile[data-path="${CSS.escape(path)}"]`);
  if (tile) {
    const on = store.selected.has(path);
    tile.classList.toggle('sel', on);
    tile.setAttribute('aria-checked', String(on));
    tile.querySelector('.tick').textContent = on ? '\u2713' : '';
  }
  renderCount();
}

/** Move the roving focus by `delta` places through the shown list. */
function moveFocus(delta, extend = false) {
  if (!shownList.length) return;
  const paths = shownList.map((a) => a.path);
  const current = paths.indexOf(focusedPath);
  const next = clamp(current < 0 ? 0 : current + delta, 0, paths.length - 1);
  const path = paths[next];
  focusedPath = path;

  // Scroll the target row into view, then make sure it is actually rendered.
  const row = Math.floor(next / cols);
  const gridTop = $('grid').getBoundingClientRect().top + window.scrollY;
  const y = gridTop + row * rowH;
  if (y < window.scrollY || y + rowH > window.scrollY + window.innerHeight) {
    window.scrollTo({ top: Math.max(0, y - window.innerHeight / 2), behavior: 'instant' });
  }
  renderWindow();

  if (extend && lastToggled) selectRange(lastToggled, path);
  const tile = $('grid').querySelector(`.tile[data-path="${CSS.escape(path)}"]`);
  if (tile) {
    for (const t of $('grid').querySelectorAll('.tile[tabindex="0"]')) t.tabIndex = -1;
    tile.tabIndex = 0;
    tile.focus({ preventScroll: true });
  }
}

// Keep the sticky toolbar's offset equal to the real header height.
const head = document.querySelector('.mg-head');
if (head && 'ResizeObserver' in window) {
  const sync = () => document.documentElement.style.setProperty('--head-h', `${Math.ceil(head.getBoundingClientRect().height)}px`);
  new ResizeObserver(sync).observe(head);
  sync();
}

let scrollPending = false;
window.addEventListener('scroll', () => {
  if (scrollPending || !shownList.length) return;
  scrollPending = true;
  requestAnimationFrame(() => { scrollPending = false; renderWindow(); });
}, { passive: true });

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { measureGrid(); renderWindow(true); }, 120);
});

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: MSG.GET_STATE });
  if (!res?.ok) return;
  job = res.job;

  // While a job is still crawling its asset list is partial and has no paths
  // yet, so there is nothing safe to show or select. Only a finished list is
  // loaded, and it is loaded AS that job's list.
  if (job && job.status !== 'crawling') store.load(job.id, res.assets || []);
  else store.clear();

  const live = new Set(store.assets.map((a) => a.path));
  if (focusedPath && !live.has(focusedPath)) focusedPath = null;
  if (lastToggled && !live.has(lastToggled)) lastToggled = null;

  // Open the output selector on what this job was started with.
  if (!modeTouched && job?.settings) $('mode').value = outputModeFor(job.settings);

  renderStatus();
  renderGrid();
}

async function startCollect(url, tabId) {
  showError('');
  store.clear();
  renderGrid();
  const res = await chrome.runtime.sendMessage({
    type: MSG.START_JOB, url, tabId: tabId ? Number(tabId) : undefined, collectOnly: true,
  });
  if (!res?.ok) showError(res?.error || 'Could not start.');
  await refresh();
}

async function useCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const pin = isPinterestUrl(tab?.url)
    ? tab
    : (await chrome.tabs.query({ url: ['*://*.pinterest.com/*'] }))[0];
  if (!pin) { showError('No Pinterest tab is open. Open a board first.'); return; }
  await startCollect(pin.url, pin.id);
}

// ---------------------------------------------------------------------------
// Output modes
// ---------------------------------------------------------------------------

function chosen() {
  return store.chosen();
}

/**
 * Fetch one asset's bytes, walking its ladder (true original first, then
 * smaller sizes). Records which URL served, so the archive entry gets the right
 * extension — an originals PNG must not be stored as .jpg.
 *
 * HLS videos are playlists, not files: they are stitched into a transport
 * stream like the folder path does. Fetching the playlist URL as bytes put the
 * .m3u8 text into the archive under a .ts name.
 */
async function fetchAsset(a) {
  if (a.isHls) {
    const r = await stitchHls(a.url, { shouldAbort: () => abort });
    a.servedExt = r.container === 'mp4' ? 'mp4' : 'ts';
    a.servedUrl = a.url;
    return r.bytes;
  }
  const urls = [a.url, ...(a.altUrls || [])];
  let lastErr;
  for (const url of urls) {
    // The same allowlist the worker applies: only Pinterest's CDN, over https.
    if (!isAllowedMediaUrl(url)) { lastErr = new Error('URL is not allowed'); continue; }
    try {
      const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!res.ok) { lastErr = new Error(`HTTP ${res.status}`); continue; }
      a.servedUrl = url;
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) { lastErr = err; }
  }
  throw lastErr || new Error('unreachable');
}

function setBusy(on, text) {
  busy = on;
  if (on) { abort = false; exportNote = ''; }
  $('goBtn').disabled = on;
  $('goBtn').textContent = on ? (text || 'Working…') : 'Download selected';
  $('cancelBtn').hidden = !on;
}

function progress(done, total, label) {
  $('statusText').textContent = `${label} ${done} of ${total}`;
  $('bar').classList.remove('indeterminate');
  $('bar').querySelector('i').style.width = `${Math.round((done / total) * 100)}%`;
}

/** ZIP: stream straight to disk when the browser allows it, so size is unbounded. */
async function exportZip(list) {
  const name = `${(list[0]?.boardName || 'pinterest').replace(/[^\w\- ]+/g, '')} pins.zip`;
  let writable = null;
  const parts = [];

  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: 'ZIP archive', accept: { 'application/zip': ['.zip'] } }],
      });
      writable = await handle.createWritable();
    } catch (err) {
      if (err.name === 'AbortError') return;   // user cancelled the picker
    }
  }

  // Without a file to stream into, the whole archive is held in memory — which
  // is exactly how a big board exhausts the tab, with no explanation. Refuse and
  // say what to do instead of letting it happen.
  if (!writable && !canBuildInMemory(list.length)) {
    showError(`Your browser would not let the archive stream to a file, and ${list.length} files are too many `
      + `to build in memory (the limit is ${ZIP_MEMORY_LIMIT_FILES}). Use "Files in a folder" instead, `
      + 'or select fewer pins.');
    return;
  }

  const sink = writable
    ? async (chunk) => writable.write(chunk)
    : async (chunk) => { parts.push(chunk); };

  const zip = new ZipWriter(sink);
  const saved = [];                       // only what actually went into the archive
  let attempted = 0, failed = 0;
  for (const a of list) {
    if (abort) break;
    try {
      const bytes = await fetchAsset(a);
      await zip.add(entryName(a, job?.settings?.rootFolder), bytes);
      saved.push(a);
    } catch { failed++; }
    progress(++attempted, list.length, 'Archiving');
  }

  // The manifest follows the settings, describes only the files that made it in,
  // and uses the names they have inside the archive.
  const enc = new TextEncoder();
  for (const f of zipManifest(job?.settings || {}, saved)) await zip.add(f.name, enc.encode(f.text));
  // Always finish: a half-written archive with no central directory is corrupt.
  await zip.finish();

  if (writable) {
    await writable.close();
  } else {
    const blob = new Blob(parts, { type: 'application/zip' });
    const url = URL.createObjectURL(blob);
    await chrome.downloads.download({ url, filename: name, saveAs: true });
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  exportNote = abort
    ? `Archive stopped early — ${saved.length} files saved.`
    : `Archive saved — ${saved.length} files${failed ? `, ${failed} could not be fetched` : ''}.`;
}

/** Re-encode any source format to JPEG on a canvas, then embed in the PDF. */
async function toJpeg(bytes, maxEdge = 2000, quality = 0.86) {
  const bitmap = await createImageBitmap(new Blob([bytes]));
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';          // flatten alpha; PDF DeviceRGB has no alpha
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
  return { jpeg: new Uint8Array(await blob.arrayBuffer()), width: w, height: h };
}

// A PDF is assembled wholly in memory, so page count has a hard ceiling that
// individual files and ZIP do not. Beyond this the tab is likely to be killed.
const PDF_MAX_PAGES = 400;

async function exportPdf(list) {
  const images = list.filter((a) => a.kind !== 'video');
  if (!images.length) { showError('PDF export needs at least one image.'); return; }

  let batch = images;
  if (images.length > PDF_MAX_PAGES) {
    const proceed = confirm(
      `${images.length} images is more than a single PDF can hold reliably — the whole `
      + `document has to fit in memory.\n\nBuild a PDF of the first ${PDF_MAX_PAGES}? `
      + `Choose Cancel to stop and use ZIP instead, which has no such limit.`,
    );
    if (!proceed) return;
    batch = images.slice(0, PDF_MAX_PAGES);
  }
  // Shrink the long edge as the page count climbs, to keep peak memory sane.
  const maxEdge = batch.length > 200 ? 1400 : batch.length > 80 ? 1800 : 2200;

  const pages = [];
  let done = 0;
  for (const a of batch) {
    if (abort) break;
    try { pages.push({ ...(await toJpeg(await fetchAsset(a), maxEdge)), label: a.title }); }
    catch { /* skip unreadable images rather than aborting the document */ }
    progress(++done, batch.length, 'Rendering');
  }
  if (!pages.length) { showError('None of the selected images could be read.'); return; }

  if (abort && !pages.length) { exportNote = 'PDF cancelled.'; return; }
  const bytes = buildPdf(pages, { pageSize: 'a4', title: list[0]?.boardName || 'Pinterest board' });
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  await chrome.downloads.download({
    url, saveAs: true,
    filename: `${(list[0]?.boardName || 'pinterest').replace(/[^\w\- ]+/g, '')} board.pdf`,
  });
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  exportNote = `PDF saved — ${pages.length} pages.`;
}

/** Print sheet: a clean contact sheet in a new window, then the print dialog. */
function exportPrint(list) {
  const win = window.open('', '_blank');
  if (!win) { showError('Allow pop-ups to use the print sheet.'); return; }
  const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const title = esc(list[0]?.boardName || 'Pinterest board');
  const cells = list.filter((a) => a.kind !== 'video').map((a, i) => `
    <figure><img src="${esc(a.thumbUrl || a.url)}" alt="" referrerpolicy="no-referrer">
    <figcaption>${i + 1}. ${esc(a.title || '')}</figcaption></figure>`).join('');
  win.document.write(`<!doctype html><meta charset="utf-8"><title>${title}</title>
    <style>
      @page { margin: 14mm; }
      body { font: 12px ui-sans-serif, system-ui, sans-serif; color: #16130f; margin: 0; }
      h1 { font-size: 17px; margin: 0 0 12px; }
      .sheet { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
      figure { margin: 0; break-inside: avoid; }
      img { width: 100%; aspect-ratio: 3/4; object-fit: cover; border-radius: 4px; }
      figcaption { font-size: 9px; color: #555; margin-top: 3px;
        overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
    </style>
    <h1>${title} — ${list.length} pins</h1><div class="sheet">${cells}</div>`);
  win.document.close();
  // Give the images a moment to lay out before the dialog opens.
  win.addEventListener('load', () => setTimeout(() => win.print(), 700));
}

async function run() {
  // Everything on screen must belong to the job the worker currently holds.
  // Otherwise "Download" would act on a previous board's pins under this board's
  // heading — the original defect.
  if (!store.canExport(job?.id)) {
    showError('The pins on screen belong to a different download. Reloading the current one…');
    await refresh();
    return;
  }
  const list = chosen();
  if (!list.length) { showError('Select at least one pin.'); return; }
  showError('');
  setBusy(true);
  try {
    const mode = $('mode').value;
    if (mode === 'files') {
      const res = await chrome.runtime.sendMessage({
        // chosen() is `assets` filtered by `selected`; the raw set can hold
        // paths that no longer exist in this job.
        type: 'plm:download-selected', jobId: store.jobId, paths: list.map((a) => a.path),
      });
      if (!res?.ok) showError(res?.error || 'Download failed.');
    } else if (mode === 'zip') {
      await exportZip(list);
    } else if (mode === 'pdf') {
      await exportPdf(list);
    } else if (mode === 'print') {
      exportPrint(list);
    }
  } catch (err) {
    showError(String(err?.message || err));
  } finally {
    setBusy(false);
    await refresh();
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

$('grid').addEventListener('click', (e) => {
  const tile = e.target.closest('.tile');
  if (!tile) return;
  // If the anchor scrolled out of the filtered list, fall through to a plain
  // toggle rather than letting the click do nothing.
  if (e.shiftKey && lastToggled && selectRange(lastToggled, tile.dataset.path)) return;
  toggle(tile.dataset.path);
  lastToggled = tile.dataset.path;
  focusedPath = tile.dataset.path;
});
$('grid').addEventListener('keydown', (e) => {
  const tile = e.target.closest?.('.tile');
  if (e.key === ' ' || e.key === 'Enter') {
    if (!tile) return;
    e.preventDefault();
    toggle(tile.dataset.path);
    lastToggled = tile.dataset.path;
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    shownList.forEach((a) => store.selected.add(a.path));
    applySelection();
    return;
  }
  const moves = {
    ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols,
    PageDown: cols * 4, PageUp: -cols * 4,
  };
  if (e.key in moves) { e.preventDefault(); moveFocus(moves[e.key], e.shiftKey); return; }
  if (e.key === 'Home') { e.preventDefault(); focusedPath = shownList[0]?.path; moveFocus(0); return; }
  if (e.key === 'End') { e.preventDefault(); focusedPath = shownList.at(-1)?.path; moveFocus(0); }
});
$('grid').addEventListener('focusin', (e) => {
  const tile = e.target.closest?.('.tile');
  if (tile) focusedPath = tile.dataset.path;
});
document.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.seg button').forEach((x) => x.classList.remove('on'));
  b.classList.add('on');
  filter = b.dataset.filter;
  lastToggled = null;      // the anchor may no longer be shown
  for (const x of document.querySelectorAll('.seg button')) {
    x.setAttribute('aria-checked', String(x === b));
  }
  renderGrid();
}));
let searchTimer = null;
$('search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  const v = e.target.value;
  searchTimer = setTimeout(() => { query = v; lastToggled = null; renderGrid(); }, 150);
});
$('sort').addEventListener('change', (e) => { sortBy = e.target.value; lastToggled = null; renderGrid(); });
// These change selection only, never the set of tiles — so update in place.
$('selAll').addEventListener('click', () => { shownList.forEach((a) => store.selected.add(a.path)); applySelection(); });
$('selNone').addEventListener('click', () => { shownList.forEach((a) => store.selected.delete(a.path)); applySelection(); });
$('selInvert').addEventListener('click', () => {
  shownList.forEach((a) => (store.selected.has(a.path) ? store.selected.delete(a.path) : store.selected.add(a.path)));
  applySelection();
});
$('goBtn').addEventListener('click', run);
$('newBtn').addEventListener('click', useCurrentTab);
$('emptyNew').addEventListener('click', useCurrentTab);
$('settingsBtn').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('cancelBtn').addEventListener('click', () => {
  abort = true;                                   // stops an in-page ZIP/PDF loop
  $('statusText').textContent = 'Stopping…';
  chrome.runtime.sendMessage({ type: MSG.CANCEL_JOB }).catch(() => {});
});
$('resumeBtn').addEventListener('click', async () => {
  setBusy(true, 'Resuming…');
  const r = await chrome.runtime.sendMessage({ type: MSG.RESUME_JOB });
  if (!r?.ok) showError(r?.error || 'Could not resume.');
  setBusy(false);
  await refresh();
});
$('retryBtn').addEventListener('click', async () => {
  setBusy(true, 'Retrying…');
  await chrome.runtime.sendMessage({ type: MSG.RETRY_FAILED });
  setBusy(false);
  await refresh();
});

$('mode').addEventListener('change', () => { modeTouched = true; });

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === MSG.JOB_UPDATE) {
    const verdict = store.onJobUpdate(msg.job);
    job = msg.job;
    if (verdict === 'reload') {
      // A different job is now current: drop the old board at once, then load
      // the new one's assets as soon as they are final.
      store.clear();
      renderGrid();
      renderStatus();
      if (job && job.status !== 'crawling') refresh();
      return;
    }
    renderStatus();
    renderStats();
  }
  if (msg?.type === 'plm:assets-ready') refresh();
});

(async function init() {
  const url = params.get('url');
  if (url && params.get('auto')) {
    // Straight into a new collect: loading the previously saved job first would
    // flash the last board (possibly a secret one) before the new one appears.
    await startCollect(url, params.get('tabId'));
  } else {
    await refresh();
  }
})();
