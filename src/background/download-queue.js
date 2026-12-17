// Bounded-concurrency download queue built on chrome.downloads.
//
// Bytes are never routed through the extension: Chrome fetches each URL
// straight to disk, so a 5,000-pin board costs no more memory than a 5-pin one.

import { isAllowedMediaUrl } from '../common/media-url.js';

/**
 * Keep the saved file's extension true to what is actually downloaded: an
 * originals PNG behind a .jpg thumbnail must not be written as .jpg.
 */
export function syncExtension(asset, url) {
  // `asset.url` stays the PRIMARY url for the life of the job. Overwriting it
  // with whichever fallback was tried last meant a retry started from the
  // bottom of the ladder instead of the true original.
  asset.servedUrl = url;
  const m = /\.([a-z0-9]{2,5})(?:\?|$)/i.exec(String(url || '').split('#')[0]);
  if (!m) return;
  const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
  if (ext === 'm3u8' || ext === asset.ext) return;
  asset.ext = ext;
  if (asset.path) asset.path = asset.path.replace(/\.[a-z0-9]{2,5}$/i, `.${ext}`);
}

/** Terminal deltas seen before their task was registered are parked here. */
const EARLY_BUFFER_LIMIT = 300;

export class DownloadQueue {
  constructor({
    concurrency = 4,
    onProgress = () => {},
    onFinished = () => {},
    onItemDone = () => {},
    probe = null,
    watchdogMs = 20000,
  } = {}) {
    this.concurrency = Math.max(1, concurrency);
    this.onProgress = onProgress;
    this.onFinished = onFinished;
    // Per-file outcome. Lets the caller record progress durably as it happens,
    // so an interrupted run has something to resume from.
    this.onItemDone = onItemDone;
    // Optional async (url) => boolean. When an asset is flagged `verify`, the
    // first URL on its ladder that answers is the one downloaded, so failed
    // guesses never show up as failed entries in the browser's download list.
    this.probe = probe;
    this.watchdogMs = watchdogMs;

    this.pending = [];
    this.active = new Map();   // downloadId -> task
    this.starting = 0;         // in-flight download() calls not yet assigned an id
    this.completed = 0;
    this.failed = 0;
    this.bytes = 0;
    this.errors = [];
    this.cancelled = false;
    this.draining = null;
    this._resolveDrain = null;

    // chrome.downloads.download() resolving and onChanged firing are separate
    // IPC round-trips with no ordering guarantee. A cached or tiny file can
    // report 'complete' before we ever record its id, which used to strand the
    // task in `active` and hang the whole job.
    this.earlyTerminal = new Map();
    this.sizeLookups = 0;
    this.watchdog = null;
  }

  add(assets) {
    for (const asset of assets) {
      this.pending.push({ asset, urls: [asset.url, ...(asset.altUrls || [])], urlIndex: 0, tries: 0 });
    }
  }

  get total() { return this.completed + this.failed + this.pending.length + this.active.size + this.starting; }
  get remaining() { return this.pending.length + this.active.size + this.starting; }

  cancel() {
    this.cancelled = true;
    this.pending = [];
    for (const id of this.active.keys()) chrome.downloads.cancel(id).catch(() => {});
    // Nothing is left to drive #pump if every cancel call is a no-op.
    this.#pump();
  }

  /** Resolves once every queued item has completed or failed. */
  start() {
    if (!this.draining) {
      this.draining = new Promise((resolve) => { this._resolveDrain = resolve; });
    }
    this.#startWatchdog();
    this.#pump();
    return this.draining;
  }

  /**
   * Periodically reconcile `active` against Chrome's own download state.
   * Without this, a download whose terminal event never arrives (dropped IPC,
   * a worker restart mid-flight) leaves the job stuck at "downloading" forever.
   */
  #startWatchdog() {
    if (this.watchdog || !this.watchdogMs) return;
    this.watchdog = setInterval(() => this.#reconcile(), this.watchdogMs);
    this.watchdog?.unref?.();   // no-op in the browser; lets Node tests exit
  }

