// The manager's job binding and export helpers, as pure logic.
//
// Regression for a review finding: the manager replaced its job summary on every
// update but reloaded assets only when a collect finished. After a folder
// download of board B started elsewhere, the page showed B's heading over A's
// pins, and a ZIP export contained A's secret-board media and metadata.
import { AssetStore } from '../src/manager/asset-store.js';
import { entryName, zipManifest, outputModeFor, ZIP_MEMORY_LIMIT_FILES, canBuildInMemory } from '../src/manager/export-helpers.js';
import { manifestRow } from '../src/common/export.js';

let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };
const A = (n) => Array.from({ length: n }, (_, i) => ({ path: `Root/A/${i + 1}.jpg`, title: `a${i}` }));
const B = (n) => Array.from({ length: n }, (_, i) => ({ path: `Root/B/${i + 1}.jpg`, title: `b${i}` }));

console.log('\n-- loading --');
{
  const s = new AssetStore();
  s.load('jobA', A(3));
  ok(s.jobId === 'jobA' && s.assets.length === 3, 'holds the job it loaded');
  ok(s.selected.size === 3, 'a first load selects everything');
  ok(s.chosen().length === 3, 'chosen() lists the selection');
}

console.log('\n-- another job replaces the page --');
{
  const s = new AssetStore();
  s.load('jobA', A(5));
  s.selected.delete('Root/A/2.jpg');                       // user deselected one
  ok(s.onJobUpdate({ id: 'jobB', status: 'crawling' }) === 'reload', 'an update for a different job means reload');
  ok(s.onJobUpdate({ id: 'jobA', status: 'downloading' }) === 'status', 'an update for the same job is just status');
  ok(s.onJobUpdate(null) === 'ignore', 'a null job is ignored');

  s.load('jobB', B(4));
  ok(s.assets.every((a) => a.path.startsWith('Root/B/')), "B's assets replace A's");
  ok(s.selected.size === 4 && [...s.selected].every((p) => p.startsWith('Root/B/')),
     "A's selection is NOT carried across (was: board A's paths sent to download board B)", JSON.stringify([...s.selected]));
}

console.log('\n-- exporting is only allowed for the job on screen --');
{
  const s = new AssetStore();
  ok(!s.canExport('jobA'), 'nothing loaded: no export');
  s.load('jobA', A(2));
  ok(s.canExport('jobA'), 'the loaded job can export');
  ok(!s.canExport('jobB'), 'but not once the current job is a different one');
  ok(!s.canExport(undefined) && !s.canExport(null), 'and not with no current job');
  s.clear();
  ok(!s.canExport('jobA') && s.assets.length === 0 && s.selected.size === 0, 'clear() empties everything');
}

console.log('\n-- the same job refreshing --');
{
  const s = new AssetStore();
  s.load('jobA', A(5));
  s.selected = new Set(['Root/A/1.jpg', 'Root/A/2.jpg']);
  s.load('jobA', A(5));
  ok(s.selected.size === 2, "a user's partial selection survives a refresh of the same job", String(s.selected.size));
  s.load('jobA', A(3));
  ok([...s.selected].every((p) => A(3).some((a) => a.path === p)), 'paths that no longer exist are dropped', JSON.stringify([...s.selected]));
  const t = new AssetStore();
  t.load('jobA', A(3));
  t.load('jobA', A(6));
  ok(t.selected.size === 6, 'if everything was selected and the list grows, the new ones are selected too', String(t.selected.size));
}

console.log('\n-- archive entry names --');
{
  const base = { path: 'PLM Pinterest/Board/001. Title.jpg' };
  ok(entryName(base, 'PLM Pinterest') === 'Board/001. Title.jpg', 'the root folder is stripped');
  ok(entryName({ path: 'Board/001. Title.jpg' }, '') === 'Board/001. Title.jpg',
     'with NO root folder the board folder is kept (was: stripped, losing the board name)');
  ok(entryName({ path: 'A/B/Board/001. T.jpg' }, 'A/B') === 'Board/001. T.jpg', 'a nested root is stripped whole');
  ok(entryName({ ...base, servedUrl: 'https://i.pinimg.com/originals/a/b/c/x.png' }, 'PLM Pinterest') === 'Board/001. Title.png',
     'the extension follows the URL that actually served the bytes');
  ok(entryName({ ...base, servedExt: 'ts' }, 'PLM Pinterest') === 'Board/001. Title.ts', 'a stitched HLS video is named by its container');
  ok(entryName({ ...base, servedExt: 'mp4', servedUrl: 'https://v1.pinimg.com/x.m3u8' }, 'PLM Pinterest') === 'Board/001. Title.mp4',
     'servedExt wins over an .m3u8 playlist URL');
}

console.log('\n-- the archive manifest --');
{
  const mk = (i, extra = {}) => ({ path: `Root/B/00${i}. T.jpg`, url: `https://i.pinimg.com/originals/a/b/c/${i}.jpg`, title: `t${i}`, boardName: 'B', ...extra });
  const saved = [mk(1), mk(2, { servedUrl: 'https://i.pinimg.com/originals/a/b/c/2.png' })];
  const both = zipManifest({ writeCsv: true, writeJson: true, rootFolder: 'Root' }, saved);
  ok(both.map((f) => f.name).join() === 'pins.csv,pins.json', 'honours both settings', both.map((f) => f.name).join());
  ok(zipManifest({ writeCsv: false, writeJson: false, rootFolder: 'Root' }, saved).length === 0, 'writes nothing when both are off (was: CSV always)');
  ok(zipManifest({ writeCsv: true, writeJson: false, rootFolder: 'Root' }, saved).map((f) => f.name).join() === 'pins.csv', 'CSV only');
  const csv = both[0].text;
  ok(csv.includes('B/002. T.jpg') === false || csv.includes('B/002. T.png'), 'rows name the file as it sits inside the archive', csv.split('\r\n')[2]);
  ok(csv.includes('2.png'), 'and the URL that actually served it', csv.split('\r\n')[2]);
  ok(!csv.includes('Root/B'), 'no root-folder prefix that is not in the archive', csv.split('\r\n')[1]);
  ok(zipManifest({ writeCsv: true, rootFolder: 'Root' }, []).length === 0, 'an empty archive gets no manifest');
}

console.log('\n-- output mode --');
ok(outputModeFor({ outputMode: 'zip' }) === 'zip', 'a ZIP job opens the manager on ZIP (was: always "files")');
ok(outputModeFor({ outputMode: 'files' }) === 'files' && outputModeFor({}) === 'files' && outputModeFor(null) === 'files', 'everything else is files');

console.log('\n-- in-memory archive guard --');
ok(canBuildInMemory(10) && canBuildInMemory(ZIP_MEMORY_LIMIT_FILES), 'a small archive may be built in memory');
ok(!canBuildInMemory(ZIP_MEMORY_LIMIT_FILES + 1), 'a large one may not (that is how a 5,000-pin ZIP exhausts the tab)');

console.log('\n-- the shared manifest row --');
{
  const row = manifestRow({ index: 1, path: 'R/B/1.jpg', url: 'u1', servedUrl: 'u2', title: 't', boardName: 'B', sectionName: 'S', pinId: '9' });
  ok(row.file === 'R/B/1.jpg' && row.url === 'u2' && row.board === 'B' && row.section === 'S', 'maps the fields, preferring the served URL', JSON.stringify(row));
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
