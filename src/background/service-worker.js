/**
 * Plume Board Downloader — service worker.
 *
 * Owns job state, drives the crawl (executed in a Pinterest tab by the content
 * script) and runs the download queue. Job state is mirrored to storage so a
 * worker restart mid-job doesn't lose the run.
 *
 * Ownership rule: every long-running flow captures the job it belongs to and
 * checks `stale(j)` after each await. `job` and `queue` are module globals, so
 * without that a finishing run would stamp its result onto whichever job
 * replaced it.
 */

import { MSG, PORT } from '../common/messages.js';
import { parseTarget, isDownloadable, isPinterestUrl } from '../common/context.js';
import { normalizePin, normalizeHarvested, dedupeAssets, limitPins } from '../common/pin-model.js';
import { assignPaths } from '../common/filename.js';
import { getSettings } from '../common/settings.js';
import { loadLedger, partitionByLedger, recordCompleted } from '../common/ledger.js';
import { Bitset } from '../common/bitset.js';
import { manifestRow } from '../common/export.js';
import { DownloadQueue } from './download-queue.js';

const JOB_KEY = 'job';              // lightweight summary, written often
const ASSETS_KEY = 'jobAssets';     // the heavy arrays, written only at milestones
const PROGRESS_KEY = 'jobProgress'; // per-job done/failed bitmaps: tiny, written often

let job = null;                // the current job
let queue = null;              // the newest download queue
const liveQueues = new Set();  // every queue still draining (a cancelled one must still hear its events)
let crawlPort = null;
let persistTimer = null;
let ledgerBuffer = [];         // assets saved since the last ledger flush
let ledgerTimer = null;

const isRunning = () => !!job && (job.status === 'crawling' || job.status === 'downloading');
const stale = (j) => job !== j;

// ---------------------------------------------------------------------------
// Download history (the cross-run ledger)
// ---------------------------------------------------------------------------
// The ledger answers "have I ever saved this image?" for skip-existing. It is
// NOT used to resume a job: a job's own completion record does that, because
// the ledger knows about files saved to other folders in other runs.

function noteCompleted(asset) {
  ledgerBuffer.push(asset);
  // Not crash-critical (resume uses the job's own record), so batch generously:
  // every flush rewrites the whole ledger.
  if (ledgerBuffer.length >= 100) return flushLedger();
  if (!ledgerTimer) ledgerTimer = setTimeout(flushLedger, 10000);
  return undefined;
}

