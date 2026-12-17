// End-to-end exercise of the real service worker through its message interface:
// start a job, crawl via a faked content-script port, download via a faked
// chrome.downloads, then simulate a worker restart and resume.
//
// A fresh module instance (cache-busted import) against the same storage is a
// faithful stand-in for MV3 tearing the worker down mid-run.

let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- chrome stub
const storage = {};
const noop = () => {};
const mkEvent = () => { const ls = []; return { addListener: (f) => ls.push(f), removeListener: (f) => { const i = ls.indexOf(f); if (i >= 0) ls.splice(i, 1); }, _fire: (...a) => ls.slice().forEach((f) => f(...a)), _ls: ls }; };

const downloadsOnChanged = mkEvent();
const runtimeOnMessage = mkEvent();

const state = {
  downloaded: [],          // every filename chrome was asked to save
  failIds: new Set(),      // ids to report as interrupted
  stallAfter: Infinity,    // stop completing downloads after this many (simulates a crash)
  crawlDelayMs: 0,         // latency of the faked crawl, so cancel can land mid-flight
  stitched: [],            // HLS playlist URLs handed to the offscreen stitcher
  failBlobDownloads: false,// report blob (stitched HLS) downloads as interrupted
  urls: [],                // every URL chrome.downloads was asked to fetch
  nextId: 1,
};

globalThis.chrome = {
  runtime: {
    onMessage: runtimeOnMessage,
    onConnect: mkEvent(),
    onInstalled: mkEvent(),
    sendMessage: async (m) => {
      if (m?.type === 'plm:stitch-hls') {
        state.stitched.push(m.url);
        return { ok: true, url: `blob:stitched-${state.stitched.length}`, container: 'ts', bytes: 4096, segments: 3 };
      }
      return { ok: true, files: [] };
    },
    connect: () => ({ onDisconnect: mkEvent(), postMessage: noop, disconnect: noop }),
    getURL: (p) => `chrome-extension://test/${p}`,
    getPlatformInfo: async () => ({}),
    openOptionsPage: noop,
  },
  storage: { local: {
    get: async (keys) => {
      if (keys == null) return { ...storage };
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) if (k in storage) out[k] = structuredClone(storage[k]);
      return out;
    },
    set: async (o) => { for (const [k, v] of Object.entries(o)) storage[k] = structuredClone(v); },
    remove: async (keys) => { for (const k of (Array.isArray(keys) ? keys : [keys])) delete storage[k]; },
  } },
  downloads: {
    onChanged: downloadsOnChanged,
    async download({ filename, url }) {
      const id = state.nextId++;
      state.downloaded.push(filename);
      state.urls.push(url);
      if (state.downloaded.length > state.stallAfter) return id;   // never reports
      if (state.failBlobDownloads && String(url).startsWith('blob:')) {
        setTimeout(() => downloadsOnChanged._fire({ id, state: { current: 'interrupted' }, error: { current: 'FILE_FAILED' } }), 0);
        return id;
      }
      setTimeout(() => downloadsOnChanged._fire(
        state.failIds.has(id)
          ? { id, state: { current: 'interrupted' }, error: { current: 'SERVER_BAD_CONTENT' } }
          : { id, state: { current: 'complete' } },
      ), 0);
      return id;
    },
    async search() { return [{ state: 'in_progress', fileSize: 2048 }]; },
    async cancel() {},
  },
  tabs: {
    query: async () => [{ id: 7, url: 'https://www.pinterest.com/denver/moodboard/' }],
    get: async () => ({ id: 7, url: 'https://www.pinterest.com/denver/moodboard/' }),
    create: async () => ({ id: 7 }),
    update: async () => {},
    sendMessage: async () => ({ ok: true, isAuth: true, username: 'denver' }),
    onUpdated: mkEvent(),
    connect: () => fakeCrawlPort(),
  },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  alarms: { create: noop, onAlarm: mkEvent() },
  offscreen: { hasDocument: async () => false, createDocument: async () => {}, closeDocument: async () => {} },
  scripting: { executeScript: async () => [] },
};

// A content-script port that answers a CRAWL request with a fixed board.
let crawlPins = [];
function fakeCrawlPort() {
  const onMessage = mkEvent();
  const port = {
    onDisconnect: mkEvent(),
    onMessage,
    postMessage(msg) {
      if (msg?.type !== 'plm:crawl') return;
      setTimeout(() => {
        onMessage._fire({ type: 'plm:crawl-pins', jobId: msg.jobId, source: 'api', pins: crawlPins, ctx: { boardName: 'Moodboard' }, collected: crawlPins.length });
        onMessage._fire({ type: 'plm:crawl-done', jobId: msg.jobId, collected: crawlPins.length });
      }, state.crawlDelayMs || 0);
    },
    disconnect: noop,
  };
  return port;
}

