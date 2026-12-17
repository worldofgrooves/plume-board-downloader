// Small dependency-free helpers shared by the worker, manager and offscreen doc.

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Characters Windows/macOS reject in filenames, plus control chars. */
const ILLEGAL = /[<>:"/\\|?*\x00-\x1f]/g;
const RESERVED_WIN = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/**
 * Make a string safe for use as a single path segment.
 * Never returns an empty string, so callers can rely on a usable segment.
 */
export function sanitizeSegment(input, { maxLength = 80, maxBytes = 200, fallback = 'untitled' } = {}) {
  let s = String(input ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    // A slash inside a NAME is punctuation, not a folder separator: a board
    // called "AC/DC" must stay one folder. Folder structure comes only from the
    // slashes in the template itself.
    .replace(/[\\/]+/g, '-')
    .replace(ILLEGAL, '')
    .replace(/\s+/g, ' ')
    .trim()
    // Trailing dots/spaces are silently stripped by Windows; do it ourselves so
    // the name we record matches the name on disk.
    .replace(/[. ]+$/, '');

  if (s.length > maxLength) s = s.slice(0, maxLength).replace(/[. ]+$/, '');
  // Filesystems limit BYTES per name (255), not characters: 95 CJK characters is
  // 285 bytes. maxBytes leaves room for an extension and a " (12)" suffix.
  s = truncateBytes(s, maxBytes).replace(/[. ]+$/, '');
  if (!s || RESERVED_WIN.test(s)) s = fallback;
  return s;
}

/** Longest prefix of `s` that fits in `maxBytes` of UTF-8, never splitting a character. */
export function truncateBytes(s, maxBytes) {
  let used = 0;
  let out = '';
  for (const ch of s) {                       // iterates code points, so surrogate pairs stay whole
    const cp = ch.codePointAt(0);
    const n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (used + n > maxBytes) break;
    used += n;
    out += ch;
  }
  return out;
}

/** Zero-pad `n` to at least `width` digits. */
export const pad = (n, width) => String(n).padStart(width, '0');

/** Deterministic short hash — used to disambiguate otherwise-identical filenames. */
export function shortHash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * Retry with exponential backoff and jitter.
 * `shouldRetry` decides per-error; throwing out of it aborts immediately.
 */
export async function withRetry(fn, {
  attempts = 4,
  baseDelay = 600,
  maxDelay = 15000,
  shouldRetry = () => true,
  onRetry = null,
} = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt === attempts || !shouldRetry(err, attempt)) break;
      // Honour an explicit Retry-After when the server sent one.
      const retryAfterMs = Number(err?.retryAfterSeconds) * 1000;
      const backoff = Math.min(baseDelay * 2 ** (attempt - 1), maxDelay);
      const delay = Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Math.min(retryAfterMs, maxDelay)
        : backoff + Math.random() * backoff * 0.3;
      onRetry?.(err, attempt, delay);
      await sleep(delay);
    }
  }
  throw lastErr;
}

/**
 * Run `worker` over `items` with bounded concurrency, preserving result order.
 * Rejections are captured as `{ ok:false, error }` so one bad item can't sink the batch.
 */
export async function pooled(items, limit, worker, { signal } = {}) {
  const list = [...items];
  const results = new Array(list.length);
  let cursor = 0;

  const run = async () => {
    while (cursor < list.length) {
      if (signal?.aborted) return;
      const i = cursor++;
      try {
        results[i] = { ok: true, value: await worker(list[i], i) };
      } catch (error) {
        results[i] = { ok: false, error, item: list[i] };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, run));
  return results;
}

/** Simple token-bucket-ish pacer: guarantees >= `minInterval` ms between calls. */
export function createPacer(minInterval) {
  let last = 0;
  return async function pace() {
    const wait = last + minInterval - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
  };
}
