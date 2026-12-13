// HLS playlist parsing and segment stitching.
//
// A handful of Pinterest videos are published only as HLS. Those are not a
// single file: the URL is an .m3u8 playlist, and handing that to
// chrome.downloads saves the playlist text, not the video.
//
// Pinterest serves MPEG-TS segments (verified: no EXT-X-MAP, segments begin
// with the 0x47 TS sync byte), and concatenating TS segments in order yields a
// valid .ts stream. We do not transmux to MP4 — that means parsing PES packets
// and rebuilding an MP4 container, which is a library's worth of work and easy
// to get subtly wrong. A .ts plays in VLC/IINA and remuxes losslessly with
// `ffmpeg -i in.ts -c copy out.mp4`.

/** Parse the attribute list on an #EXT-X-STREAM-INF line. */
function parseAttrs(line) {
  const attrs = {};
  // Split on commas that are not inside quotes.
  for (const part of line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim().replace(/^"|"$/g, '');
    if (key) attrs[key] = value;
  }
  return attrs;
}

function resolveUrl(ref, base) {
  try { return new URL(ref, base).href; } catch { return ref; }
}

/**
 * Parse an m3u8 into either a master playlist (variants) or a media playlist
 * (segments). All URLs are resolved against `baseUrl`.
 */
export function parseM3u8(text, baseUrl) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const variants = [];
  const segments = [];
  let initSegment = null;
  let encrypted = false;
  let pendingVariant = null;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const a = parseAttrs(line.slice('#EXT-X-STREAM-INF:'.length));
      const [w, h] = String(a.RESOLUTION || '').split('x').map(Number);
      pendingVariant = {
        bandwidth: Number(a.BANDWIDTH) || Number(a['AVERAGE-BANDWIDTH']) || 0,
        width: w || 0,
        height: h || 0,
        codecs: a.CODECS || '',
      };
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const m = /URI="([^"]+)"/.exec(line);
      if (m) initSegment = resolveUrl(m[1], baseUrl);
      continue;
    }
    // An encryption key means raw concatenation would produce noise, not video.
    if (line.startsWith('#EXT-X-KEY:') && !/METHOD=NONE/i.test(line)) {
      encrypted = true;
      continue;
    }
    if (line.startsWith('#')) continue;

    if (pendingVariant) {
      variants.push({ ...pendingVariant, url: resolveUrl(line, baseUrl) });
      pendingVariant = null;
    } else {
      segments.push(resolveUrl(line, baseUrl));
    }
  }

  return {
    isMaster: variants.length > 0,
    variants,
    segments,
    initSegment,
    encrypted,
    // fMP4 segments carry an init segment; without one these are MPEG-TS.
    container: initSegment ? 'mp4' : 'ts',
  };
}

/** Highest-quality variant: pixel area first, bandwidth as the tiebreak. */
export function pickBestVariant(variants) {
  if (!variants?.length) return null;
  return [...variants].sort((a, b) => {
    const area = (b.width * b.height) - (a.width * a.height);
    return area !== 0 ? area : b.bandwidth - a.bandwidth;
  })[0];
}

/**
 * Walk a (possibly master) playlist down to a concrete segment list.
 * `fetchText` is injected so this is testable without a network.
 */
export async function resolvePlaylist(url, fetchText, depth = 0) {
  if (depth > 2) throw new Error('HLS: playlist nested too deeply');
  const playlist = parseM3u8(await fetchText(url), url);

  if (playlist.isMaster) {
    const best = pickBestVariant(playlist.variants);
    if (!best?.url) throw new Error('HLS: master playlist has no usable variant');
    const media = await resolvePlaylist(best.url, fetchText, depth + 1);
    return { ...media, width: best.width, height: best.height };
  }

  if (playlist.encrypted) throw new Error('HLS: stream is encrypted and cannot be saved');
  if (!playlist.segments.length) throw new Error('HLS: playlist contains no segments');
  return playlist;
}

/**
 * Fetch every segment and concatenate into one buffer.
 * Segments are fetched in order so the output is playable; `onProgress` reports
 * (done, total) for the UI.
 */
export async function stitchHls(url, {
  fetchText = async (u) => (await fetch(u, { credentials: 'omit' })).text(),
  fetchBytes = async (u) => new Uint8Array(await (await fetch(u, { credentials: 'omit' })).arrayBuffer()),
  onProgress = () => {},
  shouldAbort = () => false,
} = {}) {
  const playlist = await resolvePlaylist(url, fetchText);
  const parts = [];
  let total = 0;

  if (playlist.initSegment) {
    const init = await fetchBytes(playlist.initSegment);
    parts.push(init);
    total += init.length;
  }

  const count = playlist.segments.length;
  for (let i = 0; i < count; i++) {
    if (shouldAbort()) throw new Error('HLS: cancelled');
    const bytes = await fetchBytes(playlist.segments[i]);
    parts.push(bytes);
    total += bytes.length;
    onProgress(i + 1, count);
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }

  return {
    bytes: out,
    container: playlist.container,
    width: playlist.width || 0,
    height: playlist.height || 0,
    segmentCount: count,
  };
}

/** True when this URL needs stitching rather than a plain download. */
export function isHlsUrl(url) {
  return typeof url === 'string' && /\.m3u8(\?|$)/i.test(url);
}