async function flushLedger() {
  if (ledgerTimer) { clearTimeout(ledgerTimer); ledgerTimer = null; }
  if (!ledgerBuffer.length) return;
  const batch = ledgerBuffer;
  ledgerBuffer = [];
  // recordCompleted is serialised inside ledger.js. If it fails, keep the batch
  // so the next flush retries it instead of silently forgetting those files.
  try { await recordCompleted(batch); } catch { ledgerBuffer = [...batch, ...ledgerBuffer]; }
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

function newJob(target, settings, tabId) {
  return {
    id: `job-${Date.now()}`,
    createdAt: Date.now(),
    finishedAt: null,
    tabId,
    target,
    label: target.label,
    status: 'crawling',           // crawling | downloading | ready | done | error | cancelled | interrupted
    statusText: 'Starting…',
    error: null,
    partial: [],                  // feeds the crawl could not read (never a clean success if non-empty)
    notes: [],                    // non-error facts about the crawl (e.g. a default result cap)
    metadataError: null,          // pins.csv / pins.json problems, kept apart from media failures
    settings,
    engineUsed: null,
    totals: { expected: 0, collected: 0, assets: 0, completed: 0, failed: 0, bytes: 0 },
    errors: [],                   // display only, capped; retry uses `failed`, never this
    assets: [],                   // everything collected
    runAssets: [],                // the dispatch manifest: every asset in the last run, each with a stable `rid`
    done: new Bitset(0),          // rids saved in THIS job
    failed: new Bitset(0),        // rids that failed in THIS job (uncapped)
  };
}

const HEAVY = ['assets', 'runAssets', 'done', 'failed'];

/** Strip the heavy fields for UI broadcasts. */
function jobSummary(j) {
  if (!j) return null;
  const out = { ...j };
  for (const k of HEAVY) delete out[k];
  out.assetCount = j.assets.length;
  out.doneCount = j.done?.count() || 0;
  return out;
}

/** The same strip, for storage. */
function jobRecord(j) {
  const out = { ...j };
  for (const k of HEAVY) delete out[k];
  return out;
}

function progressRecord(j) {
  return { jobId: j.id, size: j.runAssets.length, done: j.done.toBase64(), failed: j.failed.toBase64() };
}

/** totals.completed / failed always derive from the per-asset record. */
function syncTotals(j) {
  j.totals.completed = j.done.count();
  j.totals.failed = j.failed.count();
}

function markDone(j, asset) {
  if (asset.rid == null) return;
  j.done.set(asset.rid);
  j.failed.clear(asset.rid);
  noteCompleted(asset);
}

function markFailed(j, asset) {
  if (asset.rid == null) return;
  j.failed.set(asset.rid);
}

/** " — incomplete: …" / " — Metadata export failed: …" for the end of a status line. */
function noticeSuffix(j) {
  const parts = [];
  if (j.partial?.length) parts.push(`incomplete: ${j.partial.map((p) => `${p.feed} could not be read`).join('; ')}`);
  if (j.metadataError) parts.push(j.metadataError);
  return parts.length ? ` — ${parts.join(' — ')}` : '';
}

function broadcast(j = job) {
  if (j && j !== job) return;     // a replaced job must not repaint the UI
  chrome.runtime.sendMessage({ type: MSG.JOB_UPDATE, job: jobSummary(job) }).catch(() => {});
  updateBadge();
}

function updateBadge() {
  if (!job || ['done', 'error', 'cancelled', 'interrupted', 'ready'].includes(job.status)) {
    chrome.action.setBadgeText({ text: '' }).catch(() => {});
    return;
  }
  const { completed, assets } = job.totals;
  const text = job.status === 'crawling' ? '…' : String(Math.max(assets - completed, 0));
  chrome.action.setBadgeBackgroundColor({ color: '#b8003c' }).catch(() => {});
  chrome.action.setBadgeText({ text: text.length > 4 ? '999+' : text }).catch(() => {});
}

/**
 * Throttled write of the summary and the done/failed bitmaps. Both are small
 * (the bitmap is ~840 characters for 5,000 files), so this can run tightly: a
 * worker killed mid-run then loses at most a fraction of a second of progress.
 * The heavy asset arrays are written only at milestones.
 */
function persistSoon() {
  if (persistTimer) return;
  persistTimer = setTimeout(async () => {
    persistTimer = null;
    if (!job) return;
    await chrome.storage.local.set({ [JOB_KEY]: jobRecord(job), [PROGRESS_KEY]: progressRecord(job) }).catch(() => {});
  }, 150);
}

/** Full write, including the asset arrays. Called only at milestones. */
async function persistAll(j = job) {
  if (!j || stale(j)) return;
  await chrome.storage.local.set({
    [JOB_KEY]: jobRecord(j),
    [ASSETS_KEY]: { assets: j.assets || [], runAssets: j.runAssets || [] },
    [PROGRESS_KEY]: progressRecord(j),
  });
}

async function restoreJob() {
  if (job) return job;
  const stored = await chrome.storage.local.get([JOB_KEY, ASSETS_KEY, PROGRESS_KEY]);
  if (!stored[JOB_KEY]) return job;

  const j = stored[JOB_KEY];
  j.assets = stored[ASSETS_KEY]?.assets || [];
  j.runAssets = stored[ASSETS_KEY]?.runAssets || [];
  j.runAssets.forEach((a, i) => { if (a.rid == null) a.rid = i; });   // jobs saved before rids existed
  const prog = stored[PROGRESS_KEY];
  const mine = prog && prog.jobId === j.id;
  j.done = mine ? Bitset.fromBase64(prog.done, j.runAssets.length) : new Bitset(j.runAssets.length);
  j.failed = mine ? Bitset.fromBase64(prog.failed, j.runAssets.length) : new Bitset(j.runAssets.length);
  j.partial = j.partial || [];
  j.notes = j.notes || [];
  syncTotals(j);

  // A job can't still be running if the worker restarted — mark it honestly.
  if (j.status === 'downloading') {
    // The manifest and the job's own record survive, so this one can be picked up.
    j.status = 'interrupted';
    j.statusText = 'Interrupted — resume to finish the remaining files.';
  } else if (j.status === 'crawling') {
    j.status = 'error';
    j.error = 'Interrupted while collecting pins. Re-run to start again.';
  }
  job = j;
  return job;
}

// ---------------------------------------------------------------------------
// Offscreen document
// ---------------------------------------------------------------------------

async function ensureOffscreen() {
  const existing = await chrome.offscreen.hasDocument?.();
  if (existing) return;
  try {
    await chrome.offscreen.createDocument({
      url: 'src/offscreen/offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Assemble ZIP archives and CSV/JSON exports, and keep the download job alive.',
    });
  } catch (err) {
    if (!String(err).includes('Only a single offscreen')) throw err;
  }
}

async function closeOffscreen() {
  try { if (await chrome.offscreen.hasDocument?.()) await chrome.offscreen.closeDocument(); } catch {}
}

// ---------------------------------------------------------------------------
// Crawl
// ---------------------------------------------------------------------------

/** Find a usable Pinterest tab, or open one, since crawling must be same-origin. */
async function getPinterestTab(target, preferredTabId) {
  if (preferredTabId) {
    try {
      const tab = await chrome.tabs.get(preferredTabId);
      if (tab && isPinterestUrl(tab.url)) return tab;
    } catch {}
  }
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active && isPinterestUrl(active.url)) return active;

  const [any] = await chrome.tabs.query({ url: ['*://*.pinterest.com/*'] });
  if (any) return any;

  const url = target.origin ? `${target.origin}/` : 'https://www.pinterest.com/';
  const tab = await chrome.tabs.create({ url, active: false });
  await waitForTabReady(tab.id);
  return tab;
}

