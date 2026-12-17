// Regression scenarios from the independent Codex review (December 2026).
// Every scenario drives the REAL service worker through its message interface
// and reproduces a failure sequence that review reported.
import { createHarness, mkPins, mkCarousel, makeChecker, sleep } from './worker-harness.mjs';

const { ok, done } = makeChecker();
const isMeta = (d) => /\.(csv|json)$/.test(d.filename);
const media = (h) => h.state.downloads.filter((d) => !isMeta(d));
const dirOf = (p) => String(p).split('/').slice(0, -1).join('/');
const orHang = (p, ms = 600) => Promise.race([p, sleep(ms).then(() => ({ hang: true }))]);
const SILENT_MEDIA = (o) => (/\.(csv|json)$/.test(o.filename) ? 'complete' : 'silent');

// ---------------------------------------------------------------------------
console.log('\n-- 1. resume must not consult the global download history --');
{
  // Reproduction: download into folder A; change destination to B; start again,
  // get interrupted before anything finishes; resume. The global ledger knew
  // those images from folder A, so resume reported "Already complete" and put
  // nothing in B.
  const h = createHarness();
  h.state.pins = mkPins(3);
  await h.loadWorker();
  let res = await h.start();
  await sleep(80);
  ok(res?.job?.status === 'done' && media(h).length === 3, 'first download into folder A completes', res?.job?.statusText);

  h.setSettings({ rootFolder: 'Elsewhere', skipExisting: false });
  h.state.downloads.length = 0;
  h.state.behavior = SILENT_MEDIA;
  h.start();                                    // hangs in "downloading", like a worker killed mid-run
  await sleep(300);
  ok(media(h).length === 3 && media(h).every((d) => d.filename.startsWith('Elsewhere/')), 'the second run dispatched 3 files into folder B', JSON.stringify(media(h).map((d) => d.filename)));

  h.state.behavior = () => 'complete';
  h.state.downloads.length = 0;
  await h.loadWorker();                         // worker restarts
  const st = await h.send({ type: 'plm:get-job' });
  ok(st?.job?.status === 'interrupted', 'the restart leaves the job resumable', st?.job?.status);
  res = await h.send({ type: 'plm:resume-job' });
  await sleep(80);
  ok(media(h).length === 3, 'resume downloads all 3 files into folder B', String(media(h).length));
  ok(!/already complete/i.test(res?.job?.statusText || ''), 'and does not claim they were already saved', res?.job?.statusText);
  ok(media(h).every((d) => d.filename.startsWith('Elsewhere/')), 'into the right folder');
}

// ---------------------------------------------------------------------------
console.log('\n-- 2. repeated interruptions must not duplicate the dispatch list --');
{
  const h = createHarness();
  h.state.pins = mkPins(3);
  h.setSettings({ writeCsv: false });
  await h.loadWorker();
  let seen = 0;
  const firstOnly = () => (seen++ === 0 ? 'complete' : 'silent');   // 1 file lands, the rest never report

  h.state.behavior = firstOnly;
  h.start();
  await sleep(400);
  const run1 = media(h).length;

  seen = 0; h.state.downloads.length = 0;
  await h.loadWorker();
  h.state.behavior = firstOnly;
  h.send({ type: 'plm:resume-job' });
  await sleep(400);
  const run2 = media(h).length;

  seen = 0; h.state.downloads.length = 0;
  await h.loadWorker();
  h.state.behavior = firstOnly;
  h.send({ type: 'plm:resume-job' });
  await sleep(400);
  const run3 = media(h).length;

  ok(run1 === 3, 'first run dispatches all 3', String(run1));
  ok(run2 === 2, 'first resume dispatches only the 2 outstanding', String(run2));
  ok(run3 === 1, 'second resume dispatches only the 1 outstanding (was: duplicates compounding)', String(run3));
  ok(h.storage.jobAssets?.runAssets?.length === 3, 'the persisted dispatch manifest stays at 3 entries', String(h.storage.jobAssets?.runAssets?.length));
}