  #stopWatchdog() {
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
  }

  async #reconcile() {
    if (!this.active.size) { this.#settleIfDone(); return; }
    for (const id of [...this.active.keys()]) {
      let item;
      try { [item] = await chrome.downloads.search({ id }); } catch { continue; }
      if (!item) {
        // Chrome has no record of it at all — treat as failed rather than wait.
        const task = this.active.get(id);
        if (task) { this.active.delete(id); this.#fail(task, 'download record vanished'); }
        continue;
      }
      if (item.state === 'complete' || item.state === 'interrupted') {
        this.handleChange({ id, state: { current: item.state }, error: { current: item.error } });
      }
    }
    this.#pump();
  }

  #settleIfDone() {
    // Hold the drain open until in-flight size lookups land, or the final byte
    // total under-reports whatever finished last.
    if (this.remaining === 0 && this.sizeLookups === 0 && this._resolveDrain) {
      const resolve = this._resolveDrain;
      this._resolveDrain = null;
      this.#stopWatchdog();
      const result = { completed: this.completed, failed: this.failed, bytes: this.bytes, errors: this.errors };
      this.onFinished(result);
      resolve(result);
    }
  }

  async #pump() {
    while (!this.cancelled && this.pending.length && this.active.size + this.starting < this.concurrency) {
      const task = this.pending.shift();
      this.starting += 1;
      this.#begin(task);
    }
    this.#settleIfDone();
  }

  /** Pick the first ladder entry that exists; keep the ladder intact on error. */
  async #resolve(task) {
    if (!this.probe || !task.asset.verify || task.probed) return;
    task.probed = true;
    for (let i = task.urlIndex; i < task.urls.length; i++) {
      let ok = false;
      try { ok = await this.probe(task.urls[i]); } catch { ok = false; }
      if (ok) { task.urlIndex = i; return; }
    }
    // Nothing answered (offline, or probing blocked): fall back to downloading
    // down the ladder as before rather than failing outright.
  }

  async #begin(task) {
    try {
      await this.#resolve(task);
      // A probe can take seconds. If the queue was cancelled while it was
      // outstanding, starting the download now would create a file the person
      // already cancelled — and count it.
      if (this.cancelled) return;

      const url = task.urls[task.urlIndex];
      // Last line of defence: normalisation already filters URLs, but this is
      // the call that spends the user's cookies and disk, so check again.
      if (!isAllowedMediaUrl(url)) {
        this.#fail(task, 'URL is not allowed (not an https Pinterest media file)');
        return;
      }
      syncExtension(task.asset, url);

      const id = await chrome.downloads.download({
        url,
        filename: task.asset.path,
        conflictAction: 'uniquify',
        saveAs: false,
      });
      this.active.set(id, task);
      // Cancelled while download() was in flight: its id was unknown to
      // cancel(), so it would otherwise run to completion.
      if (this.cancelled) chrome.downloads.cancel(id).catch(() => {});
      // Replay a terminal event that beat us to the registration.
      const early = this.earlyTerminal.get(id);
      if (early) {
        this.earlyTerminal.delete(id);
        this.handleChange(early);
      }
    } catch (err) {
      // download() rejects on bad filenames/URLs before any network activity.
      this.#fail(task, String(err?.message || err));
    } finally {
      this.starting -= 1;
      this.#pump();
    }
  }

  #fail(task, reason) {
    // Once cancelled, re-queueing strands the task in `pending` forever: #pump
    // refuses to start it, so `remaining` never reaches zero and the drain
    // promise never settles.
    if (this.cancelled) {
      this.failed += 1;
      return;
    }
    // Pinterest originals can be .png/.gif behind a .jpg thumbnail — try the
    // alternates before giving up on the asset.
    if (task.urlIndex < task.urls.length - 1) {
      task.urlIndex += 1;
      this.pending.unshift(task);
      return;
    }
    this.failed += 1;
    this.onItemDone(task.asset, false);
    if (this.errors.length < 100) {
      this.errors.push({ pinId: task.asset.pinId, path: task.asset.path, url: task.asset.url, reason });
    }
    this.onProgress(this.snapshot());
  }

  /** Wire up to chrome.downloads.onChanged deltas. */
  handleChange(delta) {
    const state = delta.state?.current;
    const task = this.active.get(delta.id);

    if (!task) {
      // Either someone else's download, or ours arriving before registration.
      // Park terminal deltas briefly; #begin replays whichever one is ours.
      if ((state === 'complete' || state === 'interrupted') && this.remaining > 0) {
        if (this.earlyTerminal.size >= EARLY_BUFFER_LIMIT) {
          this.earlyTerminal.delete(this.earlyTerminal.keys().next().value);
        }
        this.earlyTerminal.set(delta.id, delta);
      }
      return;
    }

    if (state === 'complete') {
      this.active.delete(delta.id);
      this.completed += 1;
      this.onItemDone(task.asset, true);
      this.sizeLookups += 1;
      chrome.downloads.search({ id: delta.id })
        .then(([item]) => { if (item?.fileSize > 0) this.bytes += item.fileSize; })
        .catch(() => {})
        .finally(() => { this.sizeLookups -= 1; this.#settleIfDone(); });
      this.onProgress(this.snapshot());
      this.#pump();
    } else if (state === 'interrupted') {
      this.active.delete(delta.id);
      const reason = delta.error?.current || 'interrupted';
      if (reason === 'USER_CANCELED' && this.cancelled) {
        this.#pump();
        return;
      }
      // Transient network faults deserve one more attempt on the same URL.
      const transient = /NETWORK|SERVER_FAILED|TIMED_OUT|TEMPORARY/i.test(reason);
      if (transient && task.tries < 2 && !this.cancelled) {
        task.tries += 1;
        this.pending.unshift(task);
      } else {
        this.#fail(task, reason);
      }
      this.#pump();
    }
  }

  snapshot() {
    return {
      completed: this.completed,
      failed: this.failed,
      remaining: this.remaining,
      total: this.total,
      bytes: this.bytes,
    };
  }
}
