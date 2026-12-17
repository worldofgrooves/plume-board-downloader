// Real-browser check that the manager never shows one board's pins under
// another board's heading.
//
// Review finding: the manager replaced its job summary on every update but only
// reloaded its asset list when a "collect" finished. Start a folder download of
// board B from the popup and the open manager showed B's heading over A's pins,
// and a ZIP export contained A's media — A being, in real use, a secret board.
//
//   npm i --no-save playwright-core
//   node tools/e2e-manager.mjs
//
// Hits live Pinterest, so it is not part of `npm test`. Exits non-zero on any
// failed assertion.
import { chromium } from 'playwright-core';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SP = fs.mkdtempSync(path.join(os.tmpdir(), 'plm-e2e-mgr-'));
const CACHE = path.join(os.homedir(), 'Library/Caches/ms-playwright');
const BIN = fs.readdirSync(CACHE).filter((d) => /^chromium-\d+$/.test(d))
  .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
  .map((d) => path.join(CACHE, d, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'))
  .find((p) => fs.existsSync(p));
if (!BIN) { console.error('No Chrome for Testing build found in', CACHE); process.exit(1); }

const BOARD_A = 'https://www.pinterest.com/pinterest/official-news/';
const BOARD_B = 'https://www.pinterest.com/westelm/bedding/';
const PROFILE = path.join(SP, 'profile');
const DL = path.join(SP, 'downloads');
fs.mkdirSync(path.join(PROFILE, 'Default'), { recursive: true });
fs.mkdirSync(DL, { recursive: true });
fs.writeFileSync(path.join(PROFILE, 'Default', 'Preferences'), JSON.stringify({
  download: { default_directory: DL, prompt_for_download: false, directory_upgrade: true },
}));
setTimeout(() => { console.log('FAIL hard timeout'); process.exit(2); }, 300000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };

const ctx = await chromium.launchPersistentContext(PROFILE, {
  executablePath: BIN, headless: true, acceptDownloads: true,
  args: [`--disable-extensions-except=${REPO}`, `--load-extension=${REPO}`],
});
try {
  // Let Chrome save downloads as real files, as it does for a person; by default
  // Playwright intercepts them into temp files and the folders never appear.
  const cdpPage = ctx.pages()[0] || await ctx.newPage();
  const cdp = await ctx.newCDPSession(cdpPage);
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' }).catch(() => {});

  let sw = ctx.serviceWorkers().find((w) => w.url().includes('service-worker.js'));
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  const extId = new URL(sw.url()).host;

  const pin = await ctx.newPage();
  await pin.goto(BOARD_A, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(3000);

  // 1. Open the manager on board A and let it collect.
  const mgr = await ctx.newPage();
  await mgr.goto(`chrome-extension://${extId}/src/manager/manager.html?url=${encodeURIComponent(BOARD_A)}&auto=1`);
  await mgr.waitForSelector('.tile', { timeout: 90000 });
  const snap = () => mgr.evaluate(() => ({
    heading: document.getElementById('headTarget').textContent,
    labels: [...document.querySelectorAll('.tile')].map((t) => t.getAttribute('aria-label')),
    selected: document.getElementById('selCount').textContent,
  }));
  const a = await snap();
  console.log('\n-- manager on board A --');
  ok(/official-news/.test(a.heading), 'the heading names board A', a.heading);
  ok(a.labels.length > 5, 'it shows A\'s pins', String(a.labels.length));

  // 2. Elsewhere (as the popup does), start a folder download of board B.
  console.log('\n-- another board starts while the manager is open --');
  const other = await ctx.newPage();
  await other.goto(`chrome-extension://${extId}/src/options/options.html`);
  const started = await other.evaluate(async (url) => chrome.runtime.sendMessage({
    type: 'plm:start-job', url, overrides: { maxPins: 3, writeCsv: false },
  }), BOARD_B);
  ok(started?.ok === true, 'board B downloads', JSON.stringify(started?.error || started?.job?.statusText));

  await mgr.waitForFunction(() => /westelm/.test(document.getElementById('headTarget').textContent), null, { timeout: 30000 });
  await sleep(1500);
  const b = await snap();
  ok(/westelm/.test(b.heading), 'the heading now names board B', b.heading);

  const aTitles = new Set(a.labels);
  const stillA = b.labels.filter((l) => aTitles.has(l));
  ok(stillA.length === 0, "none of A's pins remain on screen", JSON.stringify(stillA.slice(0, 3)));
  ok(b.labels.length > 0 && b.labels.length <= 12, "the grid holds B's few pins (limit 3)", String(b.labels.length));
  ok(!/\b5\d\b selected/.test(b.selected), "A's selection count did not carry over", b.selected);

  // 3. Downloading from the manager acts on B, never on A.
  console.log('\n-- downloading from the manager --');
  const downloadsBefore = await other.evaluate(async () => (await chrome.downloads.search({})).map((d) => d.id));
  await mgr.selectOption('#mode', 'files');
  await mgr.click('#goBtn');
  await mgr.waitForFunction(() => document.getElementById('goBtn').textContent === 'Download selected' && !document.getElementById('goBtn').disabled, null, { timeout: 90000 });
  await sleep(3000);

  // Chrome's own download list is the source of truth for what was requested
  // and how it ended; the disk is checked as well.
  const fresh = await other.evaluate(async (before) => (await chrome.downloads.search({}))
    .filter((d) => !before.includes(d.id)).map((d) => ({ state: d.state, file: d.filename })), downloadsBefore);
  const media = fresh.filter((d) => /\.(jpg|png|gif|mp4)$/i.test(d.file));
  ok(media.length > 0, 'the manager started downloads', JSON.stringify(fresh.slice(0, 2)));
  ok(media.every((d) => d.state === 'complete'), 'and they completed', JSON.stringify(media.map((d) => d.state)));
  ok(media.every((d) => !/Official news/i.test(d.file)), "none of them are board A's", JSON.stringify(media.slice(0, 2).map((d) => d.file.split('/').slice(-3).join('/'))));
  ok(media.some((d) => /Bedding/i.test(d.file)), "they are in board B's folder", JSON.stringify(media.slice(0, 2).map((d) => d.file.split('/').slice(-3).join('/'))));
  const onDisk = fs.readdirSync(DL, { recursive: true }).filter((f) => /\.(jpg|png|gif|mp4)$/i.test(f));
  ok(onDisk.length >= media.length, 'and the files are on disk', `${onDisk.length} on disk vs ${media.length} requested`);
} catch (e) {
  fail++;
  console.log('  FAIL unexpected error:', String(e?.stack || e).split('\n').slice(0, 4).join(' | '));
} finally {
  console.log(`\n${pass} passed, ${fail} failed`);
  await ctx.close().catch(() => {});
  process.exit(fail ? 1 : 0);
}
