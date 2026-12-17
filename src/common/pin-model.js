// Normalises raw Pinterest pin JSON into flat, downloadable asset records.
//
// One pin can yield several assets (carousel slots, story-pin pages), so every
// entry point returns an array. Records from the API path and the DOM-harvest
// fallback share this shape so everything downstream is source-agnostic.

import { shortHash } from './util.js';
import { isAllowedMediaUrl, safeUrlList } from './media-url.js';

/**
 * Rewrite a pinimg URL to a given size segment.
 * The grid renders 158px tiles; pointing those at /originals/ meant fetching a
 * 2.6MB file to paint a thumbnail — 74x more bytes than the 474x variant.
 */
export function toSizedUrl(url, size = '474x') {
  if (typeof url !== 'string' || !url.includes('pinimg.com')) return url;
  const sized = url.replace(
    /^(https?:\/\/[^/]*pinimg\.com)\/(?:\d+x\d*(?:_RS)?|orig|originals)\//i,
    `$1/${size}/`,
  );
  if (sized === url) return url;
  // Pinterest transcodes every sized variant to JPEG. Keeping a PNG/GIF/WebP
  // extension on a resized path returns 403, verified against the live CDN.
  return sized.replace(/\.(png|gif|webp|jpeg)$/i, '.jpg');
}