function waitForTabReady(tabId, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error('Timed out opening a Pinterest tab'));
    }, timeoutMs);
    function listener(id, info) {
      if (id === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        // Give the content script a beat to register its port listener.
        setTimeout(resolve, 400);
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

/** Ensure the content script is present (handles tabs open before install). */
async function ensureContentScript(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: MSG.PROBE });
    if (res?.ok) return res;
  } catch {}
  await chrome.scripting.executeScript({ target: { tabId }, files: ['src/content/content.js'] });
  await new Promise((r) => setTimeout(r, 300));
  try { return await chrome.tabs.sendMessage(tabId, { type: MSG.PROBE }); } catch { return null; }
}

function collectAssets(msg, settings) {
  const ctx = msg.ctx || {};
  let assets = [];
  if (msg.source === 'dom') {
    for (const item of msg.harvested || []) assets.push(...normalizeHarvested(item, ctx));
  } else {
    for (const pin of msg.pins || []) assets.push(...normalizePin(pin, ctx));
  }
  return assets.filter((a) => {
    if (a.kind === 'video') return settings.includeVideos && !(settings.skipHlsOnlyVideos && a.isHls);
    if (a.kind === 'story') return settings.includeStoryPins;
    return settings.includeImages;
  });
}

async function runCrawl(j, target, settings, tabId) {
  const tab = await getPinterestTab(target, tabId);
  j.tabId = tab.id;
  await ensureContentScript(tab.id);

  return new Promise((resolve, reject) => {
    let port;
    try {
      port = chrome.tabs.connect(tab.id, { name: PORT.CRAWL });
    } catch (err) {
      reject(new Error(`Could not reach the Pinterest tab: ${err.message}`));
      return;
    }
    crawlPort = port;
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (crawlPort === port) crawlPort = null;   // never clear a NEWER job's port
      fn(arg);
    };

    port.onDisconnect.addListener(() => {
      finish(reject, new Error('The Pinterest tab was closed or navigated away mid-crawl.'));
    });

    port.onMessage.addListener((msg) => {
      if (msg.jobId !== j.id) return;
      switch (msg.type) {
        case MSG.CRAWL_PROGRESS:
          j.statusText = msg.text || j.statusText;
          if (msg.total) j.totals.expected = msg.total;
          if (msg.collected) j.totals.collected = msg.collected;
          broadcast(j);
          break;
        case MSG.CRAWL_PINS: {
          j.engineUsed = msg.source;
          j.totals.collected = msg.collected || j.totals.collected;
          j.assets.push(...collectAssets(msg, settings));
          j.totals.assets = j.assets.length;
          broadcast(j);
          if (!stale(j)) persistSoon();
          break;
        }
        case MSG.CRAWL_DONE:
          // What the crawl could NOT read travels with "done", so a partial
          // result is never mistaken for a complete one.
          j.partial = Array.isArray(msg.partial) ? msg.partial : [];
          j.notes = Array.isArray(msg.notes) ? msg.notes : [];
          finish(resolve, { collected: msg.collected, cancelled: msg.cancelled });
          break;
        case MSG.CRAWL_ERROR:
          finish(reject, new Error(msg.error || 'Crawl failed'));
          break;
      }
    });

    port.postMessage({
      type: MSG.CRAWL,
      jobId: j.id,
      target,
      options: {
        requestDelayMs: settings.requestDelayMs,
        maxPins: settings.maxPins,
        engine: settings.engine,
      },
    });
  });
}

