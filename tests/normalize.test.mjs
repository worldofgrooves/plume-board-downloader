import { normalizePin, dedupeAssets, toOriginalUrl, bestVideo, toSizedUrl } from '../src/common/pin-model.js';

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
};

console.log('\n-- toOriginalUrl --');
ok(toOriginalUrl('https://i.pinimg.com/236x/32/68/65/abc.jpg') === 'https://i.pinimg.com/originals/32/68/65/abc.jpg', '236x -> originals');
ok(toOriginalUrl('https://i.pinimg.com/75x75_RS/1c/b5/61/x.jpg') === 'https://i.pinimg.com/originals/1c/b5/61/x.jpg', '75x75_RS -> originals');
ok(toOriginalUrl('https://i.pinimg.com/originals/1c/b5/61/x.jpg') === 'https://i.pinimg.com/originals/1c/b5/61/x.jpg', 'originals unchanged');
ok(toOriginalUrl('https://example.com/a/236x/b.jpg') === 'https://example.com/a/236x/b.jpg', 'non-pinimg untouched');

console.log('\n-- bestVideo: prefers direct MP4 over HLS --');
const vlist = {
  V_HLSV4: { url: 'https://v1.pinimg.com/videos/mc/hls/d3/x.m3u8', width: 1000, height: 1500 },
  V_720P:  { url: 'https://v1.pinimg.com/videos/mc/720p/d3/x.mp4', width: 720, height: 1080 },
  V_HLSV3_MOBILE: { url: 'https://v1.pinimg.com/videos/mc/hls/d3/y.m3u8', width: 640, height: 960 },
};
const bv = bestVideo(vlist);
ok(bv && bv.key === 'V_720P', 'picks V_720P mp4 over larger HLS', JSON.stringify(bv?.key));
ok(bestVideo({ V_HLSV4: vlist.V_HLSV4 })?.key === 'V_HLSV4', 'falls back to HLS when only option');
ok(bestVideo(null) === null, 'null-safe');

console.log('\n-- video pin with is_video:false (real Pinterest quirk) --');
const videoPin = { id: '424605071129746626', is_video: false, videos: { video_list: vlist },
  images: { orig: { url: 'https://i.pinimg.com/originals/a/b/c/t.jpg', width: 1000, height: 1500 } },
  description: 'A clip' };
const vr = normalizePin(videoPin, { boardName: 'Official news' });
ok(vr.length === 1 && vr[0].kind === 'video', 'yields one video asset', JSON.stringify(vr.map(r=>r.kind)));
ok(vr[0].ext === 'mp4', 'ext mp4');
ok(vr[0].thumbUrl.includes('/474x/'), 'carries a RESIZED poster thumb, not the original', vr[0]?.thumbUrl);
ok(vr[0].boardName === 'Official news', 'board ctx applied');

console.log('\n-- plain image pin --');
const imgPin = { id: '1', title: '', grid_title: '', seo_alt_text: 'Orange curtains',
  description: 'Introducing the Workshop', link: 'https://blog.pinterest.com/x',
  dominant_color: '#c4a285', repin_count: 12,
  images: { '236x': { url: 'https://i.pinimg.com/236x/32/68/65/a.jpg', width: 236, height: 157 },
            orig: { url: 'https://i.pinimg.com/originals/32/68/65/a.jpg', width: 6016, height: 4016 } } };
const ir = normalizePin(imgPin);
ok(ir.length === 1 && ir[0].width === 6016, 'uses orig 6016px', JSON.stringify(ir[0]?.width));
ok(ir[0].title === 'Orange curtains', 'title falls through to seo_alt_text', ir[0]?.title);
ok(ir[0].altUrls.includes('https://i.pinimg.com/originals/32/68/65/a.png'), 'png alternate offered');

console.log('\n-- no orig key: use the widest DECLARED size, never invent /originals/ --');
// Inventing an /originals/ URL is what broke idea pins: the CDN 403s it.
const noOrig = { id: '2', images: { '236x': { url: 'https://i.pinimg.com/236x/1/2/3/b.jpg', width: 236 },
                                    '736x': { url: 'https://i.pinimg.com/736x/1/2/3/b.jpg', width: 736 } } };
const nr = normalizePin(noOrig);
// With no declared original, the true original is still tried first, then
// the declared sizes largest-first; the downloader probes the ladder.
ok(nr[0].url === 'https://i.pinimg.com/originals/1/2/3/b.jpg', 'tries the true original first', nr[0]?.url);
ok(nr[0].verify === true, 'flagged for probing before download');
ok(nr[0].altUrls.indexOf('https://i.pinimg.com/736x/1/2/3/b.jpg') < nr[0].altUrls.indexOf('https://i.pinimg.com/236x/1/2/3/b.jpg'),
   'size ladder runs largest-first');

console.log('\n-- orig vs originals: the two image maps behave differently --');
// Regular pin: `orig` serves reliably.
const regularMap = normalizePin({ id: 'r', images: {
  orig: { url: 'https://i.pinimg.com/originals/a/b/c/x.jpg', width: 4000, height: 3000 },
  '736x': { url: 'https://i.pinimg.com/736x/a/b/c/x.jpg', width: 736 } } });
ok(regularMap[0].url.includes('/originals/'), 'orig key -> /originals/ used');
ok(regularMap[0].width === 4000, 'true original dimensions kept');

