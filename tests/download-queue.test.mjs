// Download queue behaviour under adverse chrome.downloads timing.
// Regression cover for two hangs: a terminal event arriving before the task is
// registered, and a terminal event never arriving at all.
import { DownloadQueue } from '../src/background/download-queue.js';

// --- chrome.downloads mock -------------------------------------------------
function makeChrome({ onDownload }) {
  const listeners = [];
  let nextId = 1;
  const api = {
    downloads: {
      async download(opts) {
        const id = nextId++;
        const act = onDownload(opts, id);              // 'complete' | 'interrupted:<reason>' | 'reject' | 'silent' | 'early'
        if (act === 'reject') throw new Error('bad filename');
        if (act === 'early') {
          // Completion event dispatched BEFORE download() resolves.
          api._fire({ id, state: { current: 'complete' } });
          return id;
        }
        if (act && act !== 'silent') {
          setTimeout(() => {
            if (act === 'complete') api._fire({ id, state: { current: 'complete' } });
            else api._fire({ id, state: { current: 'interrupted' }, error: { current: act.split(':')[1] } });
          }, 0);
        }
        return id;
      },
      async cancel(id) { setTimeout(() => api._fire({ id, state:{current:'interrupted'}, error:{current:'USER_CANCELED'} }), 0); },
      async search({ id }) { return [{ state: api._searchState || 'in_progress', fileSize: 1000, id }]; },
      onChanged: { addListener: (f) => listeners.push(f) },
    },
    _fire(delta) { listeners.forEach((f) => f(delta)); },
  };
  return api;
}

const assets = (n, alts = []) => Array.from({ length: n }, (_, i) => ({
  pinId: String(i), path: `f/${i}.jpg`, url: `https://i.pinimg.com/originals/aa/bb/cc/${i}.jpg`, altUrls: alts,
}));

const withTimeout = (p, ms, label) => Promise.race([
  p, new Promise((_, rej) => setTimeout(() => rej(new Error(`HANG: ${label} never settled`)), ms)),
]);

let pass = 0, fail = 0;
const ok = (c, n, e='') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };

async function scenario(name, chromeMock, items, run) {
  globalThis.chrome = chromeMock;
  const q = new DownloadQueue({ concurrency: 3, watchdogMs: 120 });
  chromeMock.downloads.onChanged.addListener((d) => q.handleChange(d));
  q.add(items);
  return run(q);
}

console.log('\n-- 1. happy path: all downloads complete --');
{
  const c = makeChrome({ onDownload: () => 'complete' });
  try {
    const r = await scenario('happy', c, assets(10), (q) => withTimeout(q.start(), 1500, 'happy path'));
    ok(r.completed === 10 && r.failed === 0, '10 completed, 0 failed', JSON.stringify(r));
  } catch (e) { ok(false, '10 completed, 0 failed', e.message); }
}

console.log('\n-- 2. alt-URL fallback rescues a 404 --');
{
  let first = true;
  const c = makeChrome({ onDownload: (o) => {
    if (o.url.endsWith('.jpg') && first) { first = false; return 'interrupted:SERVER_BAD_CONTENT'; }
    return 'complete';
  }});
  try {
    const r = await scenario('alt', c, assets(3, ['https://i.pinimg.com/originals/aa/bb/cc/alt.png']), (q) => withTimeout(q.start(), 1500, 'alt-url'));
    ok(r.completed === 3 && r.failed === 0, 'failure retried on the alternate URL', JSON.stringify(r));
  } catch (e) { ok(false, 'alt-url fallback', e.message); }
}

console.log('\n-- 3. RACE: completion event fires before download() resolves --');
{
  const c = makeChrome({ onDownload: () => 'early' });
  try {
    const r = await scenario('race', c, assets(4), (q) => withTimeout(q.start(), 1200, 'early-completion race'));
    ok(r.completed === 4, 'queue still drains when the event beats registration', JSON.stringify(r));
  } catch (e) { ok(false, 'queue drains despite the race', e.message); }
}