// ---------------------------------------------------------------------------
// Job lifecycle
// ---------------------------------------------------------------------------

async function startJob({ url, tabId, overrides = {}, collectOnly = false }) {
  const settings = { ...(await getSettings()), ...overrides };
  const target = parseTarget(url);
  if (!isDownloadable(target)) throw new Error('This Pinterest page can’t be downloaded. Open a board, section, profile, search or pin.');

  // No await between this check and the assignment, so two start messages can
  // never both get through. Starting over a running job used to let the first
  // job's tail overwrite the second's state.
  if (isRunning()) throw new Error('A download is already running. Cancel it first, or wait for it to finish.');
  const j = newJob(target, settings, tabId);
  job = j;
  await persistAll(j);
  broadcast(j);
  await ensureOffscreen();

  try {
    await runCrawl(j, target, settings, tabId);
  } catch (err) {
    if (stale(j)) return jobSummary(j);
    if (j.status !== 'cancelled') {
      j.status = 'error';
      j.error = String(err.message || err);
    }
    j.finishedAt = Date.now();
    broadcast(j);
    await persistAll(j);
    await closeOffscreen();
    return jobSummary(j);
  }

  // Replaced while crawling (cancelled, then another job started): the new job
  // owns the offscreen document and the UI now. Touch nothing.
  if (stale(j)) return jobSummary(j);

  // The crawl can finish because the user cancelled it. Without this check the
  // job carried straight on and downloaded everything collected so far.
  if (j.status === 'cancelled') {
    j.statusText = `Cancelled — stopped after ${j.totals.collected || 0} pins`;
    j.finishedAt = Date.now();
    broadcast(j);
    await persistAll(j);
    await closeOffscreen();
    return jobSummary(j);
  }

  // ---- prepare assets ----
  let assets = settings.dedupe ? dedupeAssets(j.assets) : j.assets;
  // The limit counts PINS. A carousel or idea pin expands into several files,
  // and slicing the expanded list cut pins in half.
  assets = limitPins(assets, settings.maxPins);
  assets = assignPaths(assets, {
    rootFolder: settings.rootFolder,
    folderTemplate: settings.folderTemplate,
    nameTemplate: settings.nameTemplate,
    padWidth: settings.padWidth,
  });
  j.totals.skipped = 0;
  if (settings.skipExisting) {
    const { fresh, known } = partitionByLedger(assets, await loadLedger());
    if (stale(j)) return jobSummary(j);
    if (known.length) {
      j.totals.skipped = known.length;
      assets = fresh;
    }
  }

  j.assets = assets;
  j.totals.assets = assets.length;

  if (!assets.length) {
    j.status = 'done';
    j.statusText = (j.totals.skipped
      ? `Nothing new — all ${j.totals.skipped} files were downloaded before.`
      : 'No downloadable media found.') + noticeSuffix(j);
    j.finishedAt = Date.now();
    broadcast(j);
    await persistAll(j);
    await closeOffscreen();
    return jobSummary(j);
  }

  // The manager reviews/selects before downloading, and ZIP + PDF are built in
  // the manager page (it has a user gesture and can stream to disk). In both
  // cases the worker's job pauses here with the asset list ready.
  if (collectOnly || settings.outputMode === 'zip') {
    j.status = 'ready';
    j.statusText = `${assets.length} files ready${noticeSuffix(j)}`;
    broadcast(j);
    await persistAll(j);
    // Nothing is running now; releasing the offscreen document also stops the
    // keepalive pings that would otherwise hold the worker awake for good.
    await closeOffscreen();
    chrome.runtime.sendMessage({ type: 'plm:assets-ready', jobId: j.id }).catch(() => {});
    return jobSummary(j);
  }

  await runDownloads(j, assets, settings, { fresh: true });
  return jobSummary(j);
}

/**
 * Run (or re-run) downloads for a job.
 *
 * @param fresh  true when `assets` is a new dispatch: it becomes the job's
 *               manifest and the done/failed records start empty. false for
 *               resume and retry, which pass a SUBSET of the existing manifest
 *               — the manifest itself is never appended to.
 */
