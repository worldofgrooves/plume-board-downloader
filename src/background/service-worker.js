/**
 * Plume Board Downloader — service worker.
 *
 * Owns job state, drives the crawl (executed in a Pinterest tab by the content
 * script) and runs the download queue. Job state is mirrored to storage so a
 * worker restart mid-job doesn't lose the run.
 */

import { MSG, PORT } from '../common/messages.js';
import { parseTarget, isDownloadable, TargetKind } from '../common/context.js';
import { normalizePin, normalizeHarvested, dedupeAssets } from '../common/pin-model.js';
import { assignPaths } from '../common/filename.js';
import { getSettings } from '../common/settings.js';
import { loadLedger, partitionByLedger, recordCompleted } from '../common/ledger.js';
import { DownloadQueue } from './download-queue.js';

const JOB_KEY = 'job';        // lightweight summary, written often
const ASSETS_KEY = 'jobAssets';  // the heavy arrays, written only at milestones
let job = null;          // in-memory authoritative job
let queue = null;
let crawlPort = null;
let persistTimer = null;
let ledgerBuffer = [];       // assets saved since the last ledger flush
let ledgerTimer = null;

/**
 * Record completions durably but cheaply. Writing per file would thrash
 * storage; waiting until the run ends would leave a crashed run unresumable.
 */
function noteCompleted(asset) {
  ledgerBuffer.push(asset);
  // Tight enough that a crash costs at most a handful of re-downloads.
  if (ledgerBuffer.length >= 10) return flushLedger();
  if (!ledgerTimer) ledgerTimer = setTimeout(flushLedger, 2000);
  return undefined;
}

async function flushLedger() {
  if (ledgerTimer) { clearTimeout(ledgerTimer); ledgerTimer = null; }
  if (!ledgerBuffer.length) return;
  const batch = ledgerBuffer;
  ledgerBuffer = [];
  try { await recordCompleted(batch); } catch {}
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
    status: 'crawling',           // crawling | downloading | done | error | cancelled
    statusText: 'Starting…',
    error: null,
    settings,
    engineUsed: null,
    totals: { expected: 0, collected: 0, assets: 0, completed: 0, failed: 0, bytes: 0 },
    errors: [],
    assets: [],      // everything collected
    runAssets: [],   // what the last download run actually dispatched
  };
}

/** Strip the heavy asset lists for UI broadcasts. */
function jobSummary(j) {
  if (!j) return null;
  const { assets, runAssets, ...rest } = j;
  return { ...rest, assetCount: assets.length };
}

/** The same strip, for storage. */
function jobRecord(j) {
  const { assets, runAssets, ...rest } = j;
  return rest;
}

function broadcast() {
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
 * Throttled write of the summary only. Serialising the whole asset array on
 * every progress tick meant a 5,000-pin board re-wrote megabytes of JSON
 * hundreds of times per run.
 */
function persistSoon() {
  if (persistTimer) return;
  persistTimer = setTimeout(async () => {
    persistTimer = null;
    if (job) await chrome.storage.local.set({ [JOB_KEY]: jobRecord(job) }).catch(() => {});
  }, 800);
}

/** Full write, including the asset arrays. Called only at milestones. */
async function persistAll() {
  if (!job) return;
  await chrome.storage.local.set({
    [JOB_KEY]: jobRecord(job),
    [ASSETS_KEY]: { assets: job.assets || [], runAssets: job.runAssets || [] },
  });
}

async function restoreJob() {
  if (job) return job;
  const stored = await chrome.storage.local.get([JOB_KEY, ASSETS_KEY]);
  if (stored[JOB_KEY]) {
    job = stored[JOB_KEY];
    job.assets = stored[ASSETS_KEY]?.assets || [];
    job.runAssets = stored[ASSETS_KEY]?.runAssets || [];
    // A job can't still be running if the worker restarted — mark it honestly.
    if (job.status === 'downloading') {
      // The asset list and the ledger survive, so this one can be picked up.
      job.status = 'interrupted';
      job.statusText = 'Interrupted — resume to finish the remaining files.';
    } else if (job.status === 'crawling') {
      job.status = 'error';
      job.error = 'Interrupted while collecting pins. Re-run to start again.';
    }
  }
  return job;
}

// ---------------------------------------------------------------------------
// Keepalive — MV3 workers idle out after ~30s; an open port resets that timer.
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
      if (tab && /pinterest\./i.test(tab.url || '')) return tab;
    } catch {}
  }
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active && /pinterest\./i.test(active.url || '')) return active;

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

