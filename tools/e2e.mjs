// Real end-to-end test: loads THIS unpacked extension into Chrome for Testing,
// opens a Pinterest board, drives the service worker with the same message the
// popup sends, and inspects what actually landed on disk.
//
//   npm i --no-save playwright-core      (once; uses an already-cached Chromium)
//   node tools/e2e.mjs collect  https://www.pinterest.com/westelm/bedding/
//   node tools/e2e.mjs download https://www.pinterest.com/pinterest/official-news/
//
// Needs a Chrome-for-Testing build in ~/Library/Caches/ms-playwright (branded
// Chrome ignores --load-extension). Network-sandboxed shells must run it
// unsandboxed. Not part of npm test: it hits live Pinterest.
import { chromium } from 'playwright-core';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SP = fs.mkdtempSync(path.join(os.tmpdir(), 'plm-e2e-'));
// Newest cached Chrome for Testing build.
const CACHE = path.join(os.homedir(), 'Library/Caches/ms-playwright');
const BIN = fs.readdirSync(CACHE).filter((d) => /^chromium-\d+$/.test(d))
  .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
  .map((d) => path.join(CACHE, d, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'))
  .find((p) => fs.existsSync(p));
if (!BIN) { console.error('No Chrome for Testing build found in', CACHE); process.exit(1); }
const PROFILE = path.join(SP, 'profile');
const DL = path.join(SP, 'downloads');
const mode = process.argv[2] || 'collect';          // collect | download
const boardUrl = process.argv[3] || 'https://www.pinterest.com/westelm/bedding/';

fs.rmSync(PROFILE, { recursive: true, force: true });
fs.rmSync(DL, { recursive: true, force: true });
fs.mkdirSync(DL, { recursive: true });
// A real user's browser: downloads go to the profile's own download folder.
fs.mkdirSync(path.join(PROFILE, 'Default'), { recursive: true });
fs.writeFileSync(path.join(PROFILE, 'Default', 'Preferences'), JSON.stringify({
  download: { default_directory: DL, prompt_for_download: false, directory_upgrade: true },
  savefile: { default_directory: DL },
}));
setTimeout(() => { console.log(JSON.stringify({ fatal: 'HARD TIMEOUT' })); process.exit(2); }, 600000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ctx = await chromium.launchPersistentContext(PROFILE, {
  executablePath: BIN, headless: true, acceptDownloads: true,
  args: [`--disable-extensions-except=${REPO}`, `--load-extension=${REPO}`],
});
const report = {};
try {
  // Playwright renames downloads to GUIDs in a temp dir; restore real names
  // and folders so we can check exactly what a user would get.
  const cdpPage = ctx.pages()[0] || await ctx.newPage();
  const cdp = await ctx.newCDPSession(cdpPage);
  report.downloadBehavior = await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' })
    .then(() => 'default (browser decides, as for a real user)') .catch((e) => 'unchanged: ' + e.message);

  let sw = ctx.serviceWorkers().find((w) => w.url().includes('service-worker.js'));
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  const extId = new URL(sw.url()).host;
  report.extensionLoaded = !!extId;

  // Collect anything the worker logs as an error from here on.
  await sw.evaluate(() => {
    self.__errs = [];
    const orig = console.error.bind(console);
    console.error = (...a) => { self.__errs.push(a.map(String).join(' ')); orig(...a); };
    self.addEventListener('error', (e) => self.__errs.push('error: ' + e.message));
    self.addEventListener('unhandledrejection', (e) => self.__errs.push('rejection: ' + (e.reason?.message || e.reason)));
  });

  // The Pinterest tab the crawl runs inside.
  const pin = await ctx.newPage();
  await pin.goto(boardUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(3500);
  report.contentScript = await pin.evaluate(() => ({
    launcher: document.getElementById('plm-dl-launcher')?.textContent || null,
    pws: !!document.getElementById('__PWS_DATA__'),
  }));

  // Drive it from an extension page, exactly as the popup does.
  const ext = await ctx.newPage();
  await ext.goto(`chrome-extension://${extId}/src/options/options.html`);
  const t0 = Date.now();
  const res = await ext.evaluate(async ({ url, collectOnly }) => {
    const [tab] = await chrome.tabs.query({ url: '*://*.pinterest.com/*' });
    return chrome.runtime.sendMessage({ type: 'plm:start-job', url, tabId: tab?.id, collectOnly });
  }, { url: boardUrl, collectOnly: mode === 'collect' });
  report.seconds = Math.round((Date.now() - t0) / 1000);
  report.job = res?.job ? {
    status: res.job.status, statusText: res.job.statusText, engine: res.job.engineUsed,
    totals: res.job.totals, errors: (res.job.errors || []).slice(0, 5), error: res.job.error,
    partial: res.job.partial || [], notes: res.job.notes || [], metadataError: res.job.metadataError || null,
  } : res;

  const state = await ext.evaluate(() => chrome.runtime.sendMessage({ type: 'plm:get-state' }));
  const assets = state?.assets || [];
  report.assets = assets.length;
  report.bySection = assets.reduce((m, a) => { const k = a.sectionName || '(board)'; m[k] = (m[k] || 0) + 1; return m; }, {});
  report.byKind = assets.reduce((m, a) => { m[a.kind] = (m[a.kind] || 0) + 1; return m; }, {});
  report.uniquePins = new Set(assets.map((a) => a.pinId)).size;

  if (mode === 'download') {
    // Let Chrome finish writing the last files.
    for (let i = 0; i < 60; i++) {
      const partial = fs.readdirSync(DL, { recursive: true }).filter((f) => /\.crdownload$/.test(f));
      if (!partial.length) break;
      await sleep(1000);
    }
    await sleep(1500);
    const files = fs.readdirSync(DL, { recursive: true })
      .map((f) => path.join(DL, f)).filter((f) => fs.statSync(f).isFile());
    report.filesOnDisk = files.length;
    report.sample = files.slice(0, 6).map((f) => path.relative(DL, f));
    const magic = { jpg: 0, png: 0, gif: 0, webp: 0, mp4: 0, csv: 0, other: [] };
    let bytes = 0;
    for (const f of files) {
      const b = fs.readFileSync(f); bytes += b.length;
      if (b[0] === 0xff && b[1] === 0xd8) magic.jpg++;
      else if (b[0] === 0x89 && b[1] === 0x50) magic.png++;
      else if (b.slice(0, 3).toString() === 'GIF') magic.gif++;
      else if (b.slice(8, 12).toString() === 'WEBP') magic.webp++;
      else if (b.slice(4, 8).toString() === 'ftyp') magic.mp4++;
      else if (f.endsWith('.csv')) magic.csv++;
      else magic.other.push(path.relative(DL, f) + ' :: ' + JSON.stringify(b.slice(0, 16).toString('latin1')));
    }
    report.contentCheck = magic;
    report.megabytes = +(bytes / 1048576).toFixed(1);
    const csv = files.find((f) => f.endsWith('pins.csv'));
    if (csv) report.csvRows = fs.readFileSync(csv, 'utf8').trim().split(/\r?\n/).length - 1;
  }

  if (mode === 'download') {
    report.chromeSays = await ext.evaluate(async () => (await chrome.downloads.search({ orderBy: ['startTime'] }))
      .slice(0, 5).map((d) => ({ state: d.state, filename: d.filename, error: d.error })));
  }
  report.workerErrors = await sw.evaluate(() => self.__errs).catch((e) => ['(worker gone: ' + e.message + ')']);
} catch (e) {
  report.fatal = String(e?.stack || e);
} finally {
  console.log(JSON.stringify(report, null, 1));
  await ctx.close().catch(() => {});
  // A fatal error, a crawl error or an unfinished job must not look like success.
  const bad = report.fatal || report.job?.error || report.job?.status === 'error'
    || (report.job?.partial || []).length > 0 || report.job?.metadataError
    || (report.workerErrors || []).length > 0;
  process.exit(bad ? 1 : 0);
}