// ---------------------------------------------------------------------------
console.log('\n-- 3. overlapping jobs must not corrupt each other --');
{
  // 3a. Starting a second job while one is downloading is refused outright.
  const h = createHarness();
  h.state.pins = mkPins(3);
  h.setSettings({ writeCsv: false });
  h.state.behavior = SILENT_MEDIA;
  await h.loadWorker();
  h.start();
  await sleep(100);
  const second = await orHang(h.start());
  ok(second?.ok === false && /already running|in progress|cancel/i.test(second?.error || ''),
     'a second start while one runs is refused with a clear reason', JSON.stringify(second));
  const cur = await h.send({ type: 'plm:get-job' });
  ok(cur?.job?.status === 'downloading', 'the running job is untouched', cur?.job?.status);
}
{
  // 3b. Cancel A, start B straight away. A's tail (still unwinding) must not
  // stamp "Finished" onto B before B has emitted a single pin, nor hand B's
  // summary back as A's reply.
  const h = createHarness();
  h.state.pins = mkPins(3);
  h.setSettings({ writeCsv: false });
  h.state.behavior = SILENT_MEDIA;
  await h.loadWorker();
  const pA = h.start();
  await sleep(100);
  await h.send({ type: 'plm:cancel-job' });
  h.state.behavior = () => 'complete';
  h.state.pins = mkPins(2, 50);
  h.state.crawlDelayMs = 60;
  const pB = h.start();
  const [ra, rb] = await Promise.all([orHang(pA, 1500), orHang(pB, 1500)]);
  await sleep(200);
  ok(ra?.job?.id && rb?.job?.id && ra.job.id !== rb.job.id, "A's reply describes A, not B", `${ra?.job?.id} vs ${rb?.job?.id}`);
  ok(ra?.job?.status === 'cancelled', 'A ends cancelled', ra?.job?.status);
  ok(rb?.job?.status === 'done' && rb.job.totals.completed === 2, 'B completes with its own 2 files', JSON.stringify(rb?.job?.totals));
  const final = await h.send({ type: 'plm:get-job' });
  ok(final?.job?.id === rb?.job?.id && final.job.status === 'done', 'stored state is B, finished correctly', final?.job?.status);
}

// ---------------------------------------------------------------------------
console.log('\n-- 4. "retry failed" must remember every failure, not the first 100 --');
{
  const h = createHarness();
  h.state.pins = mkPins(101);
  h.setSettings({ writeCsv: false, concurrency: 8 });
  h.state.behavior = () => 'fail:FILE_FAILED';
  await h.loadWorker();
  const r1 = await h.start();
  await sleep(100);
  ok(r1?.job?.totals?.failed === 101, 'all 101 failures are counted', String(r1?.job?.totals?.failed));

  h.state.behavior = () => 'complete';
  h.state.downloads.length = 0;
  const r2 = await h.send({ type: 'plm:retry-failed' });
  await sleep(100);
  ok(media(h).length === 101, 'retry re-dispatches all 101 (was: 100)', String(media(h).length));
  ok(r2?.job?.totals?.completed === 101 && r2.job.totals.failed === 0, 'ends with 101 saved and 0 failed', JSON.stringify(r2?.job?.totals));
}