// Pinterest content hashes are random across all 32 chars; mimic that so the
// fixture cannot accidentally collide.
function fakeHash(n) {
  let h = (n * 2654435761) >>> 0, out = '';
  while (out.length < 32) { h = (h * 1664525 + 1013904223) >>> 0; out += h.toString(16).padStart(8, '0'); }
  return out.slice(0, 32);
}
const mkPins = (n) => Array.from({ length: n }, (_, i) => ({
  id: `p${i + 1}`,
  description: `Pin ${i + 1}`,
  images: { orig: { url: `https://i.pinimg.com/originals/ab/cd/ef/${fakeHash(i + 1)}.jpg`, width: 1200, height: 800 } },
}));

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

async function loadWorker(tag) {
  runtimeOnMessage._ls.length = 0;
  downloadsOnChanged._ls.length = 0;
  await import(`../src/background/service-worker.js?v=${tag}`);
  await sleep(10);
}

// ------------------------------------------------------------------ scenarios
console.log('\n-- full run: crawl, download, record --');
crawlPins = mkPins(12);
await loadWorker('a');
let res = await send({ type: 'plm:start-job', url: 'https://www.pinterest.com/denver/moodboard/', tabId: 7 });
await sleep(80);
ok(res?.ok, 'start-job accepted', JSON.stringify(res?.error || ''));
ok(res?.job?.status === 'done', `job completed (got ${res?.job?.status})`, res?.job?.statusText);
ok(res?.job?.totals?.completed === 12, '12 files saved', String(res?.job?.totals?.completed));
ok(state.downloaded.length === 12, 'chrome.downloads called 12 times', String(state.downloaded.length));
ok(state.downloaded.every((f) => f.startsWith('PLM Pinterest/Moodboard/')), 'board folder applied');
ok(Object.keys(storage.downloadLedger || {}).length === 12, 'ledger recorded 12 completions',
   String(Object.keys(storage.downloadLedger || {}).length));

console.log('\n-- re-running with skipExisting: nothing new --');
storage.settings = { ...(storage.settings || {}), skipExisting: true };
state.downloaded = [];
await loadWorker('b');
res = await send({ type: 'plm:start-job', url: 'https://www.pinterest.com/denver/moodboard/', tabId: 7 });
await sleep(80);
ok(state.downloaded.length === 0, 'already-saved files are not downloaded again', String(state.downloaded.length));
ok(res?.job?.totals?.skipped === 12, 'reports 12 skipped', String(res?.job?.totals?.skipped));
ok(/downloaded before/i.test(res?.job?.statusText || ''), 'says so plainly', res?.job?.statusText);

console.log('\n-- board grows: only the new pins download --');
crawlPins = mkPins(20);                 // 12 known + 8 new
state.downloaded = [];
await loadWorker('c');
res = await send({ type: 'plm:start-job', url: 'https://www.pinterest.com/denver/moodboard/', tabId: 7 });
await sleep(120);
ok(state.downloaded.length === 8, 'only the 8 new pins are fetched', String(state.downloaded.length));
ok(res?.job?.totals?.skipped === 12, '12 skipped, 8 downloaded', JSON.stringify(res?.job?.totals));

console.log('\n-- crash mid-run, then resume --');
delete storage.downloadLedger;
storage.settings = { ...(storage.settings || {}), skipExisting: false };
crawlPins = mkPins(20);
state.downloaded = [];
state.stallAfter = 6;                   // first 6 complete, the rest never report
await loadWorker('d');
send({ type: 'plm:start-job', url: 'https://www.pinterest.com/denver/moodboard/', tabId: 7 });
await sleep(400);                       // past the progress write throttle (150ms)
// Resume reads THIS JOB's own completion record, not the cross-run ledger.
const { Bitset } = await import('../src/common/bitset.js');
const recorded = Bitset.fromBase64(storage.jobProgress?.done, 20).count();
ok(recorded === 6, "the job's own record durably holds the 6 that landed before the stall", String(recorded));
ok(storage.jobAssets?.runAssets?.length === 20, 'dispatch list persisted up front for resume',
   String(storage.jobAssets?.runAssets?.length));

// Worker restarts: fresh module, same storage.
state.stallAfter = Infinity;
state.downloaded = [];
await loadWorker('e');
const restored = await send({ type: 'plm:get-job' });
ok(restored?.job?.status === 'interrupted', 'restart marks the job resumable, not failed', restored?.job?.status);