async function runDownloads(j, assets, settings, { fresh = false } = {}) {
  if (stale(j)) return;
  j.status = 'downloading';
  if (fresh) {
    j.runAssets = assets.map((a, rid) => ({ ...a, rid }));
    j.done = new Bitset(assets.length);
    j.failed = new Bitset(assets.length);
    j.totals.bytes = 0;
    j.metadataError = null;
  }
  const todo = fresh ? j.runAssets : assets;
  j.errors = [];
  j.totals.assets = j.runAssets.length;
  syncTotals(j);
  j.statusText = `Downloading ${todo.length} files…`;
  // snap.bytes is the queue's RUNNING TOTAL, so it must be added to a fixed baseline.
  const baseBytes = j.totals.bytes || 0;
  broadcast(j);
  // Persist the manifest up front: resume needs it if the worker dies mid-run.
  await persistAll(j);

  // HLS videos are playlists, not files — chrome.downloads would save the
  // .m3u8 text. They are stitched in the offscreen document instead.
  const hlsAssets = todo.filter((a) => a.isHls);
  const plainAssets = todo.filter((a) => !a.isHls);

  const q = new DownloadQueue({
    concurrency: settings.concurrency,
    onProgress: (snap) => {
      if (stale(j)) return;
      j.totals.bytes = baseBytes + snap.bytes;
      syncTotals(j);
      j.statusText = `Downloaded ${j.totals.completed} of ${j.runAssets.length}${j.totals.failed ? ` · ${j.totals.failed} failed` : ''}`;
      broadcast(j);
      persistSoon();
    },
    onItemDone: (asset, okDownload) => { if (okDownload) markDone(j, asset); else markFailed(j, asset); },
    probe: probeUrl,
  });
  queue = q;
  liveQueues.add(q);
  let result;
  try {
    q.add(plainAssets);
    result = await q.start();
  } finally {
    liveQueues.delete(q);
  }
  if (stale(j)) { await flushLedger(); return; }

  let hlsErrors = [];
  let hlsBytes = 0;
  if (hlsAssets.length && !q.cancelled && j.status !== 'cancelled') {
    const hls = await downloadHlsAssets(j, q, hlsAssets);
    hlsErrors = hls.errors;
    hlsBytes = hls.bytes;
    if (stale(j)) { await flushLedger(); return; }
  }
  await flushLedger();

  const cancelled = q.cancelled || j.status === 'cancelled';
  // Metadata describes what was actually saved. A cancelled run writes none.
  if (!cancelled && (settings.writeCsv || settings.writeJson)) {
    try { await writeManifests(j, settings); j.metadataError = null; }
    catch (err) { j.metadataError = `Metadata export failed: ${String(err?.message || err)}`; }
    if (stale(j)) return;
  }

  j.totals.bytes = baseBytes + result.bytes + hlsBytes;
  syncTotals(j);
  j.errors = [...result.errors, ...hlsErrors].slice(0, 100);   // display only
  j.status = cancelled ? 'cancelled' : 'done';
  j.statusText = (cancelled
    ? `Cancelled after ${j.totals.completed} files`
    : `Finished — ${j.totals.completed} files${j.totals.failed ? `, ${j.totals.failed} failed` : ''}`) + noticeSuffix(j);
  j.finishedAt = Date.now();
  broadcast(j);
  await persistAll(j);
  await closeOffscreen();
}

/**
 * Wait for specific downloads to reach a terminal state, and report WHICH state.
 * Resolving on "it stopped" and treating that as "it saved" once wrote failed
 * files into the ledger as successes.
 */
function waitForDownloads(ids, timeoutMs = 20000) {
  const outstanding = new Set(ids);
  const outcomes = new Map();
  if (!outstanding.size) return Promise.resolve(outcomes);

  return new Promise((resolve) => {
    let finished = false;
    const finish = async () => {
      if (finished) return;
      finished = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      clearTimeout(timer);
      // On timeout we do not know the outcome — ask Chrome rather than guess.
      for (const id of outstanding) {
        let real = 'timeout';
        try {
          const [item] = await chrome.downloads.search({ id });
          if (item?.state) real = item.state;
        } catch {}
        outcomes.set(id, real);
      }
      resolve(outcomes);
    };
    const settle = (id, state) => {
      if (!outstanding.has(id)) return;
      outstanding.delete(id);
      outcomes.set(id, state);
      if (!outstanding.size) finish();
    };
    function onChanged(delta) {
      const state = delta.state?.current;
      if (state === 'complete' || state === 'interrupted') settle(delta.id, state);
    }
    const timer = setTimeout(finish, timeoutMs);
    chrome.downloads.onChanged.addListener(onChanged);
    // An event can fire between download() resolving and this listener being
    // attached, so also ask Chrome for anything already finished.
    for (const id of [...outstanding]) {
      chrome.downloads.search({ id }).then(([item]) => {
        if (item && (item.state === 'complete' || item.state === 'interrupted')) settle(id, item.state);
      }).catch(() => {});
    }
  });
}