/** Rewrite an i.pinimg.com thumbnail URL to its full-resolution original. */
export function toOriginalUrl(url) {
  if (typeof url !== 'string' || !url.includes('pinimg.com')) return url;
  // Size segment is the first path component: /236x/, /474x/, /75x75_RS/, /originals/
  return url.replace(/^(https?:\/\/[^/]*pinimg\.com)\/(?:\d+x\d*(?:_RS)?|orig|originals)\//i, '$1/originals/');
}

/** Plausible alternates for an originals URL whose extension may differ. */
function originalVariants(url) {
  const out = [];
  const m = /^(.*\/originals\/.+)\.(jpg|jpeg|png|gif|webp)$/i.exec(url);
  if (!m) return out;
  for (const ext of ['jpg', 'png', 'gif', 'webp', 'jpeg']) {
    const candidate = `${m[1]}.${ext}`;
    if (candidate !== url) out.push(candidate);
  }
  return out;
}

function extFromUrl(url, fallback = 'jpg') {
  try {
    const path = new URL(url).pathname;
    const m = /\.([a-z0-9]{2,5})$/i.exec(path);
    if (!m) return fallback;
    const ext = m[1].toLowerCase();
    return ext === 'jpeg' ? 'jpg' : ext;
  } catch {
    return fallback;
  }
}

/**
 * Choose the image URL to download, plus an ordered fallback ladder.
 *
 * Pinterest exposes two different image maps and they behave differently:
 *   regular pins -> key `orig`, and that URL serves reliably
 *   idea/story pins -> key `originals`, which the CDN answers with 403 even
 *                      though Pinterest advertises it. Verified 11/11 against a
 *                      live board; the largest numbered size served 11/11.
 * So we never blindly rewrite a URL to /originals/ — we use what Pinterest
 * declares, in the order that actually works.
 */
function imagePlan(images) {
  if (!images || typeof images !== 'object') return null;

  const numbered = Object.entries(images)
    .filter(([k, v]) => v && typeof v.url === 'string' && /^\d+x\d*$/.test(k))
    .map(([k, v]) => ({
      url: v.url,
      w: Number(v.width) || Number.parseInt(k, 10) || 0,
      h: Number(v.height) || 0,
    }))
    .sort((a, b) => b.w - a.w);

  if (images.orig?.url) {
    const o = images.orig;
    return {
      url: o.url,
      width: Number(o.width) || 0,
      height: Number(o.height) || 0,
      alts: [...originalVariants(o.url), ...numbered.map((n) => n.url)],
    };
  }

  if (numbered.length) {
    const best = numbered[0];
    const src = images.originals;
    // Idea pins and some boards expose `originals` rather than `orig`, and
    // whether that URL serves varies by account: 0/11 on one public board,
    // nearly all on a signed-in user's own boards, where the original was often
    // a multi-megabyte PNG and the 1200x copy a 200KB JPEG. So try the true
    // original first (its declared extension, then the others), then step down
    // the size ladder. `verify` tells the downloader to probe the ladder before
    // saving instead of trusting the first entry.
    const origUrl = src?.url || toOriginalUrl(best.url);
    const ladder = [origUrl, ...originalVariants(origUrl), ...numbered.map((n) => n.url)];
    let width = Number(src?.width) || best.w;
    let height = Number(src?.height) || best.h;
    if (!height && width && best.w && best.h) height = Math.round(width * (best.h / best.w));
    return { url: ladder[0], width, height: height || 0, alts: ladder.slice(1), verify: true };
  }

  if (images.originals?.url) {
    const o = images.originals;
    return { url: o.url, width: Number(o.width) || 0, height: Number(o.height) || 0, alts: [] };
  }
  return null;
}

/**
 * Pick the best downloadable video.
 * Prefers a direct MP4 (single request) over HLS, which would need segment
 * stitching; falls back to HLS only when nothing else exists.
 */
export function bestVideo(videoList) {
  if (!videoList || typeof videoList !== 'object') return null;
  const entries = Object.entries(videoList)
    .filter(([, v]) => v && typeof v.url === 'string')
    .map(([k, v]) => ({
      ...v, key: k,
      isHls: /\.m3u8(\?|$)/i.test(v.url) || /HLS/i.test(k),
      area: (Number(v.width) || 0) * (Number(v.height) || 0),
    }));
  if (!entries.length) return null;
  const direct = entries.filter((e) => !e.isHls).sort((a, b) => b.area - a.area);
  if (direct.length) return direct[0];
  return entries.sort((a, b) => b.area - a.area)[0];
}

function cleanText(s) {
  return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
}

/** Human-friendly title for a pin, falling back through Pinterest's many fields. */
export function pinTitle(pin) {
  const candidates = [
    pin?.title, pin?.grid_title, pin?.seo_alt_text, pin?.closeup_unified_title,
    pin?.rich_summary?.display_name, pin?.story_pin_data?.metadata?.title,
    pin?.description, pin?.auto_alt_text,
  ];
  for (const c of candidates) {
    const t = cleanText(c);
    if (t) return t.length > 120 ? `${t.slice(0, 120)}…` : t;
  }
  return '';
}

function baseRecord(pin, ctx) {
  const id = String(pin?.id ?? pin?.node_id ?? '');
  return {
    pinId: id,
    pinUrl: id ? `https://www.pinterest.com/pin/${id}/` : '',
    title: pinTitle(pin),
    description: cleanText(pin?.description),
    altText: cleanText(pin?.auto_alt_text || pin?.seo_alt_text),
    link: cleanText(pin?.link) || '',
    domain: cleanText(pin?.link_domain?.official_user?.username || pin?.domain) || '',
    note: cleanText(pin?.unified_user_note || pin?.note),
    pinner: cleanText(pin?.pinner?.username || pin?.native_creator?.username),
    createdAt: pin?.created_at || '',
    repinCount: Number(pin?.repin_count) || 0,
    dominantColor: pin?.dominant_color || '',
    boardId: ctx?.boardId || pin?.board?.id || '',
    boardName: cleanText(ctx?.boardName || pin?.board?.name),
    sectionName: cleanText(ctx?.sectionName),
  };
}

/** A thumbnail URL, or '' if it is not a safe media URL (the grid loads it as an <img>). */
function safeThumb(url) {
  const sized = toSizedUrl(url, '474x');
  return isAllowedMediaUrl(sized) ? sized : '';
}

/**
 * Convert one raw API pin into 0..n asset records.
 * `ctx` supplies board/section naming that the pin itself may not carry.
 */
export function normalizePin(pin, ctx = {}) {
  if (!pin || typeof pin !== 'object') return [];
  const base = baseRecord(pin, ctx);
  const out = [];

  const pushImage = (plan, { part = null, kind = 'image' } = {}) => {
    // Page data is untrusted: only Pinterest's CDN, over https, and only media
    // file types may become an asset. Anything else is dropped here, and the
    // download queue checks again right before it calls chrome.downloads.
    if (!plan?.url || !isAllowedMediaUrl(plan.url)) return;
    out.push({
      ...base, kind,
      url: plan.url,
      altUrls: safeUrlList(plan.alts),
      ext: extFromUrl(plan.url, 'jpg'),
      width: plan.width || 0,
      height: plan.height || 0,
      thumbUrl: safeThumb(plan.url),
      verify: !!plan.verify,
      part,
    });
  };

  const pushVideo = (vid, { part = null, thumb = '' } = {}) => {
    if (!vid?.url || !isAllowedMediaUrl(vid.url)) return;
    // An HLS URL is a playlist, not a file. It gets stitched into a .ts before
    // saving, so record that extension rather than 'm3u8'.
    out.push({
      ...base, kind: 'video', url: vid.url, altUrls: [],
      ext: vid.isHls ? 'ts' : extFromUrl(vid.url, 'mp4'),
      width: Number(vid.width) || 0,
      height: Number(vid.height) || 0,
      durationMs: Number(vid.duration) || 0,
      thumbUrl: safeThumb(thumb || vid.thumbnail || ''),
      isHls: !!vid.isHls,
      part,
    });
  };

  // 1) Video pins. `is_video` is unreliable — Pinterest ships pins with a
  //    populated video_list while the flag reads false — so test the list.
  const video = bestVideo(pin.videos?.video_list);
  if (video) {
    pushVideo(video, { thumb: imagePlan(pin.images)?.url || '' });
  }

  // 2) Carousels: one asset per slot.
  const slots = pin.carousel_data?.carousel_slots;
  if (Array.isArray(slots) && slots.length) {
    slots.forEach((slot, i) => pushImage(imagePlan(slot.images), { part: i + 1 }));
  }

  // 3) Story / idea pins: walk every page block for images and videos.
  const pages = pin.story_pin_data?.pages;
  if (Array.isArray(pages) && pages.length) {
    let part = 0;
    for (const page of pages) {
      const blocks = Array.isArray(page?.blocks) ? page.blocks : [];
      for (const block of blocks) {
        part += 1;
        const bv = bestVideo(block?.video?.video_list);
        if (bv) { pushVideo(bv, { part }); continue; }
        const bi = imagePlan(block?.image?.images || block?.image);
        if (bi) pushImage(bi, { part, kind: 'story' });
      }
      // Some story pages carry a flattened page-level image instead of blocks.
      if (!blocks.length) {
        const pi = imagePlan(page?.image?.images || page?.image);
        if (pi) { part += 1; pushImage(pi, { part, kind: 'story' }); }
      }
    }
  }

  // 4) Plain image pin — only if nothing richer was found.
  if (!out.length) pushImage(imagePlan(pin.images));

  return out.filter((r) => r.url);
}

/** Normalise a record scraped from the DOM (fallback engine). */
export function normalizeHarvested(item, ctx = {}) {
  // The DOM is page-controlled. Check the parsed host, not a substring.
  if (!item?.url || !isAllowedMediaUrl(item.url)) return [];
  const url = toOriginalUrl(item.url);
  if (!isAllowedMediaUrl(url)) return [];
  const id = String(item.pinId || '');
  // Harvested from the DOM we only have a thumbnail, so /originals/ is a guess.
  // Fall back through the declared size ladder before giving up.
  const sizeFallbacks = ['1200x', '736x', '474x', '236x']
    .map((size) => url.replace('/originals/', `/${size}/`))
    .filter((u) => u !== url);
  return [{
    ...baseRecord({ id, title: item.title, description: item.description, auto_alt_text: item.alt }, ctx),
    kind: 'image', url, altUrls: safeUrlList([...originalVariants(url), ...sizeFallbacks]),
    ext: extFromUrl(url, 'jpg'),
    width: Number(item.width) || 0,
    height: Number(item.height) || 0,
    thumbUrl: safeThumb(item.url), part: null,
  }];
}

/**
 * Drop duplicate media, keeping the first occurrence's position.
 *
 * Boards often hold the same image twice: pinned at board level AND inside a
 * section (verified on a live board: 98 section pins, every one a re-pin of an
 * image already in the board feed). The board copy arrives first, so a plain
 * first-wins dedupe threw away the section label and with it any
 * {section} folder organisation. When copies collapse, the section survives.
 */
export function dedupeAssets(assets) {
  const byKey = new Map();
  const out = [];
  for (const a of assets) {
    // Key on the media URL: the same image repinned twice is still one file.
    const key = a.url || `${a.pinId}:${a.part}:${shortHash(JSON.stringify(a))}`;
    const kept = byKey.get(key);
    if (kept) {
      if (!kept.sectionName && a.sectionName) kept.sectionName = a.sectionName;
      continue;
    }
    const copy = { ...a };
    byKey.set(key, copy);
    out.push(copy);
  }
  return out;
}

/**
 * Keep every asset belonging to the first `maxPins` PINS, in order.
 *
 * A pin limit means pins. One carousel or idea pin expands into several files,
 * so slicing the expanded list at N cut the first pin's own images in half and
 * dropped later pins entirely. Assets with no pin id (DOM-harvested) each count
 * as one pin.
 */
export function limitPins(assets, maxPins) {
  if (!(maxPins > 0)) return assets;
  const kept = new Set();
  const out = [];
  let anonymous = 0;
  for (const a of assets) {
    const key = a.pinId ? `p:${a.pinId}` : `a:${anonymous++}`;
    if (kept.has(key)) { out.push(a); continue; }
    if (kept.size >= maxPins) continue;
    kept.add(key);
    out.push(a);
  }
  return out;
}
