// One allowlist for every URL that can reach chrome.downloads or fetch().
//
// Regression for a review finding: the DOM engine matched img[src*="pinimg.com"],
// a substring test, so a URL that merely CONTAINED that text (in a path or query)
// was harvested, normalised, given its own extension (.html) and handed to the
// browser's download API. Chrome sends cookies for the destination host with it.
import { isAllowedMediaUrl, allowedExtension, safeUrlList } from '../src/common/media-url.js';
import { normalizePin, normalizeHarvested } from '../src/common/pin-model.js';
import { DownloadQueue } from '../src/background/download-queue.js';

let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };

console.log('\n-- host and scheme --');
ok(isAllowedMediaUrl('https://i.pinimg.com/originals/a/b/c/x.jpg'), 'i.pinimg.com image');
ok(isAllowedMediaUrl('https://v1.pinimg.com/videos/mc/720p/a/b/c/x.mp4'), 'v1.pinimg.com video');
ok(isAllowedMediaUrl('https://v1.pinimg.com/videos/mc/hls/a/b/c/x.m3u8'), 'HLS playlist');
ok(isAllowedMediaUrl('https://pinimg.com/originals/a/b/c/x.jpg'), 'bare pinimg.com');
ok(!isAllowedMediaUrl('http://i.pinimg.com/originals/a/b/c/x.jpg'), 'plain http is refused');
ok(!isAllowedMediaUrl('https://evil.example/x.jpg'), 'foreign host refused');
ok(!isAllowedMediaUrl('https://evil.example/pinimg.com/x.jpg'), 'pinimg.com in the PATH is not the host');
ok(!isAllowedMediaUrl('https://evil.example/x.jpg?u=i.pinimg.com'), 'pinimg.com in the query is not the host');
ok(!isAllowedMediaUrl('https://i.pinimg.com.evil.example/x.jpg'), 'lookalike suffix host refused');
ok(!isAllowedMediaUrl('https://evilpinimg.com/x.jpg'), 'host that merely ends in pinimg.com refused');
ok(!isAllowedMediaUrl('https://user:pw@i.pinimg.com/x.jpg'), 'credentials in the URL refused');
ok(!isAllowedMediaUrl('javascript:alert(1)') && !isAllowedMediaUrl('data:text/html,hi') && !isAllowedMediaUrl('blob:https://x/1'),
   'javascript:, data: and blob: refused');
ok(!isAllowedMediaUrl(''), 'empty refused');
ok(!isAllowedMediaUrl(null) && !isAllowedMediaUrl(undefined) && !isAllowedMediaUrl(42), 'non-strings refused');

console.log('\n-- extensions --');
ok(!isAllowedMediaUrl('https://i.pinimg.com/originals/a/b/c/x.html'), '.html refused');
ok(!isAllowedMediaUrl('https://i.pinimg.com/originals/a/b/c/x.svg'), '.svg refused (can carry script)');
ok(!isAllowedMediaUrl('https://i.pinimg.com/originals/a/b/c/x.exe'), '.exe refused');
ok(!isAllowedMediaUrl('https://i.pinimg.com/originals/a/b/c/x'), 'no extension refused');
for (const e of ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'mp4', 'm3u8', 'ts']) {
  ok(isAllowedMediaUrl(`https://i.pinimg.com/a/b/x.${e}`), `.${e} allowed`);
}
ok(allowedExtension('https://i.pinimg.com/a/b/x.JPEG') === 'jpg', 'extension is lower-cased and jpeg folds to jpg');
ok(allowedExtension('https://i.pinimg.com/a/b/x.html') === null, 'disallowed extension yields null');

console.log('\n-- safeUrlList --');
ok(JSON.stringify(safeUrlList(['https://i.pinimg.com/a/b/x.png', 'https://evil.example/x.png', 'https://i.pinimg.com/a/b/y.html']))
   === JSON.stringify(['https://i.pinimg.com/a/b/x.png']), 'drops everything that fails');

console.log('\n-- normalisers refuse to emit a bad asset --');
{
  const evil = normalizePin({ id: '1', images: { orig: { url: 'https://evil.example/pinimg.com/x.html', width: 1, height: 1 } } });
  ok(evil.length === 0, 'a pin whose only image is off-host yields no asset', JSON.stringify(evil.map((e) => e.url)));

  const mixed = normalizePin({ id: '2', images: {
    orig: { url: 'https://i.pinimg.com/originals/a/b/c/x.jpg', width: 10, height: 10 },
    '736x': { url: 'https://evil.example/736x/x.jpg', width: 736 },
  } });
  ok(mixed.length === 1 && mixed[0].altUrls.every(isAllowedMediaUrl), 'bad entries are stripped from the fallback ladder', JSON.stringify(mixed[0]?.altUrls));

  const vid = normalizePin({ id: '3', videos: { video_list: { V_720P: { url: 'https://evil.example/v.mp4', width: 1, height: 1 } } } });
  ok(vid.length === 0, 'an off-host video is dropped');

  // The exact shape from the review: pinimg.com only in the path, an .html extension.
  const harvested = normalizeHarvested({ pinId: '4', url: 'https://evil.example/pinimg.com/sunset.html' });
  ok(harvested.length === 0, 'DOM-harvested URL with pinimg.com in the path is refused', JSON.stringify(harvested.map((h) => h.url)));
  const good = normalizeHarvested({ pinId: '5', url: 'https://i.pinimg.com/236x/a/b/c/x.jpg' });
  ok(good.length === 1 && good[0].altUrls.every(isAllowedMediaUrl) && isAllowedMediaUrl(good[0].thumbUrl), 'a genuine harvested image still works');
}

console.log('\n-- the queue is the last line of defence --');
{
  const asked = [];
  globalThis.chrome = {
    downloads: {
      onChanged: { addListener() {} },
      async download(o) { asked.push(o.url); return asked.length; },
      async cancel() {}, async search() { return [{ state: 'complete' }]; },
    },
  };
  const q = new DownloadQueue({ concurrency: 2, watchdogMs: 0 });
  // An asset that slipped past normalisation (hand-built, or from old storage).
  q.add([{ pinId: 'x', path: 'B/001. evil.html', ext: 'html', url: 'https://evil.example/pinimg.com/x.html', altUrls: [] }]);
  const r = await Promise.race([q.start(), new Promise((res) => setTimeout(() => res('HANG'), 800))]);
  ok(asked.length === 0, 'chrome.downloads is never called for a disallowed URL', JSON.stringify(asked));
  ok(r !== 'HANG' && r.failed === 1, 'it is reported as a failure instead of hanging', JSON.stringify(r));
  ok(/not allowed|refused|blocked/i.test(r?.errors?.[0]?.reason || ''), 'with a reason a person can read', r?.errors?.[0]?.reason);
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
