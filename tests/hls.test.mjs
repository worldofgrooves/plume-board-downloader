// HLS parsing and stitching, against playlist text captured from Pinterest.
import { parseM3u8, pickBestVariant, resolvePlaylist, stitchHls, isHlsUrl } from '../src/common/hls.js';

let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };

const BASE = 'https://v1.pinimg.com/videos/mc/hls/d3/22/6b/d3226b7e74223fc789d4a46007f4894f.m3u8';

// Verbatim shape of what Pinterest served on 5 Nov 2026.
const MASTER = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-STREAM-INF:BANDWIDTH=188376,AVERAGE-BANDWIDTH=188376,CODECS="avc1.4d4020,mp4a.40.5",RESOLUTION=360x540,FRAME-RATE=24.000
d3226b7e74223fc789d4a46007f4894f_360w.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=153784,AVERAGE-BANDWIDTH=153784,CODECS="avc1.4d4020,mp4a.40.5",RESOLUTION=240x360,FRAME-RATE=24.000
d3226b7e74223fc789d4a46007f4894f_240w.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=242520,AVERAGE-BANDWIDTH=242520,CODECS="avc1.4d4020,mp4a.40.5",RESOLUTION=480x720,FRAME-RATE=24.000
d3226b7e74223fc789d4a46007f4894f_480w.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=329000,AVERAGE-BANDWIDTH=329000,CODECS="avc1.4d4020,mp4a.40.5",RESOLUTION=640x960,FRAME-RATE=24.000
d3226b7e74223fc789d4a46007f4894f_640w.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=363592,AVERAGE-BANDWIDTH=363592,CODECS="avc1.64001f,mp4a.40.5",RESOLUTION=720x1080,FRAME-RATE=24.000
d3226b7e74223fc789d4a46007f4894f_720w.m3u8`;

const MEDIA_720 = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:1
#EXT-X-PLAYLIST-TYPE:VOD
#EXTINF:4.000,
d3226b7e74223fc789d4a46007f4894f_720w_20210701T204949_00001.ts
#EXT-X-ENDLIST`;

console.log('\n-- master playlist --');
const master = parseM3u8(MASTER, BASE);
ok(master.isMaster, 'recognised as a master playlist');
ok(master.variants.length === 5, 'all 5 variants parsed', String(master.variants.length));
ok(master.variants[0].url.startsWith('https://v1.pinimg.com/videos/mc/hls/d3/22/6b/'),
   'relative variant URLs resolved against the playlist', master.variants[0].url);
const best = pickBestVariant(master.variants);
ok(best.width === 720 && best.height === 1080, 'picks 720x1080, the largest', `${best?.width}x${best?.height}`);
ok(best.url.endsWith('_720w.m3u8'), 'and its URL');
// Highest bandwidth happens to coincide here; make sure area is what decides.
ok(pickBestVariant([
  { width: 240, height: 360, bandwidth: 9999999, url: 'a' },
  { width: 720, height: 1080, bandwidth: 1, url: 'b' },
]).url === 'b', 'resolution beats bandwidth');

console.log('\n-- media playlist --');
const media = parseM3u8(MEDIA_720, BASE);
ok(!media.isMaster, 'recognised as a media playlist');
ok(media.segments.length === 1, 'one segment', String(media.segments.length));
ok(media.segments[0].endsWith('_00001.ts'), 'segment URL resolved');
ok(media.container === 'ts', 'no EXT-X-MAP means MPEG-TS', media.container);
ok(!media.encrypted, 'not encrypted');

console.log('\n-- fMP4 variant --');
const fmp4 = parseM3u8(`#EXTM3U
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4.0,
seg1.m4s
#EXTINF:4.0,
seg2.m4s
#EXT-X-ENDLIST`, 'https://x.test/v/p.m3u8');
ok(fmp4.container === 'mp4', 'EXT-X-MAP means fragmented MP4', fmp4.container);
ok(fmp4.initSegment === 'https://x.test/v/init.mp4', 'init segment resolved', fmp4.initSegment);
ok(fmp4.segments.length === 2, 'two media segments');

console.log('\n-- encryption is refused, not silently mangled --');
const enc = parseM3u8(`#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="k.key"
#EXTINF:4.0,
s1.ts
#EXT-X-ENDLIST`, 'https://x.test/p.m3u8');
ok(enc.encrypted, 'encryption detected');
let refused = false;
try { await resolvePlaylist('https://v1.pinimg.com/videos/mc/hls/a/b/c/p.m3u8', async () => `#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="k.key"
#EXTINF:4.0,
s1.ts
#EXT-X-ENDLIST`); } catch (e) { refused = /encrypted/i.test(e.message); }
ok(refused, 'resolvePlaylist refuses an encrypted stream');
ok(!parseM3u8('#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:1,\ns.ts', 'https://x/p.m3u8').encrypted,
   'METHOD=NONE is not treated as encrypted');