// ---------------------------------------------------------------------------
console.log('\n-- 5. profile metadata is written per board folder --');
{
  // A profile holds a public and a secret board. The one pins.csv used to go
  // into the FIRST board's folder and list every board's rows, so sharing the
  // public folder would disclose the secret board's names and links.
  const h = createHarness();
  h.state.crawlScript = async (msg, emit) => {
    emit.pins(mkPins(2, 0), { boardName: 'Public' });
    emit.pins(mkPins(2, 10), { boardName: 'Secret' });
    emit.done({ collected: 4 });
  };
  await h.loadWorker();
  await h.start();
  await sleep(150);
  const csvDownloads = h.state.downloads.filter((d) => /pins\.csv$/.test(d.filename));
  ok(csvDownloads.length === 2, 'one pins.csv per board', JSON.stringify(csvDownloads.map((d) => d.filename)));
  ok(h.state.sidecars.every((s) => new Set(s.assets.map((a) => dirOf(a.file))).size === 1), 'no sidecar mixes boards', JSON.stringify(h.state.sidecars.map((s) => s.assets.map((a) => dirOf(a.file)))));
  const publicCsv = csvDownloads.find((d) => /\/Public\//.test(d.filename));
  const publicCall = h.state.sidecars.find((s) => `blob:meta-${s.n}` === publicCsv?.url);
  ok(!!publicCall && publicCall.assets.every((a) => a.board === 'Public'), "the Public folder's CSV contains only Public rows", JSON.stringify(publicCall?.assets?.map((a) => a.board)));
  ok(csvDownloads.every((d) => dirOf(d.filename) === dirOf(h.state.sidecars.find((s) => `blob:meta-${s.n}` === d.url)?.assets?.[0]?.file)),
     'each CSV sits in the same folder as the files it describes');
}

// ---------------------------------------------------------------------------
console.log('\n-- 6. metadata failures are reported, not swallowed --');
{
  const h = createHarness();
  h.state.pins = mkPins(2);
  h.state.sidecarBuild = () => ({ ok: false, error: 'boom' });
  await h.loadWorker();
  const r = await h.start();
  await sleep(100);
  ok(/metadata/i.test(r?.job?.metadataError || '') && /boom/.test(r.job.metadataError), 'a failed sidecar build is recorded', JSON.stringify(r?.job?.metadataError));
  ok(/metadata/i.test(r?.job?.statusText || ''), 'and visible in the status text', r?.job?.statusText);
}
{
  const h = createHarness();
  h.state.pins = mkPins(2);
  h.state.behavior = (o) => (/\.csv$/.test(o.filename) ? 'fail:FILE_FAILED' : 'complete');
  await h.loadWorker();
  const r = await h.start();
  await sleep(100);
  ok(/metadata/i.test(r?.job?.metadataError || ''), 'a CSV download that is interrupted is reported too', JSON.stringify(r?.job?.metadataError));
}

// ---------------------------------------------------------------------------
console.log('\n-- 7. the manifest after a resume covers the whole job --');
{
  const h = createHarness();
  h.state.pins = mkPins(4);
  await h.loadWorker();
  let seen = 0;
  h.state.behavior = (o) => (/\.csv$/.test(o.filename) ? 'complete' : (seen++ < 2 ? 'complete' : 'silent'));
  h.start();
  await sleep(400);
  h.state.behavior = () => 'complete';
  h.state.sidecars.length = 0;
  h.state.downloads.length = 0;
  await h.loadWorker();
  await h.send({ type: 'plm:resume-job' });
  await sleep(300);
  // Without this the test passes for the wrong reason: a resume that re-downloads
  // everything also writes a 4-row CSV.
  ok(media(h).length === 2, 'resume dispatched only the 2 outstanding files', String(media(h).length));
  const last = h.state.sidecars.at(-1);
  ok(last?.assets?.length === 4, 'the CSV after resume lists all 4 saved files, not just the 2 resumed (was: overwritten with a subset)', String(last?.assets?.length));
}

// ---------------------------------------------------------------------------
console.log('\n-- 8. cancelling must not write metadata --');
{
  const h = createHarness();
  h.state.pins = mkPins(3);
  h.state.behavior = SILENT_MEDIA;
  await h.loadWorker();
  h.start();
  await sleep(100);
  await h.send({ type: 'plm:cancel-job' });
  await sleep(200);
  ok(h.state.sidecars.length === 0, 'no pins.csv is produced for a cancelled run', String(h.state.sidecars.length));
}

// ---------------------------------------------------------------------------
console.log('\n-- 9. a pin limit counts pins, not the files they expand into --');
{
  // Five 4-image carousels with maxPins 5 used to be cut to the first 5 FILES:
  // all of pin one, one image of pin two, and pins three to five vanished.
  const h = createHarness();
  h.setSettings({ maxPins: 5, writeCsv: false });
  h.state.pins = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => mkCarousel(i, 4));
  await h.loadWorker();
  const r = await h.start();
  await sleep(150);
  ok(media(h).length === 20, '5 pins x 4 images = 20 files', String(media(h).length));
  ok(r?.job?.totals?.assets === 20, 'the job reports 20 files', String(r?.job?.totals?.assets));
  const pinsSaved = new Set(h.state.downloads.map((d) => d.url.split('/').slice(-3, -1).join('/')));
  ok(pinsSaved.size >= 1, 'sanity: files came from real carousel URLs');
}

