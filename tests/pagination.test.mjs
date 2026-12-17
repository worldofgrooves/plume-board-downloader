// Pagination must always terminate, and must say so when it stopped early.
//
//   echo  — the server echoes the request cursor back in `options.bookmarks` but
//           never supplies a fresh top-level bookmark. That is Pinterest's real
//           end-of-feed signal (a missing bookmark); trusting the echo instead
//           once turned a 50-pin board into 9,975 duplicate pins and ran forever.
//   same  — the server returns the SAME top-level bookmark on every page. The
//           feed is stuck, not finished, so the result is incomplete and must be
//           reported as such rather than as a clean "done".
import fs from 'node:fs';
import vm from 'node:vm';

let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };

async function scenario(mode) {
  const PWS = JSON.stringify({ appVersion: 'a1', initialHandlerId: 'h', context: { is_authenticated: true, user: { username: 'd' } } });
  let calls = 0;
  const messages = [];
  let onConnect = null;

  const sandbox = {
    console, Promise, JSON, Math, Date, Number, String, Array, Object, Error, RegExp, Set, Map, URL,
    setTimeout: (fn) => fn(), clearTimeout: () => {},
    document: {
      getElementById: (id) => (id === '__PWS_DATA__' ? { textContent: PWS } : null),
      querySelector: () => null, querySelectorAll: () => [],
      title: 't', addEventListener: () => {}, documentElement: { scrollHeight: 100 },
      body: { appendChild: () => {} }, createElement: () => ({ style: {}, addEventListener() {}, appendChild() {} }),
    },
    location: { pathname: '/d/b/', search: '', href: 'https://www.pinterest.com/d/b/' },
    window: { scrollBy: () => {}, scrollTo: () => {}, innerHeight: 800, addEventListener: () => {} },
    async fetch(url) {
      const resource = /\/resource\/(\w+)Resource\/get\//.exec(url)[1];
      const data = JSON.parse(decodeURIComponent((/[?&]data=([^&]+)/.exec(url) || [])[1] || '{}'));
      const opts = data.options || {};
      calls++;
      if (calls > 400) throw new Error('RUNAWAY: exceeded 400 requests — paginate did not terminate');
      let rr;
      if (resource === 'Board') {
        rr = { data: { id: 'B1', name: 'B', url: '/d/b/', pin_count: 50, section_count: 0 } };
      } else {
        rr = {
          data: Array.from({ length: 25 }, (_, i) => ({
            id: `p${calls}_${i}`,
            images: { orig: { url: `https://i.pinimg.com/originals/a/b/c/${calls}_${i}.jpg`, width: 10, height: 10 } },
          })),
        };
        if (mode === 'echo') rr.options = { bookmarks: [opts.bookmarks ? opts.bookmarks[0] : 'CURSOR-1'] };
        if (mode === 'same') rr.bookmark = 'STUCK';
      }
      return { ok: true, status: 200, headers: { get: () => null }, async json() { return { resource_response: rr }; } };
    },
    chrome: {
      runtime: { onConnect: { addListener: (f) => { onConnect = f; } }, onMessage: { addListener() {} }, sendMessage() {} },
      storage: { local: { get: async () => ({ settings: { showInPageButton: false } }) } },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync('src/content/content.js', 'utf8'), sandbox, { filename: 'content.js' });

  const port = { name: 'plm-crawl', _h: [], postMessage: (m) => messages.push(m), onMessage: { addListener(f) { port._h.push(f); } } };
  onConnect(port);

  const done = new Promise((resolve) => {
    const t = setInterval(() => {
      const end = messages.find((m) => m.type === 'plm:crawl-done' || m.type === 'plm:crawl-error');
      if (end) { clearInterval(t); resolve(end); }
    }, 1);
  });
  port._h.forEach((h) => h({
    type: 'plm:crawl', jobId: 'j1',
    target: { kind: 'board', username: 'd', boardSlug: 'b' },
    options: { requestDelayMs: 0, maxPins: 0, engine: 'api' },
  }));
  const end = await done;
  const pins = messages.filter((m) => m.type === 'plm:crawl-pins').reduce((n, m) => n + (m.pins?.length || 0), 0);
  return { calls, pins, end };
}

console.log('\n-- echoed cursor, no top-level bookmark --');
{
  const r = await scenario('echo');
  const runaway = r.end.type === 'plm:crawl-error' && /RUNAWAY/.test(r.end.error || '');
  ok(!runaway, 'terminates instead of re-fetching the same page forever', r.end.error);
  ok(r.calls < 10 && r.pins <= 50, 'and issues only a handful of requests', `${r.calls} calls, ${r.pins} pins`);
  ok(r.end.type === 'plm:crawl-done', 'finishes normally', r.end.type);
}

console.log('\n-- the same bookmark returned every time --');
{
  const r = await scenario('same');
  ok(r.end.type === 'plm:crawl-done', 'stops and completes', r.end.type + ' ' + (r.end.error || ''));
  ok(r.calls < 10, 'after only a few requests', String(r.calls));
  ok(Array.isArray(r.end.partial) && r.end.partial.length === 1, 'and reports the feed as incomplete, not as a clean success', JSON.stringify(r.end.partial));
  ok(/same page|stopped early/i.test(r.end.partial?.[0]?.error || ''), 'with a reason', r.end.partial?.[0]?.error);
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