console.log('\n-- end to end stitch --');
const texts = { [BASE]: MASTER };
texts[`https://v1.pinimg.com/videos/mc/hls/d3/22/6b/d3226b7e74223fc789d4a46007f4894f_720w.m3u8`] = `#EXTM3U
#EXTINF:4.0,
s1.ts
#EXTINF:4.0,
s2.ts
#EXTINF:4.0,
s3.ts
#EXT-X-ENDLIST`;
const seen = [];
const result = await stitchHls(BASE, {
  allowUrl: () => true,
  fetchText: async (u) => texts[u] ?? (() => { throw new Error('unexpected ' + u); })(),
  fetchBytes: async (u) => { seen.push(u); const n = Number(/s(\d)\.ts/.exec(u)[1]); return new Uint8Array([0x47, n, n, n]); },
});
ok(result.bytes.length === 12, '3 segments x 4 bytes concatenated', String(result.bytes.length));
ok(result.bytes[0] === 0x47 && result.bytes[4] === 0x47 && result.bytes[8] === 0x47, 'TS sync bytes preserved at each boundary');
ok([...result.bytes].join(',') === '71,1,1,1,71,2,2,2,71,3,3,3', 'segments concatenated IN ORDER', [...result.bytes].join(','));
ok(result.container === 'ts' && result.width === 720, 'carries container and resolution', `${result.container} ${result.width}`);
ok(seen.length === 3, 'fetched exactly the segment list');

console.log('\n-- misc --');
ok(isHlsUrl('https://x/a.m3u8') && isHlsUrl('https://x/a.m3u8?t=1'), 'detects .m3u8');
ok(!isHlsUrl('https://x/a.mp4'), 'ignores mp4');
let aborted = false;
try {
  await stitchHls(BASE, { allowUrl: () => true, fetchText: async (u) => texts[u], fetchBytes: async () => new Uint8Array(1), shouldAbort: () => true });
} catch (e) { aborted = /cancelled/i.test(e.message); }
ok(aborted, 'honours cancellation');

console.log('\n-- HTTP errors must fail the stitch, not become the video --');
{
  // Regression: the default byte fetcher never checked response.ok, so a 403
  // error page ("denied") was concatenated into a "successful" stitched file,
  // saved, and — worse — written to the ledger so it was never retried.
  const realFetch = globalThis.fetch;
  const PL = 'https://v1.pinimg.com/videos/mc/hls/aa/bb/cc/clip.m3u8';
  const MEDIA = '#EXTM3U\n#EXTINF:4.0,\ns1.ts\n#EXTINF:4.0,\ns2.ts\n#EXT-X-ENDLIST';
  const mkFetch = (segResponse) => async (u) => {
    if (u === PL) return { ok: true, status: 200, async text() { return MEDIA; } };
    return segResponse(u);
  };
  const TS = (n) => new Uint8Array([0x47, n, n, n]);

  globalThis.fetch = mkFetch(() => ({ ok: false, status: 403, async arrayBuffer() { return new TextEncoder().encode('denied').buffer; } }));
  let err = null;
  try { await stitchHls(PL); } catch (e) { err = e; }
  ok(err && /403/.test(err.message), 'a 403 on a segment rejects with the status', err?.message);

  globalThis.fetch = async () => ({ ok: false, status: 404, async text() { return 'nope'; } });
  err = null;
  try { await stitchHls(PL); } catch (e) { err = e; }
  ok(err && /404/.test(err.message), 'a 404 on the playlist itself rejects', err?.message);

  globalThis.fetch = mkFetch((u) => ({ ok: true, status: 200, async arrayBuffer() { return TS(1).buffer; } }));
  const good = await stitchHls(PL);
  ok(good.bytes.length === 8 && good.bytes[0] === 0x47, 'genuine segments still stitch', String(good.bytes.length));

  // A 200 whose body is an HTML error page is also not a TS segment.
  globalThis.fetch = mkFetch(() => ({ ok: true, status: 200, async arrayBuffer() { return new TextEncoder().encode('<html>blocked</html>').buffer; } }));
  err = null;
  try { await stitchHls(PL); } catch (e) { err = e; }
  ok(err && /not.*(video|transport)|invalid|sync/i.test(err.message), 'a 200 with an HTML body is rejected as not video', err?.message);

  // Empty segment.
  globalThis.fetch = mkFetch(() => ({ ok: true, status: 200, async arrayBuffer() { return new ArrayBuffer(0); } }));
  err = null;
  try { await stitchHls(PL); } catch (e) { err = e; }
  ok(err && /empty/i.test(err.message), 'an empty segment is rejected', err?.message);
  globalThis.fetch = realFetch;
}

console.log('\n-- playlists may not point the stitcher off Pinterest --');
{
  const PL = 'https://v1.pinimg.com/videos/mc/hls/aa/bb/cc/clip.m3u8';
  const fetched = [];
  let err = null;
  try {
    await stitchHls(PL, {
      fetchText: async () => '#EXTM3U\n#EXTINF:4,\nhttps://evil.example/s1.ts\n#EXT-X-ENDLIST',
      fetchBytes: async (u) => { fetched.push(u); return new Uint8Array([0x47]); },
    });
  } catch (e) { err = e; }
  ok(err && /not allowed/i.test(err.message), 'an off-host segment is refused', err?.message);
  ok(fetched.length === 0, 'and never fetched', JSON.stringify(fetched));

  err = null;
  try { await stitchHls('https://evil.example/p.m3u8', { fetchText: async () => '', fetchBytes: async () => new Uint8Array(1) }); } catch (e) { err = e; }
  ok(err && /not allowed/i.test(err.message), 'an off-host playlist URL is refused up front', err?.message);
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