async function runCrawl(target, settings, tabId) {
  const tab = await getPinterestTab(target, tabId);
  job.tabId = tab.id;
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
    const finish = (fn, arg) => { if (!settled) { settled = true; crawlPort = null; fn(arg); } };

    port.onDisconnect.addListener(() => {
      finish(reject, new Error('The Pinterest tab was closed or navigated away mid-crawl.'));
    });

    port.onMessage.addListener((msg) => {
      if (msg.jobId !== job.id) return;
      switch (msg.type) {
        case MSG.CRAWL_PROGRESS:
          job.statusText = msg.text || job.statusText;
          if (msg.total) job.totals.expected = msg.total;
          if (msg.collected) job.totals.collected = msg.collected;
          broadcast();
          break;
        case MSG.CRAWL_PINS: {
          job.engineUsed = msg.source;
          job.totals.collected = msg.collected || job.totals.collected;
          job.assets.push(...collectAssets(msg, settings));
          job.totals.assets = job.assets.length;
          broadcast();
          persistSoon();
          break;
        }
        case MSG.CRAWL_DONE:
          finish(resolve, { collected: msg.collected, cancelled: msg.cancelled });
          break;
        case MSG.CRAWL_ERROR:
          finish(reject, new Error(msg.error || 'Crawl failed'));
          break;
      }
    });

    port.postMessage({
      type: MSG.CRAWL,
      jobId: job.id,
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

  if (queue) queue.cancel();
  job = newJob(target, settings, tabId);
  await persistAll();
  broadcast();
  await ensureOffscreen();

  try {
    await runCrawl(target, settings, tabId);
  } catch (err) {
    job.status = 'error';
    job.error = String(err.message || err);
    job.finishedAt = Date.now();
    broadcast();
    await persistAll();
    await closeOffscreen();
    return jobSummary(job);
  }

  // The crawl can finish because the user cancelled it. Without this check the
  // job carried straight on and downloaded everything collected so far.
  if (job.status === 'cancelled') {
    job.statusText = `Cancelled — stopped after ${job.totals.collected || 0} pins`;
    job.finishedAt = Date.now();
    broadcast();
    await persistAll();
    await closeOffscreen();
    return jobSummary(job);
  }

  // ---- prepare assets ----
  let assets = job.settings.dedupe ? dedupeAssets(job.assets) : job.assets;
  if (settings.maxPins > 0) assets = assets.slice(0, settings.maxPins);
  assets = assignPaths(assets, {
    rootFolder: settings.rootFolder,
    folderTemplate: settings.folderTemplate,
    nameTemplate: settings.nameTemplate,
    padWidth: settings.padWidth,
  });
  job.totals.skipped = 0;
  if (settings.skipExisting) {
    const { fresh, known } = partitionByLedger(assets, await loadLedger());
    if (known.length) {
      job.totals.skipped = known.length;
      job.statusText = `${known.length} already downloaded — skipping`;
      assets = fresh;
    }
  }

  job.assets = assets;
  job.totals.assets = assets.length;

  if (!assets.length) {
    job.status = 'done';
    job.statusText = job.totals.skipped
      ? `Nothing new — all ${job.totals.skipped} files were downloaded before.`
      : 'No downloadable media found.';
    job.finishedAt = Date.now();
    broadcast();
    await persistAll();
    await closeOffscreen();
    return jobSummary(job);
  }

  // The manager reviews/selects before downloading, and ZIP + PDF are built in
  // the manager page (it has a user gesture and can stream to disk). In both
  // cases the worker's job pauses here with the asset list ready.
  if (collectOnly || settings.outputMode === 'zip') {
    job.status = 'ready';
    job.statusText = `${assets.length} files ready`;
    broadcast();
    await persistAll();
    // Nothing is running now; releasing the offscreen document also releases
    // the keepalive port that would otherwise pin the worker awake for good.
    await closeOffscreen();
    chrome.runtime.sendMessage({ type: 'plm:assets-ready', jobId: job.id }).catch(() => {});
    return jobSummary(job);
  }

  await runDownloads(assets, settings);
  return jobSummary(job);
}

/**
 * @param merge  true when this is a retry of a previous run: completed counts
 *               add to what already landed instead of replacing them.
 */
async function runDownloads(assets, settings, { merge = false } = {}) {
  job.status = 'downloading';
  job.statusText = `Downloading ${assets.length} files…`;
  // Remember exactly what was dispatched, with the paths actually used, so a
  // later retry can match the failure records against real assets.
  job.runAssets = merge ? [...(job.runAssets || []), ...assets] : assets;
  const baseCompleted = merge ? (job.totals.completed || 0) : 0;
  // snap.bytes is the queue's RUNNING TOTAL, so it must be added to a fixed
  // baseline. Adding it to the live value compounded it on every tick.
  const baseBytes = merge ? (job.totals.bytes || 0) : 0;
  broadcast();
  // Persist the dispatch list up front: resume needs it if we die mid-run.
  await persistAll();

  // HLS videos are playlists, not files — chrome.downloads would save the
  // .m3u8 text. They are stitched in the offscreen document instead.
  const hlsAssets = assets.filter((a) => a.isHls);
  const plainAssets = assets.filter((a) => !a.isHls);

  queue = new DownloadQueue({
    concurrency: settings.concurrency,
    onProgress: (snap) => {
      job.totals.completed = baseCompleted + snap.completed;
      job.totals.failed = snap.failed;
      job.totals.bytes = baseBytes + snap.bytes;
      job.statusText = `Downloaded ${snap.completed} of ${assets.length}${snap.failed ? ` · ${snap.failed} failed` : ''}`;
      broadcast();
      persistSoon();
    },
    onItemDone: (asset, okDownload) => { if (okDownload) noteCompleted(asset); },
    probe: probeUrl,
  });
  queue.add(plainAssets);
  const result = await queue.start();

  if (hlsAssets.length && !queue.cancelled) {
    const hls = await downloadHlsAssets(hlsAssets, baseCompleted + result.completed);
    result.completed += hls.completed;
    result.failed += hls.failed;
    result.bytes += hls.bytes;
    result.errors = [...result.errors, ...hls.errors];
  }
  await flushLedger();

  if (settings.writeCsv || settings.writeJson) {
    try { await writeSidecars(assets, settings); }
    catch (err) { job.errors.push({ reason: `Metadata export failed: ${err.message}` }); }
  }

  const totalCompleted = baseCompleted + result.completed;
  job.totals.completed = totalCompleted;
  job.totals.failed = result.failed;
  job.totals.bytes = baseBytes + result.bytes;
  job.errors = result.errors;
  job.status = job.status === 'cancelled' ? 'cancelled' : 'done';
  job.statusText = job.status === 'cancelled'
    ? `Cancelled after ${totalCompleted} files`
    : `Finished — ${totalCompleted} files${result.failed ? `, ${result.failed} failed` : ''}`;
  job.finishedAt = Date.now();
  broadcast();
  await persistAll();
  await closeOffscreen();
}

/**
 * Wait for specific downloads to reach a terminal state.
 * Sidecars are served from blob URLs owned by the offscreen document, so we
 * must not tear that document down until Chrome has finished reading them.
 */
function waitForDownloads(ids, timeoutMs = 20000) {
  const outstanding = new Set(ids);
  const outcomes = new Map();
  if (!outstanding.size) return Promise.resolve(outcomes);

  return new Promise((resolve) => {
    const finish = async () => {
      chrome.downloads.onChanged.removeListener(onChanged);
      clearTimeout(timer);
      // On timeout we do not know the outcome — ask Chrome rather than guess.
      for (const id of outstanding) {
        let real = 'timeout';
        try {
          const [item] = await chrome.downloads.search({ id });
          if (item?.state) real = item.state === 'complete' ? 'complete' : item.state;
        } catch {}
        outcomes.set(id, real);
      }
      resolve(outcomes);
    };
    const timer = setTimeout(finish, timeoutMs);
    function onChanged(delta) {
      if (!outstanding.has(delta.id)) return;
      const state = delta.state?.current;
      if (state === 'complete' || state === 'interrupted') {
        outstanding.delete(delta.id);
        outcomes.set(delta.id, state);
        if (!outstanding.size) finish();
      }
    }
    chrome.downloads.onChanged.addListener(onChanged);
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

/**
 * Stitch and save HLS videos one at a time.
 * Sequential on purpose: each holds a whole video in memory as a blob, so
 * running them in parallel is how you get an out-of-memory crash.
 */
async function downloadHlsAssets(assets, completedSoFar) {
  const out = { completed: 0, failed: 0, bytes: 0, errors: [] };
  await ensureOffscreen();

  for (let i = 0; i < assets.length; i++) {
    const asset = assets[i];
    if (queue?.cancelled) break;
    job.statusText = `Stitching video ${i + 1} of ${assets.length}…`;
    broadcast();

    let blobUrl = null;
    try {
      const r = await chrome.runtime.sendMessage({ type: 'plm:stitch-hls', url: asset.url });
      if (!r?.ok) throw new Error(r?.error || 'stitch failed');
      blobUrl = r.url;

      const id = await chrome.downloads.download({
        url: blobUrl,
        filename: asset.path,
        conflictAction: 'uniquify',
        saveAs: false,
      });
      const outcome = (await waitForDownloads([id], 120000)).get(id);
      // Counting an interrupted download as saved would also write it to the
      // ledger, so resume and skip-existing would never fetch it again —
      // silent, self-perpetuating loss. Only 'complete' counts.
      if (outcome !== 'complete') {
        throw new Error(outcome === 'timeout'
          ? 'stitched video did not finish downloading in time'
          : `download ${outcome || 'failed'}`);
      }
      out.completed += 1;
      out.bytes += r.bytes || 0;
      noteCompleted(asset);
    } catch (err) {
      out.failed += 1;
      out.errors.push({ pinId: asset.pinId, path: asset.path, url: asset.url, reason: String(err?.message || err) });
    } finally {
      if (blobUrl) {
        chrome.runtime.sendMessage({ type: 'plm:revoke-blobs', urls: [blobUrl] }).catch(() => {});
      }
    }

    job.totals.completed = completedSoFar + out.completed;
    job.totals.failed = out.failed;
    broadcast();
  }
  return out;
}

/** Ask the offscreen doc to turn metadata into blobs we can download. */
async function writeSidecars(assets, settings) {
  await ensureOffscreen();
  const folder = [settings.rootFolder, (assets[0]?.boardName || 'pins')].filter(Boolean).join('/');
  const res = await chrome.runtime.sendMessage({
    type: 'plm:build-sidecars',
    assets: assets.map((a) => ({
      index: a.index, pinId: a.pinId, title: a.title, description: a.description,
      link: a.link, pinUrl: a.pinUrl, board: a.boardName, section: a.sectionName,
      kind: a.kind, width: a.width, height: a.height, url: a.url, file: a.path,
      createdAt: a.createdAt, repins: a.repinCount, dominantColor: a.dominantColor,
      pinner: a.pinner, altText: a.altText,
    })),
    csv: settings.writeCsv,
    json: settings.writeJson,
  });
  if (res && res.ok === false) throw new Error(res.error || 'sidecar build failed');

  const ids = [];
  for (const file of res?.files || []) {
    ids.push(await chrome.downloads.download({
      url: file.url,
      filename: `${folder}/${file.name}`,
      conflictAction: 'overwrite',
      saveAs: false,
    }));
  }
  await waitForDownloads(ids);
  chrome.runtime
    .sendMessage({ type: 'plm:revoke-blobs', urls: (res?.files || []).map((f) => f.url) })
    .catch(() => {});
}

/** Download a subset chosen in the manager, re-numbering so names stay sequential. */
async function downloadSelected({ paths, overrides = {} }) {
  await restoreJob();
  if (!job?.assets?.length) throw new Error('No collected pins to download.');
  const settings = { ...job.settings, ...overrides };
  const wanted = paths && paths.length ? new Set(paths) : null;
  let assets = wanted ? job.assets.filter((a) => wanted.has(a.path)) : job.assets;
  if (!assets.length) throw new Error('Nothing selected.');

  // Re-run path assignment so a filtered selection numbers 1..n, not 3,7,12.
  assets = assignPaths(assets, {
    rootFolder: settings.rootFolder,
    folderTemplate: settings.folderTemplate,
    nameTemplate: settings.nameTemplate,
    padWidth: settings.padWidth,
  });
  job.settings = settings;
  job.totals.assets = assets.length;
  await ensureOffscreen();
  await runDownloads(assets, settings);
  return jobSummary(job);
}

async function cancelJob() {
  if (!job) return null;
  if (crawlPort) {
    try { crawlPort.postMessage({ type: MSG.CANCEL_CRAWL, jobId: job.id }); } catch {}
  }
  if (job.tabId) {
    chrome.tabs.sendMessage(job.tabId, { type: MSG.CANCEL_CRAWL, jobId: job.id }).catch(() => {});
  }
  if (queue) queue.cancel();
  job.status = 'cancelled';
  job.statusText = 'Cancelled';
  job.finishedAt = Date.now();
  broadcast();
  await persistAll();
  await closeOffscreen();
  return jobSummary(job);
}

/**
 * Pick up a run the worker died in the middle of.
 * The dispatch list was persisted before the run started and completions were
 * recorded as they landed, so the remainder is just the difference.
 */
async function resumeJob() {
  await restoreJob();
  if (!job) throw new Error('No job to resume.');
  const dispatched = job.runAssets?.length ? job.runAssets : job.assets;
  if (!dispatched?.length) throw new Error('This job has no file list to resume from.');

  const { fresh, known } = partitionByLedger(dispatched, await loadLedger());
  if (!fresh.length) {
    job.status = 'done';
    job.totals.completed = known.length;
    job.statusText = `Already complete — all ${known.length} files were saved.`;
    job.finishedAt = Date.now();
    broadcast();
    await persistAll();
    return jobSummary(job);
  }

  job.totals.completed = known.length;
  job.totals.assets = dispatched.length;
  job.errors = [];
  job.statusText = `Resuming — ${fresh.length} of ${dispatched.length} files left`;
  broadcast();
  await ensureOffscreen();
  // merge:true so the count already on disk is carried, not reset to zero.
  await runDownloads(fresh, job.settings, { merge: true });
  return jobSummary(job);
}

async function retryFailed() {
  await restoreJob();
  if (!job?.errors?.length) return jobSummary(job);
  const failedPaths = new Set(job.errors.map((e) => e.path).filter(Boolean));

  // Match against what was actually dispatched. A filtered selection is
  // re-numbered before download, so those paths exist only in `runAssets` —
  // matching on `assets` found nothing and the retry silently did nothing.
  const pool = job.runAssets?.length ? job.runAssets : job.assets;
  const retry = pool.filter((a) => failedPaths.has(a.path));
  if (!retry.length) {
    job.statusText = 'Nothing to retry — the failed files are no longer in this job.';
    broadcast();
    return jobSummary(job);
  }

  job.errors = [];
  await ensureOffscreen();
  await runDownloads(retry, job.settings, { merge: true });
  return jobSummary(job);
}

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

/** Types this worker answers. Anything else must fall through untouched. */
const HANDLED = new Set([
  MSG.GET_CONTEXT, MSG.START_JOB, MSG.CANCEL_JOB, MSG.RETRY_FAILED,
  MSG.GET_JOB, MSG.GET_STATE, MSG.CLEAR_JOB, MSG.RESUME_JOB,
  'plm:download-selected', 'plm:open-manager', 'plm:zip-complete',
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
          if (tab?.id && /pinterest\./i.test(tab.url || '')) {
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
        case MSG.CLEAR_JOB:
          // Without this the queue keeps downloading into a null job and its
          // progress callback throws on every completion.
          queue?.cancel();
          if (crawlPort) { try { crawlPort.disconnect(); } catch {} crawlPort = null; }
          job = null; queue = null;
          ledgerBuffer = [];
          await chrome.storage.local.remove([JOB_KEY, ASSETS_KEY]);
          await closeOffscreen();
          updateBadge();
          sendResponse({ ok: true });
          break;
        case 'plm:open-manager':
          await openManager(msg.url, sender.tab?.id);
          sendResponse({ ok: true });
          break;
        case 'plm:zip-complete':
          if (job) {
            job.status = 'done';
            job.statusText = msg.error ? `Archive failed: ${msg.error}` : `Archive saved — ${msg.count} files`;
            job.totals.completed = msg.count || 0;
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

chrome.downloads.onChanged.addListener((delta) => queue?.handleChange(delta));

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

// Keepalive: a periodic alarm plus the offscreen port keep the worker resident
// while a job is running.
// Chrome clamps MV3 alarm periods to 30s, which exactly races the worker's 30s
// idle timeout, so this is a backstop only — the offscreen keepalive port is
// what actually holds the worker open during a run.
chrome.alarms.create('plm-heartbeat', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => {
  if (job && ['crawling', 'downloading'].includes(job.status)) chrome.runtime.getPlatformInfo().catch(() => {});
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === PORT.KEEPALIVE) {
    port.onDisconnect.addListener(() => {});
  }
});