/** Does this media URL exist? A HEAD request; the CDN answers 403 when not. */
async function probeUrl(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(url, { method: 'HEAD', credentials: 'omit', signal: ctrl.signal });
    return r.ok;
  } finally {
    clearTimeout(t);
  }
}

const withExt = (path, ext) => String(path).replace(/\.[a-z0-9]{2,5}$/i, `.${ext}`);
const dirOf = (path) => String(path).split('/').slice(0, -1).join('/');

/**
 * Stitch and save HLS videos one at a time.
 * Sequential on purpose: each holds a whole video in memory as a blob, so
 * running them in parallel is how you get an out-of-memory crash.
 */
async function downloadHlsAssets(j, q, assets) {
  const out = { bytes: 0, errors: [] };
  await ensureOffscreen();

  for (let i = 0; i < assets.length; i++) {
    const asset = assets[i];
    if (q.cancelled || stale(j) || j.status === 'cancelled') break;
    j.statusText = `Stitching video ${i + 1} of ${assets.length}…`;
    broadcast(j);

    let blobUrl = null;
    try {
      const r = await chrome.runtime.sendMessage({ type: 'plm:stitch-hls', url: asset.url });
      if (!r?.ok) throw new Error(r?.error || 'stitch failed');
      blobUrl = r.url;
      // fragmented-MP4 streams stitch into an MP4, not a .ts — name it truthfully.
      const container = r.container === 'mp4' ? 'mp4' : 'ts';
      asset.ext = container;
      asset.path = withExt(asset.path, container);

      const id = await chrome.downloads.download({
        url: blobUrl,
        filename: asset.path,
        conflictAction: 'uniquify',
        saveAs: false,
      });
      const outcome = (await waitForDownloads([id], 120000)).get(id);
      // Only 'complete' counts. Anything else would also reach the ledger and
      // make resume and skip-existing skip a file that is not on disk.
      if (outcome !== 'complete') {
        throw new Error(outcome === 'timeout'
          ? 'stitched video did not finish downloading in time'
          : `download ${outcome || 'failed'}`);
      }
      out.bytes += r.bytes || 0;
      markDone(j, asset);
    } catch (err) {
      markFailed(j, asset);
      out.errors.push({ pinId: asset.pinId, path: asset.path, url: asset.url, reason: String(err?.message || err) });
    } finally {
      if (blobUrl) {
        chrome.runtime.sendMessage({ type: 'plm:revoke-blobs', urls: [blobUrl] }).catch(() => {});
      }
    }

    syncTotals(j);
    broadcast(j);
  }
  return out;
}

/**
 * Write pins.csv / pins.json, one pair per destination folder, listing only the
 * files that were actually saved — across the WHOLE job, so a resume rewrites a
 * complete manifest rather than overwriting it with a subset.
 *
 * Per folder, because a profile spans many boards: one file in the first
 * board's folder, listing every board, leaked private board names into a folder
 * someone might share.
 */
async function writeManifests(j, settings) {
  const saved = j.runAssets.filter((a) => j.done.has(a.rid));
  if (!saved.length) return;
  const groups = new Map();
  for (const a of saved) {
    const dir = dirOf(a.path);
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(a);
  }

  await ensureOffscreen();
  const problems = [];
  for (const [dir, list] of groups) {
    if (stale(j)) return;
    const res = await chrome.runtime.sendMessage({
      type: 'plm:build-sidecars',
      folder: dir,
      assets: list.map(manifestRow),
      csv: settings.writeCsv,
      json: settings.writeJson,
    });
    if (!res || res.ok === false) { problems.push(res?.error || 'could not build the file'); continue; }

    const ids = [];
    for (const file of res.files || []) {
      ids.push(await chrome.downloads.download({
        url: file.url,
        filename: dir ? `${dir}/${file.name}` : file.name,
        conflictAction: 'overwrite',
        saveAs: false,
      }));
    }
    const outcomes = await waitForDownloads(ids);
    for (const state of outcomes.values()) if (state !== 'complete') problems.push(`${folderLabel(dir)} ${state}`);
    chrome.runtime.sendMessage({ type: 'plm:revoke-blobs', urls: (res.files || []).map((f) => f.url) }).catch(() => {});
  }
  if (problems.length) {
    throw new Error(problems[0] + (problems.length > 1 ? ` (and ${problems.length - 1} more)` : ''));
  }
}
const folderLabel = (dir) => (dir ? `"${dir.split('/').pop()}" folder:` : 'file:');