console.log('\n-- 4. cancel mid-flight settles --');
{
  const c = makeChrome({ onDownload: () => 'silent' });   // nothing completes on its own
  try {
    const r = await scenario('cancel', c, assets(10), async (q) => {
      const p = q.start();
      setTimeout(() => q.cancel(), 20);
      return withTimeout(p, 1500, 'cancel');
    });
    ok(true, 'cancel settles the drain promise', JSON.stringify(r));
  } catch (e) { ok(false, 'cancel settles the drain promise', e.message); }
}

console.log('\n-- 5. terminal event dropped: watchdog must reconcile --');
{
  // Chrome finished the download but the onChanged event never reached us.
  const c = makeChrome({ onDownload: () => 'silent' });
  c._searchState = 'complete';
  try {
    const r = await scenario('dropped', c, assets(4), (q) => withTimeout(q.start(), 2000, 'dropped event'));
    ok(r.completed === 4, 'watchdog recovers downloads whose event was lost', JSON.stringify(r));
  } catch (e) { ok(false, 'watchdog recovers downloads whose event was lost', e.message); }
}

console.log('\n-- 6. a genuinely in-progress download is NOT killed early --');
{
  const c = makeChrome({ onDownload: () => 'silent' });
  c._searchState = 'in_progress';
  let settled = false;
  const q = (() => { globalThis.chrome = c; const x = new DownloadQueue({ concurrency: 3, watchdogMs: 120 });
    c.downloads.onChanged.addListener((d) => x.handleChange(d)); x.add(assets(2)); return x; })();
  q.start().then(() => { settled = true; });
  await new Promise((r) => setTimeout(r, 600));
  ok(!settled, 'in-progress downloads keep the job open (no false completion)');
  q.cancel();
}

console.log('\n-- 7. cancel while a download is failing non-transiently --');
{
  // Regression: #fail used to re-queue the task's alternate URL even after
  // cancel(), stranding it in `pending` so the drain promise never settled.
  const c = makeChrome({ onDownload: () => 'silent' });
  c._searchState = 'in_progress';
  globalThis.chrome = c;
  const q = new DownloadQueue({ concurrency: 2, watchdogMs: 0 });
  c.downloads.onChanged.addListener((d) => q.handleChange(d));
  q.add([{ pinId: '1', path: 'a.jpg', url: 'https://i.pinimg.com/originals/a/b/c/a.jpg', altUrls: ['https://i.pinimg.com/originals/a/b/c/a.png', 'https://i.pinimg.com/originals/a/b/c/a.gif'] }]);
  const p = q.start();
  await new Promise((r) => setTimeout(r, 10));
  q.cancel();
  c._fire({ id: 1, state: { current: 'interrupted' }, error: { current: 'SERVER_FORBIDDEN' } });
  try {
    await withTimeout(p, 600, 'drain after cancel');
    ok(true, 'drain settles even when a failure lands after cancel');
  } catch (e) { ok(false, 'drain settles even when a failure lands after cancel', e.message); }
}

