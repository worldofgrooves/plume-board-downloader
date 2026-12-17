// Executes the real content script inside a mocked Pinterest page so we test
// actual behaviour (pagination, end-of-feed, sections, fallback) — not just syntax.
import fs from 'node:fs';
import vm from 'node:vm';

export function loadContentScript({
  pins, sections = [], boards = [], failResources = new Set(), pageHtml = {},
  failAfter = {},                 // { BoardFeed: 1 } -> first call succeeds, later calls 403
  pageImages = [],                // fake <img> elements the DOM engine can see
  pathname = '/denver/moodboard/',
  declaredPinCount = null,        // what Pinterest CLAIMS the board holds (defaults to the real count)
}) {
  const calls = [];
  const callCounts = {};
  const messages = [];
  let onConnectHandler = null;
  const listeners = [];

  const PWS = JSON.stringify({
    appVersion: 'a633f5f',
    initialHandlerId: 'www/[username]/[slug].js',
    context: { is_authenticated: true, user: { username: 'denver' } },
  });

  // --- minimal DOM ---
  const el = (text) => ({ textContent: text, trim: () => text });
  const doc = {
    getElementById: (id) => (id === '__PWS_DATA__' ? { textContent: PWS } : null),
    querySelector: (sel) => (pageHtml[sel] ? el(pageHtml[sel]) : null),
    querySelectorAll: () => pageImages,
    title: pageHtml.title || 'Board | Pinterest',
    addEventListener: () => {},
    documentElement: { scrollHeight: 2000 },
    body: { appendChild: () => {} },
    createElement: () => ({ style: {}, addEventListener: () => {}, appendChild: () => {} }),
  };

  const paginated = (key, page) => {
    const all = pins[key] || [];
    const size = 25;
    const start = page * size;
    const slice = all.slice(start, start + size);
    const more = start + size < all.length;
    // Mirror the real end-of-feed behaviour we observed: bookmark simply vanishes.
    return { data: slice, ...(more ? { bookmark: `bm-${key}-${page + 1}` } : {}) };
  };

  const sandbox = {
    console,
    setTimeout: (fn) => fn(),           // collapse pacing delays
    clearTimeout: () => {},
    Promise, JSON, Math, Date, Number, String, Array, Object, Error, RegExp, Set, Map, URL,
    document: doc,
    location: { pathname, search: '', href: `https://www.pinterest.com${pathname}` },
    window: { scrollBy: () => {}, scrollTo: () => {}, innerHeight: 900, addEventListener: () => {} },
    async fetch(url) {
      const m = /\/resource\/(\w+)Resource\/get\//.exec(url);
      const resource = m ? m[1] : '?';
      const data = JSON.parse(decodeURIComponent((/[?&]data=([^&]+)/.exec(url) || [])[1] || '{}'));
      const opts = data.options || {};
      calls.push({ resource, options: opts });

      callCounts[resource] = (callCounts[resource] || 0) + 1;
      const failsNow = failResources.has(resource)
        || (resource in failAfter && callCounts[resource] > failAfter[resource]);
      if (failsNow) {
        return { ok: false, status: 403, headers: { get: () => null }, async text() { return 'denied'; } };
      }
      let rr;
      if (resource === 'Board') {
        rr = { data: { id: 'B1', name: 'Moodboard', url: '/denver/moodboard/', pin_count: declaredPinCount ?? (pins.board || []).length, section_count: sections.length } };
      } else if (resource === 'BoardSections') {
        rr = { data: sections };
      } else if (resource === 'Boards') {
        rr = { data: boards };
      } else {
        const key = resource === 'BoardFeed' ? 'board'
          : resource === 'BoardSectionPins' ? `section:${opts.section_id}`
          : resource === 'BaseSearch' ? 'search'
          : resource === 'UserActivityPins' ? 'created'
          : resource === 'Pin' ? 'pin' : 'board';
        if (resource === 'Pin') rr = { data: (pins.pin || [])[0] };
        else {
          const page = opts.bookmarks ? Number(String(opts.bookmarks[0]).split('-').pop()) : 0;
          rr = paginated(key, page);
        }
      }
      return { ok: true, status: 200, headers: { get: () => null }, async json() { return { resource_response: rr }; } };
    },
    chrome: {
      runtime: {
        onConnect: { addListener: (fn) => { onConnectHandler = fn; } },
        onMessage: { addListener: (fn) => listeners.push(fn) },
        sendMessage: () => {},
      },
      storage: { local: { get: async () => ({ settings: { showInPageButton: false } }) } },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync('src/content/content.js', 'utf8'), sandbox, { filename: 'content.js' });

  const port = { name: 'plm-crawl', _handlers: [], postMessage: (m) => messages.push(m),
    onMessage: { addListener(fn) { port._handlers.push(fn); } } };
  onConnectHandler(port);

  return {
    calls, messages, port,
    async crawl(target, options = {}) {
      const done = new Promise((resolve) => {
        const t = setInterval(() => {
          const end = messages.find((m) => m.type === 'plm:crawl-done' || m.type === 'plm:crawl-error');
          if (end) { clearInterval(t); resolve(end); }
        }, 1);
      });
      port._handlers.forEach((h) => h({ type: 'plm:crawl', jobId: 'j1', target, options: { requestDelayMs: 0, ...options } }));
      return done;
    },
  };
}

export const mkPins = (n, prefix = 'p') => Array.from({ length: n }, (_, i) => ({
  id: `${prefix}${i + 1}`,
  images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/cc/${prefix}${i + 1}.jpg`, width: 1200, height: 800 } },
  description: `Pin ${i + 1}`,
}));