// Idea/story pin: `originals` 403s, so the largest numbered size must win.
const storyMap = normalizePin({ id: 's', story_pin_data: { pages: [{ blocks: [{ block_type: 1, image: { images: {
  originals: { url: 'https://i.pinimg.com/originals/d/e/f/y.jpg', width: 1080, height: 1920 },
  '1200x': { url: 'https://i.pinimg.com/1200x/d/e/f/y.jpg', width: 1080 },
  '736x': { url: 'https://i.pinimg.com/736x/d/e/f/y.jpg', width: 736 } } } }] }] } });
// Whether `originals` serves varies by account (0/11 on a public board, nearly
// all on a signed-in user's boards, often a multi-MB PNG), so it goes FIRST.
ok(storyMap[0].url === 'https://i.pinimg.com/originals/d/e/f/y.jpg', 'originals tried first', storyMap[0]?.url);
ok(storyMap[0].altUrls.includes('https://i.pinimg.com/originals/d/e/f/y.png'), 'other original formats tried next');
ok(storyMap[0].altUrls.indexOf('https://i.pinimg.com/1200x/d/e/f/y.jpg') < storyMap[0].altUrls.indexOf('https://i.pinimg.com/736x/d/e/f/y.jpg'),
   '1200x is the first size fallback');
ok(storyMap[0].width === 1080 && storyMap[0].height === 1920, 'original dimensions recorded', `${storyMap[0]?.width}x${storyMap[0]?.height}`);
ok(storyMap[0].verify === true, 'flagged for probing');

console.log('\n-- carousel --');
const carousel = { id: '3', carousel_data: { carousel_slots: [
  { images: { orig: { url: 'https://i.pinimg.com/originals/a/1.jpg', width: 100, height: 100 } } },
  { images: { orig: { url: 'https://i.pinimg.com/originals/a/2.jpg', width: 100, height: 100 } } } ] } };
const cr = normalizePin(carousel);
ok(cr.length === 2, 'two slots -> two assets', String(cr.length));
ok(cr[0].part === 1 && cr[1].part === 2, 'slots numbered');

console.log('\n-- story pin (3 pages of blocks) --');
const story = { id: '4', story_pin_data: { pages: [
  { blocks: [{ block_type: 1, image: { images: { orig: { url: 'https://i.pinimg.com/originals/s/1.jpg' } } } }] },
  { blocks: [{ block_type: 1, image: { images: { orig: { url: 'https://i.pinimg.com/originals/s/2.jpg' } } } }] },
  { blocks: [{ block_type: 3, video: { video_list: { V_720P: { url: 'https://v1.pinimg.com/v/s3.mp4', width: 720, height: 1280 } } } }] } ] } };
const sr = normalizePin(story);
ok(sr.length === 3, 'three blocks -> three assets', String(sr.length));
ok(sr[2].kind === 'video' && sr[2].ext === 'mp4', 'story video block handled', sr[2]?.kind);
ok(sr.map(r=>r.part).join(',') === '1,2,3', 'parts sequential across pages', sr.map(r=>r.part).join(','));

console.log('\n-- toSizedUrl --');
ok(toSizedUrl('https://i.pinimg.com/originals/a/b/c/x.jpg') === 'https://i.pinimg.com/474x/a/b/c/x.jpg', 'originals -> 474x');
// Pinterest 403s a resized path that keeps a non-JPEG extension.
ok(toSizedUrl('https://i.pinimg.com/originals/a/b/c/x.png') === 'https://i.pinimg.com/474x/a/b/c/x.jpg', 'png original -> jpg variant');
ok(toSizedUrl('https://i.pinimg.com/1200x/a/b/c/x.jpg', '236x') === 'https://i.pinimg.com/236x/a/b/c/x.jpg', 'resizes an existing variant');
ok(toSizedUrl('https://i.pinimg.com/videos/thumbnails/originals/a/b/c/x.jpg') === 'https://i.pinimg.com/videos/thumbnails/originals/a/b/c/x.jpg', 'video poster path left alone (no sized variant exists)');
ok(toSizedUrl('https://example.com/originals/x.png') === 'https://example.com/originals/x.png', 'non-pinimg untouched');

console.log('\n-- dedupe --');
const dupes = [...normalizePin(imgPin), ...normalizePin(imgPin), ...normalizePin(noOrig)];
ok(dedupeAssets(dupes).length === 2, 'identical media URLs collapse', String(dedupeAssets(dupes).length));

console.log('\n-- dedupe keeps the section label when copies collapse --');
{
  const url = 'https://i.pinimg.com/originals/a/b/c/same.jpg';
  const boardCopy = { url, pinId: 'p1', title: 'Sheet', sectionName: '' };
  const sectionCopy = { url, pinId: 'p9', title: 'Sheet', sectionName: 'Organic Cotton' };
  const out = dedupeAssets([boardCopy, sectionCopy]);
  ok(out.length === 1, 'one file for one image');
  ok(out[0].sectionName === 'Organic Cotton', 'section label survives', out[0].sectionName);
  ok(boardCopy.sectionName === '', 'inputs are not mutated');
  const twoSections = dedupeAssets([{ url, sectionName: 'A' }, { url, sectionName: 'B' }]);
  ok(twoSections[0].sectionName === 'A', 'first section wins when both are labelled');
}

console.log('\n-- robustness --');
ok(normalizePin(null).length === 0, 'null pin -> []');
ok(normalizePin({}).length === 0, 'empty pin -> []');
ok(normalizePin({ id: '9', images: {} }).length === 0, 'no images -> []');

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