console.log('\n-- 8. probing picks the first URL that exists and fixes the extension --');
{
  const { syncExtension } = await import('../src/background/download-queue.js');
  const asked = [];
  const c = makeChrome({ onDownload: (o) => { asked.push(o); return 'complete'; } });
  globalThis.chrome = c;
  const exists = new Set(['https://i.pinimg.com/originals/a/b/c/h.png']);
  const q = new DownloadQueue({ concurrency: 1, watchdogMs: 0, probe: async (u) => exists.has(u) });
  c.downloads.onChanged.addListener((d) => q.handleChange(d));
  q.add([{ pinId: '1', path: 'B/001. Logo.jpg', ext: 'jpg', verify: true,
    url: 'https://i.pinimg.com/originals/a/b/c/h.jpg',
    altUrls: ['https://i.pinimg.com/originals/a/b/c/h.png', 'https://i.pinimg.com/1200x/a/b/c/h.jpg'] },
  { pinId: '2', path: 'B/002. Plain.jpg', ext: 'jpg',   // not flagged: never probed
    url: 'https://i.pinimg.com/originals/x/y/z/p.jpg', altUrls: ['https://i.pinimg.com/originals/x/y/z/p.png'] }]);
  await withTimeout(q.start(), 1500, 'probe');
  ok(asked[0]?.url === 'https://i.pinimg.com/originals/a/b/c/h.png', 'downloads the PNG original that exists', asked[0]?.url);
  ok(asked[0]?.filename === 'B/001. Logo.png', 'saved with .png, not .jpg', asked[0]?.filename);
  ok(asked[1]?.url === 'https://i.pinimg.com/originals/x/y/z/p.jpg', 'unflagged assets are not probed');
  const a = { ext: 'jpg', path: 'X/1. A.jpg' };
  syncExtension(a, 'https://i.pinimg.com/1200x/a/b/c/h.jpg');
  ok(a.path === 'X/1. A.jpg', 'same extension leaves the path alone');
}

console.log('\n-- 9. cancel while a URL probe is outstanding must not start the download --');
{
  // Regression: the queue counted a probing task as `starting`, but cancel()
  // only visits registered download ids. When the probe resolved, #begin went
  // on to call chrome.downloads.download() — a cancelled queue started a file.
  const asked = [];
  const c = makeChrome({ onDownload: (o) => { asked.push(o.url); return 'complete'; } });
  globalThis.chrome = c;
  let release;
  const gate = new Promise((r) => { release = r; });
  const q = new DownloadQueue({ concurrency: 1, watchdogMs: 0, probe: async () => { await gate; return true; } });
  c.downloads.onChanged.addListener((d) => q.handleChange(d));
  q.add([{ pinId: '1', path: 'B/001. A.jpg', ext: 'jpg', verify: true,
    url: 'https://i.pinimg.com/originals/a/b/c/a.jpg', altUrls: [] }]);
  const p = q.start();
  await new Promise((r) => setTimeout(r, 15));     // task is now waiting on the probe
  q.cancel();
  release();                                       // probe answers AFTER the cancel
  let r;
  try { r = await withTimeout(p, 800, 'drain after cancel-during-probe'); } catch (e) { r = { hang: e.message }; }
  ok(!r.hang, 'the queue still drains', r.hang);
  ok(asked.length === 0, 'no download is started after cancel', JSON.stringify(asked));
  ok(!r.hang && r.completed === 0, 'nothing is counted as completed', JSON.stringify(r));
}

console.log('\n-- 10. a download that registers after cancel is cancelled straight away --');
{
  const cancelled = [];
  const ls = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  globalThis.chrome = { downloads: {
    onChanged: { addListener: (f) => ls.push(f) },
    async download() { await gate; return 77; },      // resolves only after cancel()
    async cancel(id) { cancelled.push(id); setTimeout(() => ls.forEach((f) => f({ id, state: { current: 'interrupted' }, error: { current: 'USER_CANCELED' } })), 0); },
    async search() { return [{ state: 'in_progress' }]; },
  } };
  const q = new DownloadQueue({ concurrency: 1, watchdogMs: 0 });
  ls.push((d) => q.handleChange(d));
  q.add([{ pinId: '1', path: 'B/001. A.jpg', ext: 'jpg', url: 'https://i.pinimg.com/originals/a/b/c/a.jpg', altUrls: [] }]);
  const p = q.start();
  await new Promise((r) => setTimeout(r, 15));
  q.cancel();                                       // download() is mid-flight, id unknown yet
  release();
  let r;
  try { r = await withTimeout(p, 800, 'drain'); } catch (e) { r = { hang: e.message }; }
  ok(!r.hang, 'drains', r.hang);
  ok(cancelled.includes(77), 'the late-registered download id is cancelled', JSON.stringify(cancelled));
}

console.log(`\n${pass} passed, ${fail} failed\n`);

process.exit(fail ? 1 : 0);
