// A scriptable stand-in for the Chrome extension APIs, for driving the REAL
// service worker through its message interface.
//
// A cache-busted re-import of the worker against the same `storage` object is a
// faithful stand-in for MV3 tearing the worker down and starting it again.

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const noop = () => {};
const mkEvent = () => {
  const ls = [];
  return {
    addListener: (f) => ls.push(f),
    removeListener: (f) => { const i = ls.indexOf(f); if (i >= 0) ls.splice(i, 1); },
    _fire: (...a) => ls.slice().forEach((f) => f(...a)),
    _ls: ls,
  };
};

// Pinterest content hashes are random across all 32 chars; mimic that so a
// fixture can never collide in the ledger.
export function fakeHash(n) {
  let h = (n * 2654435761) >>> 0, out = '';
  while (out.length < 32) { h = (h * 1664525 + 1013904223) >>> 0; out += h.toString(16).padStart(8, '0'); }
  return out.slice(0, 32);
}

export const mkPins = (n, offset = 0) => Array.from({ length: n }, (_, i) => ({
  id: `p${offset + i + 1}`,
  description: `Pin ${offset + i + 1}`,
  images: { orig: { url: `https://i.pinimg.com/originals/ab/cd/ef/${fakeHash(offset + i + 1)}.jpg`, width: 1200, height: 800 } },
}));

/** A pin that expands into `slots` carousel images. */
export const mkCarousel = (id, slots, seed = 1000) => ({
  id: `c${id}`,
  description: `Carousel ${id}`,
  carousel_data: { carousel_slots: Array.from({ length: slots }, (_, i) => ({
    images: { orig: { url: `https://i.pinimg.com/originals/ca/ro/us/${fakeHash(seed + id * 100 + i)}.jpg`, width: 800, height: 800 } },
  })) },
});

let loads = 0;   // module-wide: each import needs a unique URL, across harnesses too