/** Download a subset chosen in the manager, re-numbering so names stay sequential. */
async function downloadSelected({ paths, jobId, overrides = {} }) {
  await restoreJob();
  if (isRunning()) throw new Error('A download is already running. Cancel it first, or wait for it to finish.');
  const j = job;
  if (!j?.assets?.length) throw new Error('No collected pins to download.');
  // The manager shows the assets of ONE job. If another has replaced it since,
  // these paths mean nothing here — refuse rather than download the wrong board.
  if (jobId && jobId !== j.id) {
    throw new Error('These pins belong to a different download than the current one. Reload the manager to see the current board.');
  }
  const settings = { ...j.settings, ...overrides };
  const wanted = paths && paths.length ? new Set(paths) : null;
  let assets = wanted ? j.assets.filter((a) => wanted.has(a.path)) : j.assets;
  if (!assets.length) throw new Error('Nothing selected.');

  // Re-run path assignment so a filtered selection numbers 1..n, not 3,7,12.
  assets = assignPaths(assets, {
    rootFolder: settings.rootFolder,
    folderTemplate: settings.folderTemplate,
    nameTemplate: settings.nameTemplate,
    padWidth: settings.padWidth,
  });
  j.settings = settings;
  await ensureOffscreen();
  await runDownloads(j, assets, settings, { fresh: true });
  return jobSummary(j);
}

async function cancelJob() {
  const j = job;
  if (!j) return null;
  // Cancelling a finished job would rewrite "done" as "cancelled".
  if (!isRunning() && j.status !== 'ready') return jobSummary(j);
  if (crawlPort) {
    try { crawlPort.postMessage({ type: MSG.CANCEL_CRAWL, jobId: j.id }); } catch {}
  }
  if (j.tabId) {
    chrome.tabs.sendMessage(j.tabId, { type: MSG.CANCEL_CRAWL, jobId: j.id }).catch(() => {});
  }
  for (const q of liveQueues) q.cancel();
  j.status = 'cancelled';
  j.statusText = 'Cancelled';
  j.finishedAt = Date.now();
  broadcast(j);
  await persistAll(j);
  await closeOffscreen();
  return jobSummary(j);
}

/**
 * Pick up a run the worker died in the middle of.
 *
 * The manifest and this job's own completion record were persisted as the run
 * went, so the remainder is exactly the manifest minus what this job finished.
 * The global ledger is deliberately NOT consulted: it also knows about files
 * saved to other folders in other runs, and trusting it reported "already
 * complete" for a destination that held nothing.
 */
async function resumeJob() {
  await restoreJob();
  if (isRunning()) throw new Error('A download is already running. Cancel it first, or wait for it to finish.');
  const j = job;
  if (!j) throw new Error('No job to resume.');
  if (!j.runAssets?.length) throw new Error('This job has no file list to resume from.');

  const outstanding = j.runAssets.filter((a) => !j.done.has(a.rid));
  if (!outstanding.length) {
    syncTotals(j);
    j.status = 'done';
    j.statusText = `Already complete — all ${j.runAssets.length} files were saved.` + noticeSuffix(j);
    j.finishedAt = Date.now();
    broadcast(j);
    await persistAll(j);
    return jobSummary(j);
  }

  j.errors = [];
  j.statusText = `Resuming — ${outstanding.length} of ${j.runAssets.length} files left`;
  broadcast(j);
  await ensureOffscreen();
  await runDownloads(j, outstanding, j.settings);
  return jobSummary(j);
}

async function retryFailed() {
  await restoreJob();
  if (isRunning()) throw new Error('A download is already running. Cancel it first, or wait for it to finish.');
  const j = job;
  if (!j || !j.failed.count()) return jobSummary(j);

  // Every failure is in the bitmap. `j.errors` is a capped list for display and
  // used to be the retry source, silently forgetting failure number 101.
  const retry = j.runAssets.filter((a) => j.failed.has(a.rid));
  if (!retry.length) {
    j.statusText = 'Nothing to retry — the failed files are no longer in this job.';
    broadcast(j);
    return jobSummary(j);
  }
  await ensureOffscreen();
  await runDownloads(j, retry, j.settings);
  return jobSummary(j);
}

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

