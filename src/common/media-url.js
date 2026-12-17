// The one allowlist every media URL must pass before it is fetched or handed to
// chrome.downloads.
//
// Page data is untrusted: titles, image URLs and playlist entries all come from
// a site the extension does not control. The old DOM engine matched
// `img[src*="pinimg.com"]`, a substring test, so a URL that merely CONTAINED
// that text anywhere in its path or query was harvested, given whatever
// extension its path ended in, and passed to chrome.downloads — which sends the
// destination host's cookies along with the request. Checking the parsed host,
// the scheme and the file type closes that off.

/** File types the extension ever saves. SVG is deliberately absent: it can carry script. */
const ALLOWED_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'mp4', 'm3u8', 'ts']);

/** Pinterest's media CDN: pinimg.com and any subdomain (i., v1., s., ...). */
function isPinterestCdnHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'pinimg.com' || h.endsWith('.pinimg.com');
}

function parse(url) {
  if (typeof url !== 'string' || !url) return null;
  try { return new URL(url); } catch { return null; }
}

/** Lower-cased extension of the URL's path, with jpeg folded to jpg; null if none. */
function rawExtension(u) {
  const m = /\.([a-z0-9]{2,5})$/i.exec(u.pathname);
  if (!m) return null;
  const ext = m[1].toLowerCase();
  return ext === 'jpeg' ? 'jpg' : ext;
}

/** The URL's extension if it is an allowed media type, otherwise null. */
export function allowedExtension(url) {
  const u = parse(url);
  if (!u) return null;
  const ext = rawExtension(u);
  return ext && (ALLOWED_EXT.has(ext) || (ext === 'jpg')) ? ext : null;
}

/**
 * True only for an https URL on Pinterest's CDN, with no embedded credentials,
 * pointing at an allowed media type.
 */
export function isAllowedMediaUrl(url) {
  const u = parse(url);
  if (!u) return false;
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (!isPinterestCdnHost(u.hostname)) return false;
  return allowedExtension(url) !== null;
}

/** Filter a list down to the URLs that pass, keeping order and dropping repeats. */
export function safeUrlList(urls) {
  const out = [];
  const seen = new Set();
  for (const url of urls || []) {
    if (!isAllowedMediaUrl(url) || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}
