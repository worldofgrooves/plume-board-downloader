// Regression test against 50 real pins captured from a live Pinterest board
// (2 video pins, 7 idea pins, carousels). Guards the whole data pipeline.
import fs from 'node:fs';
import { normalizePin, dedupeAssets } from '../src/common/pin-model.js';
import { assignPaths } from '../src/common/filename.js';
import { toCsv } from '../src/common/export.js';

let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };

const data = JSON.parse(fs.readFileSync(new URL('./fixtures/live-board.json', import.meta.url), 'utf8'));
const ctx = { boardId: data.boardId, boardName: data.boardName };

let assets = [];
for (const p of data.pins) assets.push(...normalizePin(p, ctx));

ok(data.pins.length === 50, 'fixture has 50 live pins');
ok(assets.length > data.pins.length, 'idea pins expand into multiple assets', String(assets.length));
ok(assets.every((a) => /^https?:\/\//.test(a.url)), 'every asset has an absolute URL');


ok(assets.some((a) => a.width >= 6000), 'original resolution preserved (>=6000px found)');

const videos = assets.filter((a) => a.kind === 'video');
ok(videos.length > 0, 'videos detected', String(videos.length));
ok(videos.every((v) => v.ext === 'mp4'), 'every video resolved to a direct MP4, not HLS');
ok(videos.every((v) => !v.isHls), 'no HLS-only videos slipped through');

// Regression: idea/story pins advertise an `originals` URL that the CDN answers
// with 403 (verified 11/11 live). They must resolve to a numbered size instead,
// and no image may be blindly rewritten to /originals/.
const story = assets.filter((a) => a.kind === 'story');
ok(story.length > 0, 'story-pin pages extracted', String(story.length));
ok(story.every((a) => a.url.includes('/originals/') && a.verify),
   'story images try the true original first, flagged for probing');
ok(story.every((a) => a.altUrls.some((u) => /\/1200x\//.test(u))),
   'with a numbered size on the ladder for boards where originals 403');
ok(story.every((a) => a.width > 0 && a.height > 0), 'story image dimensions resolved');
const regular = assets.filter((a) => a.kind === 'image');
ok(regular.every((a) => a.url.includes('/originals/')),
   'regular pins still use /originals/ for true full resolution');
ok(assets.every((a) => Array.isArray(a.altUrls)), 'every asset carries a fallback ladder');

// Regression: thumbUrl once pointed at /originals/, so the 158px grid fetched
// multi-megabyte files — 48.7MB instead of 2.4MB on this 50-pin board.
const withThumbs = assets.filter((a) => a.thumbUrl);
ok(withThumbs.every((a) => a.thumbUrl !== a.url), 'thumbnails are never the full original');
// Video posters live under /videos/thumbnails/originals/ and have no sized
// variant (236x returns 403); they are ~80KB already, so they stay as-is.
ok(withThumbs.filter((a) => a.kind !== 'video').every((a) => /\/\d+x\//.test(a.thumbUrl)),
   'still-image thumbnails use a numbered size variant');
// Video posters come either from the pin image (resized) or from Pinterest's
// own video-thumbnail path, which has no sized variant and is ~80KB anyway.
ok(withThumbs.every((a) => !/i\.pinimg\.com\/originals\//.test(a.thumbUrl)),
   'no thumbnail points at a full-size still original');
ok(withThumbs.every((a) => a.thumbUrl.endsWith('.jpg')),
   'thumbnails are .jpg — Pinterest 403s a resized .png/.gif path');
ok(assets.filter((a) => a.kind !== 'video').every((a) => a.url.includes('/originals/') || /\/\d+x\//.test(a.url)),
   'the download URL is still full resolution');

const deduped = dedupeAssets(assets);
ok(deduped.length < assets.length, 'duplicate media collapsed', `${assets.length} -> ${deduped.length}`);

const paths = assignPaths(deduped, {
  rootFolder: 'PLM Pinterest', folderTemplate: '{board}',
  nameTemplate: '{index}. {title}', padWidth: 3,
});
const names = paths.map((p) => p.path.toLowerCase());
ok(new Set(names).size === names.length, 'no filename collisions');
ok(paths.every((p) => !/[<>:"\\|?*]/.test(p.path.split('/').pop())), 'no illegal filename characters');
ok(paths.every((p) => p.path.split('/').pop().length <= 160), 'filenames within filesystem limits');
ok(paths.every((p) => p.path.startsWith('PLM Pinterest/Official news/')), 'board folder applied');
ok(paths.filter((p) => p.part).every((p) => /\(\d+\)\.\w+$/.test(p.path)), 'multi-part pins carry a slide number');

const csv = toCsv(paths.map((a) => ({ index: a.index, file: a.path, title: a.title, url: a.url })));
ok(csv.split('\r\n').length - 1 >= paths.length, 'CSV row per asset');
ok(csv.charCodeAt(0) === 0xfeff, 'CSV carries a UTF-8 BOM for Excel');

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