export function createHarness() {
  const storage = {};
  const downloadsOnChanged = mkEvent();
  const runtimeOnMessage = mkEvent();

  const state = {
    downloads: [],               // { id, filename, url } in call order
    nextId: 1,
    // How each download ends: 'complete' | 'silent' (never reports) | 'fail:REASON'
    behavior: () => 'complete',
    finalState: new Map(),       // id -> 'complete' | 'interrupted' | 'in_progress'
    cancelledIds: [],
    crawlDelayMs: 0,
    pins: [],                    // what the default crawl emits
    ctx: { boardName: 'Moodboard' },
    // Optional (msg, emit) => void|Promise to script a crawl instead of `pins`.
    crawlScript: null,
    crawlPorts: [],
    connectedTabIds: [],         // tab ids the worker opened a crawl port to
    tabs: null,                  // optional [{ id, url, active }]; defaults to one Pinterest board tab
    messages: [],                // every chrome.runtime.sendMessage the worker made
    sidecars: [],                // { n, assets, csv, json } per build-sidecars call
    sidecarBuild: null,          // optional (msg, n) => response
    stitched: [],
  };

  const downloads = {
    onChanged: downloadsOnChanged,
    async download(opts) {
      const id = state.nextId++;
      state.downloads.push({ id, filename: opts.filename, url: opts.url });
      const how = state.behavior(opts, id);
      if (how === 'silent') { state.finalState.set(id, 'in_progress'); return id; }
      const failed = typeof how === 'string' && how.startsWith('fail:');
      state.finalState.set(id, failed ? 'interrupted' : 'complete');
      setTimeout(() => downloadsOnChanged._fire(failed
        ? { id, state: { current: 'interrupted' }, error: { current: how.slice(5) } }
        : { id, state: { current: 'complete' } }), 0);
      return id;
    },
    async cancel(id) {
      state.cancelledIds.push(id);
      state.finalState.set(id, 'interrupted');
      setTimeout(() => downloadsOnChanged._fire({ id, state: { current: 'interrupted' }, error: { current: 'USER_CANCELED' } }), 0);
    },
    async search({ id } = {}) {
      return [{ id, state: state.finalState.get(id) || 'in_progress', fileSize: 2048 }];
    },
  };

  function crawlPort() {
    const onMessage = mkEvent();
    const onDisconnect = mkEvent();
    const port = {
      onDisconnect, onMessage, disconnect: noop,
      cancelled: false,
      postMessage(msg) {
        if (msg?.type === 'plm:cancel-crawl') { port.cancelled = true; return; }
        if (msg?.type !== 'plm:crawl') return;
        const emit = {
          pins: (pins, ctx = state.ctx) => onMessage._fire({ type: 'plm:crawl-pins', jobId: msg.jobId, source: 'api', pins, ctx, collected: pins.length }),
          done: (extra = {}) => onMessage._fire({ type: 'plm:crawl-done', jobId: msg.jobId, collected: 0, ...extra }),
          error: (error) => onMessage._fire({ type: 'plm:crawl-error', jobId: msg.jobId, error }),
          progress: (text) => onMessage._fire({ type: 'plm:crawl-progress', jobId: msg.jobId, text }),
        };
        setTimeout(async () => {
          if (state.crawlScript) { await state.crawlScript(msg, emit, port); return; }
          emit.pins(state.pins);
          emit.done({ collected: state.pins.length });
        }, state.crawlDelayMs);
      },
    };
    state.crawlPorts.push(port);
    return port;
  }

  let sidecarCount = 0;
  globalThis.chrome = {
    runtime: {
      onMessage: runtimeOnMessage,
      onConnect: mkEvent(),
      onInstalled: mkEvent(),
      sendMessage: async (m) => {
        state.messages.push(m);
        if (m?.type === 'plm:stitch-hls') {
          state.stitched.push(m.url);
          return { ok: true, url: `blob:stitched-${state.stitched.length}`, container: 'ts', bytes: 4096, segments: 3 };
        }
        if (m?.type === 'plm:build-sidecars') {
          const n = ++sidecarCount;
          state.sidecars.push({ n, assets: m.assets, csv: m.csv, json: m.json, folder: m.folder });
          if (state.sidecarBuild) return state.sidecarBuild(m, n);
          return { ok: true, files: [{ name: 'pins.csv', url: `blob:meta-${n}` }] };
        }
        return { ok: true };
      },
      connect: () => ({ onDisconnect: mkEvent(), postMessage: noop, disconnect: noop }),
      getURL: (p) => `chrome-extension://test/${p}`,
      getPlatformInfo: async () => ({}),
      openOptionsPage: noop,
    },
    storage: { local: {
      get: async (keys) => {
        if (keys == null) return structuredClone(storage);
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) if (k in storage) out[k] = structuredClone(storage[k]);
        return out;
      },
      set: async (o) => { for (const [k, v] of Object.entries(o)) storage[k] = structuredClone(v); },
      remove: async (keys) => { for (const k of (Array.isArray(keys) ? keys : [keys])) delete storage[k]; },
    } },
    downloads,
    tabs: {
      query: async (q = {}) => {
        const all = state.tabs || [{ id: 7, url: 'https://www.pinterest.com/denver/moodboard/', active: true }];
        if (q.active) return all.filter((t) => t.active);
        if (q.url) return all.filter((t) => { try { return /(^|\.)pinterest\.com$/.test(new URL(t.url).hostname); } catch { return false; } });
        return all;
      },
      get: async (id) => (state.tabs || [{ id: 7, url: 'https://www.pinterest.com/denver/moodboard/' }]).find((t) => t.id === id) || { id, url: '' },
      create: async () => ({ id: 7 }),
      update: async () => {},
      sendMessage: async () => ({ ok: true, isAuth: true, username: 'denver' }),
      onUpdated: mkEvent(),
      connect: (tabId) => { state.connectedTabIds.push(tabId); return crawlPort(); },
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    alarms: { create: noop, onAlarm: mkEvent() },
    offscreen: { hasDocument: async () => false, createDocument: async () => {}, closeDocument: async () => {} },
    scripting: { executeScript: async () => [] },
  };

  // Probes (HEAD) for verify-flagged assets: pretend every URL exists.
  globalThis.fetch = async () => ({ ok: true, status: 200 });

  /** Send a message to the worker and await its reply. */
  function send(msg) {
    return new Promise((resolve) => {
      let replied = false;
      const sendResponse = (r) => { replied = true; resolve(r); };
      for (const l of runtimeOnMessage._ls) {
        if (l(msg, {}, sendResponse) === true) return;   // async responder owns it
      }
      if (!replied) resolve(undefined);
    });
  }

  /** (Re)start the worker: a fresh module instance against the same storage. */
  async function loadWorker() {
    runtimeOnMessage._ls.length = 0;
    downloadsOnChanged._ls.length = 0;
    await import(`../src/background/service-worker.js?v=h${++loads}`);
    await sleep(10);
  }

  const BOARD = 'https://www.pinterest.com/denver/moodboard/';
  const start = (extra = {}) => send({ type: 'plm:start-job', url: BOARD, tabId: 7, ...extra });
  const setSettings = (patch) => { storage.settings = { ...(storage.settings || {}), ...patch }; };

  return { storage, state, send, start, loadWorker, setSettings, sleep, BOARD, fire: downloadsOnChanged._fire };
}

/** Tiny assertion helper shared by the scenario files. */
export function makeChecker() {
  let pass = 0, fail = 0;
  const ok = (c, n, e = '') => {
    if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); }
  };
  const done = () => { console.log(`\n${pass} passed, ${fail} failed\n`); process.exit(fail ? 1 : 0); };
  return { ok, done };
}