res = await send({ type: 'plm:resume-job' });
await sleep(120);
ok(state.downloaded.length === 14, 'resume fetches only the 14 outstanding files', String(state.downloaded.length));
ok(res?.job?.totals?.completed === 20, 'final count covers the whole board', String(res?.job?.totals?.completed));
ok(res?.job?.status === 'done', 'job finishes', res?.job?.status);

console.log('\n-- resuming an already-complete job is a no-op --');
state.downloaded = [];
await loadWorker('f');
res = await send({ type: 'plm:resume-job' });
await sleep(50);
ok(state.downloaded.length === 0, 'nothing re-downloaded', String(state.downloaded.length));
ok(/already complete/i.test(res?.job?.statusText || ''), 'says it is already complete', res?.job?.statusText);

console.log('\n-- HLS videos are stitched, not saved as playlist text --');
delete storage.downloadLedger;
delete storage.job; delete storage.jobAssets;
storage.settings = { ...(storage.settings || {}), skipExisting: false, skipHlsOnlyVideos: false };
crawlPins = [
  ...mkPins(3),
  { id: 'v1', description: 'HLS only',
    videos: { video_list: { V_HLSV4: { url: 'https://v1.pinimg.com/videos/mc/hls/aa/bb/cc/deadbeefdeadbeefdeadbeefdeadbeef.m3u8', width: 720, height: 1080 } } } },
];
state.downloaded = []; state.urls = []; state.stitched = [];
await loadWorker('g');
res = await send({ type: 'plm:start-job', url: 'https://www.pinterest.com/denver/moodboard/', tabId: 7 });
await sleep(150);
ok(state.stitched.length === 1, 'the HLS playlist went to the stitcher', String(state.stitched.length));
ok(state.stitched[0].endsWith('.m3u8'), 'stitcher received the playlist URL');
ok(!state.urls.some((u) => String(u).endsWith('.m3u8')),
   'no .m3u8 was ever handed to chrome.downloads', JSON.stringify(state.urls.filter((u) => String(u).endsWith('.m3u8'))));
ok(state.urls.some((u) => String(u).startsWith('blob:stitched-')), 'the stitched blob was downloaded instead');
const tsFile = state.downloaded.find((f) => f.endsWith('.ts'));
ok(!!tsFile, 'saved with a .ts extension', JSON.stringify(state.downloaded));
ok(res?.job?.totals?.completed === 4, '3 images + 1 stitched video', String(res?.job?.totals?.completed));

console.log('\n-- a failed HLS download must NOT be counted or remembered --');
delete storage.downloadLedger; delete storage.job; delete storage.jobAssets;
crawlPins = [
  { id: 'v1', description: 'HLS only',
    videos: { video_list: { V_HLSV4: { url: 'https://v1.pinimg.com/videos/mc/hls/aa/bb/cc/cafebabecafebabecafebabecafebabe.m3u8', width: 720, height: 1080 } } } },
];
state.downloaded = []; state.urls = []; state.stitched = [];
state.failBlobDownloads = true;
await loadWorker('h');
res = await send({ type: 'plm:start-job', url: 'https://www.pinterest.com/denver/moodboard/', tabId: 7 });
await sleep(150);
ok(res?.job?.totals?.completed === 0, 'interrupted stitch is not counted as saved', String(res?.job?.totals?.completed));
ok((res?.job?.errors || []).length === 1, 'it is reported as an error', JSON.stringify(res?.job?.errors));
ok(Object.keys(storage.downloadLedger || {}).length === 0,
   'and is NOT written to the ledger, so resume will retry it',
   JSON.stringify(Object.keys(storage.downloadLedger || {})));
state.failBlobDownloads = false;

console.log('\n-- cancelling during the crawl must not download anything --');
delete storage.downloadLedger; delete storage.job; delete storage.jobAssets;
crawlPins = mkPins(10);
state.downloaded = [];
await loadWorker('i');
state.crawlDelayMs = 60;
const startPromise = send({ type: 'plm:start-job', url: 'https://www.pinterest.com/denver/moodboard/', tabId: 7 });
await sleep(20);                            // crawl is genuinely in flight
await send({ type: 'plm:cancel-job' });
const cancelled = await startPromise;
await sleep(120);
ok(state.downloaded.length === 0, 'no files were written after cancel', String(state.downloaded.length));
ok(cancelled?.job?.status === 'cancelled', 'job stays cancelled', cancelled?.job?.status);
state.crawlDelayMs = 0;

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