/** Types this worker answers. Anything else must fall through untouched. */
const HANDLED = new Set([
  MSG.GET_CONTEXT, MSG.START_JOB, MSG.CANCEL_JOB, MSG.RETRY_FAILED,
  MSG.GET_JOB, MSG.GET_STATE, MSG.CLEAR_JOB, MSG.RESUME_JOB,
  'plm:download-selected', 'plm:open-manager', 'plm:zip-complete', 'plm:ping',
]);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Returning true unconditionally claims an async reply to every message in
  // the extension — including ones meant for the offscreen document — leaving
  // those senders waiting on a port that never answers.
  if (!HANDLED.has(msg?.type)) return false;

  (async () => {
    try {
      switch (msg?.type) {
        case MSG.GET_CONTEXT: {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          const target = parseTarget(tab?.url || '');
          let probe = null;
          if (tab?.id && isPinterestUrl(tab.url)) {
            try { probe = await chrome.tabs.sendMessage(tab.id, { type: MSG.PROBE }); } catch {}
          }
          sendResponse({
            ok: true, target, downloadable: isDownloadable(target),
            tabId: tab?.id, url: tab?.url, probe,
            job: jobSummary(await restoreJob()),
            settings: await getSettings(),
          });
          break;
        }
        case MSG.START_JOB:
          sendResponse({ ok: true, job: await startJob(msg) });
          break;
        case MSG.CANCEL_JOB:
          sendResponse({ ok: true, job: await cancelJob() });
          break;
        case 'plm:download-selected':
          sendResponse({ ok: true, job: await downloadSelected(msg) });
          break;
        case MSG.RESUME_JOB:
          sendResponse({ ok: true, job: await resumeJob() });
          break;
        case MSG.RETRY_FAILED:
          sendResponse({ ok: true, job: await retryFailed() });
          break;
        case MSG.GET_JOB:
          sendResponse({ ok: true, job: jobSummary(await restoreJob()) });
          break;
        case MSG.GET_STATE: {
          await restoreJob();
          sendResponse({ ok: true, job: jobSummary(job), assets: job?.assets || [] });
          break;
        }
        case 'plm:ping':
          // The offscreen document sends this while work is running. Receiving
          // a message is what resets Chrome's 30s idle timer for the worker.
          sendResponse({ ok: true, running: isRunning() });
          break;
        case MSG.CLEAR_JOB:
          // Without this the queue keeps downloading into a null job and its
          // progress callback throws on every completion.
          for (const q of liveQueues) q.cancel();
          if (crawlPort) { try { crawlPort.disconnect(); } catch {} crawlPort = null; }
          job = null; queue = null;
          ledgerBuffer = [];
          await chrome.storage.local.remove([JOB_KEY, ASSETS_KEY, PROGRESS_KEY]);
          await closeOffscreen();
          updateBadge();
          sendResponse({ ok: true });
          break;
        case 'plm:open-manager':
          await openManager(msg.url, sender.tab?.id);
          sendResponse({ ok: true });
          break;
        case 'plm:zip-complete':
          if (job && !isRunning()) {
            job.status = 'done';
            job.statusText = msg.error ? `Archive failed: ${msg.error}` : `Archive saved — ${msg.count} files`;
            job.finishedAt = Date.now();
            broadcast();
            await persistAll();
          }
          sendResponse({ ok: true });
          break;
        default:
          return; // not ours
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();
  return true; // async response
});

// Every live queue gets every event. Routing only to the newest queue stranded
// a cancelled queue's terminal events, so its drain promise never settled.
chrome.downloads.onChanged.addListener((delta) => { for (const q of liveQueues) q.handleChange(delta); });

async function openManager(url, tabId) {
  const managerUrl = chrome.runtime.getURL('src/manager/manager.html')
    // auto=1 starts collecting on open. Without it the on-page button landed
    // on an empty "Nothing loaded yet" manager and needed a second click.
    + `?url=${encodeURIComponent(url || '')}${tabId ? `&tabId=${tabId}` : ''}${url ? '&auto=1' : ''}`;
  const existing = await chrome.tabs.query({ url: chrome.runtime.getURL('src/manager/manager.html') + '*' });
  if (existing.length) {
    await chrome.tabs.update(existing[0].id, { url: managerUrl, active: true });
  } else {
    await chrome.tabs.create({ url: managerUrl, active: true });
  }
}

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason === 'install') {
    await chrome.tabs.create({ url: chrome.runtime.getURL('src/options/options.html?welcome=1') });
  }
});

// Keepalive. Chrome resets a service worker's 30s idle timer when it receives
// an event or an API call; merely holding a port open stopped counting in
// Chrome 114. So the offscreen document sends a message every 20s while it
// exists (see offscreen.js), and this alarm is only a backstop — its 30s
// minimum period exactly races the idle timeout.
chrome.alarms.create('plm-heartbeat', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => {
  if (isRunning()) chrome.runtime.getPlatformInfo().catch(() => {});
});