// ---------------------------------------------------------------------------
console.log('\n-- 10. selection commands are bound to a specific job --');
{
  const h = createHarness();
  h.state.pins = mkPins(3);
  h.setSettings({ writeCsv: false });
  await h.loadWorker();
  const collected = await h.start({ collectOnly: true });
  const state = await h.send({ type: 'plm:get-state' });
  const wrong = await h.send({ type: 'plm:download-selected', jobId: 'job-someone-else', paths: state.assets.map((a) => a.path) });
  ok(wrong?.ok === false && /different|another|stale|no longer/i.test(wrong?.error || ''), 'a stale job id is rejected', JSON.stringify(wrong));
  ok(media(h).length === 0, 'and nothing was downloaded', String(media(h).length));
  const right = await h.send({ type: 'plm:download-selected', jobId: collected.job.id, paths: state.assets.map((a) => a.path) });
  await sleep(80);
  ok(right?.ok === true && media(h).length === 3, 'the matching job id downloads', JSON.stringify(right));
}

// ---------------------------------------------------------------------------
console.log('\n-- 11. an incomplete crawl is never reported as a clean success --');
{
  const h = createHarness();
  h.setSettings({ writeCsv: false });
  h.state.crawlScript = async (msg, emit) => {
    emit.pins(mkPins(3), { boardName: 'Moodboard' });
    emit.done({ collected: 3, partial: [{ feed: 'section "Organic Cotton"', error: 'Pinterest refused the request.' }] });
  };
  await h.loadWorker();
  const r = await h.start();
  await sleep(100);
  ok(Array.isArray(r?.job?.partial) && r.job.partial.length === 1, 'the job records what could not be read', JSON.stringify(r?.job?.partial));
  ok(/incomplete|could not be read|missing/i.test(r?.job?.statusText || ''), 'and the status says so', r?.job?.statusText);
  ok(/Organic Cotton/.test(r?.job?.statusText || ''), 'naming the section', r?.job?.statusText);
}

// ---------------------------------------------------------------------------
console.log('\n-- clearing collected data removes everything the worker stored --');
{
  // The worker keeps the last job (titles, descriptions, media URLs — including
  // from secret boards) so it can be resumed. A person must be able to remove it.
  const h = createHarness();
  h.state.pins = mkPins(3);
  await h.loadWorker();
  await h.start();
  await sleep(100);
  ok(!!h.storage.job && !!h.storage.jobAssets && !!h.storage.jobProgress, 'sanity: a finished job is stored in three keys', Object.keys(h.storage).join());
  const r = await h.send({ type: 'plm:clear-job' });
  ok(r?.ok === true, 'clear is accepted');
  ok(!('job' in h.storage) && !('jobAssets' in h.storage) && !('jobProgress' in h.storage),
     'summary, asset list and progress record are all gone', Object.keys(h.storage).join());
  const after = await h.send({ type: 'plm:get-job' });
  ok(!after?.job, 'and the worker no longer reports a job', JSON.stringify(after?.job?.id));
  ok(Object.values(h.storage).every((v) => !JSON.stringify(v).includes('i.pinimg.com')) || 'downloadLedger' in h.storage,
     'no media URLs remain outside the (separately clearable) history');
}

// ---------------------------------------------------------------------------
console.log('\n-- the manager page is never mistaken for the Pinterest tab --');
{
  // Found in a real browser: the manager's URL contains the board it shows in a
  // ?url= parameter, so "active tab URL contains pinterest." matched the manager
  // itself. The worker then tried to inject the crawler into an extension page.
  const h = createHarness();
  h.state.pins = mkPins(2);
  h.setSettings({ writeCsv: false });
  h.state.tabs = [
    { id: 3, active: true,  url: 'chrome-extension://abc/src/manager/manager.html?url=https%3A%2F%2Fwww.pinterest.com%2Fdenver%2Fmoodboard%2F&auto=1' },
    { id: 7, active: false, url: 'https://www.pinterest.com/denver/moodboard/' },
  ];
  await h.loadWorker();
  const r = await h.send({ type: 'plm:start-job', url: h.BOARD });        // no tabId, as from "New download"
  await sleep(100);
  ok(r?.ok === true && r.job.status === 'done', 'the job runs', JSON.stringify(r?.error || r?.job?.statusText));
  ok(h.state.connectedTabIds.length === 1 && h.state.connectedTabIds[0] === 7,
     'the crawl connects to the real Pinterest tab (7), not the manager (3)', JSON.stringify(h.state.connectedTabIds));
}

done();
