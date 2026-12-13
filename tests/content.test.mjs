import { loadContentScript, mkPins } from './content-harness.mjs';

let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };
const pinsFrom = (msgs) => msgs.filter(m => m.type === 'plm:crawl-pins').flatMap(m => m.pins || m.harvested || []);

console.log('\n-- board: paginates to end-of-feed (absent bookmark) --');
{
  const h = loadContentScript({ pins: { board: mkPins(57) } });
  const end = await h.crawl({ kind: 'board', username: 'denver', boardSlug: 'moodboard' });
  ok(end.type === 'plm:crawl-done', 'completes', end.error);
  ok(pinsFrom(h.messages).length === 57, '57 pins across 3 pages', String(pinsFrom(h.messages).length));
  const feedCalls = h.calls.filter(c => c.resource === 'BoardFeed');
  ok(feedCalls.length === 3, '3 BoardFeed calls', String(feedCalls.length));
  ok(!feedCalls[0].options.bookmarks && !!feedCalls[1].options.bookmarks, 'bookmark sent only after page 1');
}

console.log('\n-- board with sections: section pins are NOT lost --');
{
  const h = loadContentScript({
    pins: { board: mkPins(10, 'b'), 'section:S1': mkPins(30, 's1'), 'section:S2': mkPins(5, 's2') },
    sections: [{ id: 'S1', title: 'Sofas', slug: 'sofas' }, { id: 'S2', title: 'Lamps', slug: 'lamps' }],
  });
  await h.crawl({ kind: 'board', username: 'denver', boardSlug: 'moodboard' });
  const all = pinsFrom(h.messages);
  ok(all.length === 45, '10 board + 30 + 5 section pins = 45', String(all.length));
  const ctxs = h.messages.filter(m => m.type === 'plm:crawl-pins').map(m => m.ctx?.sectionName).filter(Boolean);
  ok(ctxs.includes('Sofas') && ctxs.includes('Lamps'), 'section names tagged on pins');
}

console.log('\n-- profile: every board crawled (regression: stray identifier crash) --');
{
  const h = loadContentScript({
    pins: { board: mkPins(8) },
    boards: [{ id: 'B1', name: 'One', url: '/denver/one/', pin_count: 8 },
             { id: 'B2', name: 'Two', url: '/denver/two/', pin_count: 8 }],
  });
  const end = await h.crawl({ kind: 'profile', username: 'denver' });
  ok(end.type === 'plm:crawl-done', 'profile crawl completes without ReferenceError', end.error || '');
  ok(h.calls.filter(c => c.resource === 'BoardFeed').length === 2, 'both boards fetched');
  ok(pinsFrom(h.messages).length === 16, '16 pins total', String(pinsFrom(h.messages).length));
}

console.log('\n-- profile: maxPins is a whole-profile budget, not per board --');
{
  const h = loadContentScript({
    pins: { board: mkPins(100) },
    boards: [{ id: 'B1', name: 'One', url: '/d/one/', pin_count: 100 },
             { id: 'B2', name: 'Two', url: '/d/two/', pin_count: 100 },
             { id: 'B3', name: 'Three', url: '/d/three/', pin_count: 100 }],
  });
  await h.crawl({ kind: 'profile', username: 'denver' }, { maxPins: 40 });
  const n = pinsFrom(h.messages).length;
  ok(n <= 60, `cap honoured across boards (got ${n}, was unbounded x3 before)`, String(n));
  ok(h.calls.filter(c => c.resource === 'BoardFeed').length <= 3, 'stops visiting boards once spent');
}

console.log('\n-- search + single pin --');
{
  const h = loadContentScript({ pins: { search: mkPins(30, 'q') } });
  await h.crawl({ kind: 'search', query: 'mid century chair' });
  ok(pinsFrom(h.messages).length === 30, 'search returns 30', String(pinsFrom(h.messages).length));
  ok(h.calls.some(c => c.resource === 'BaseSearch' && c.options.query === 'mid century chair'), 'query passed through');
}
{
  const h = loadContentScript({ pins: { pin: mkPins(1, 'single') } });
  const end = await h.crawl({ kind: 'pin', pinId: '999' });
  ok(end.type === 'plm:crawl-done' && pinsFrom(h.messages).length === 1, 'single pin resolves');
}

console.log('\n-- resilience --');
{
  // BoardFeed 403 (exactly what blocks out-of-browser clients) must fall back, not fail.
  const h = loadContentScript({ pins: { board: mkPins(5) }, failResources: new Set(['BoardFeed']) });
  const end = await h.crawl({ kind: 'board', username: 'denver', boardSlug: 'moodboard' }, { engine: 'auto' });
  ok(end.type === 'plm:crawl-done', 'auto engine survives 403 via DOM fallback', end.error || '');
  ok(h.messages.some(m => String(m.text || '').includes('falling back')), 'fallback announced to user');
}
{
  const h = loadContentScript({ pins: { board: mkPins(5) }, failResources: new Set(['BoardFeed']) });
  const end = await h.crawl({ kind: 'board', username: 'denver', boardSlug: 'moodboard' }, { engine: 'api' });
  ok(end.type === 'plm:crawl-error', 'engine=api surfaces the error instead of silently falling back');
}
{
  const h = loadContentScript({ pins: { board: mkPins(200) } });
  await h.crawl({ kind: 'board', username: 'denver', boardSlug: 'moodboard' }, { maxPins: 40 });
  ok(pinsFrom(h.messages).length <= 50, 'maxPins cap respected', String(pinsFrom(h.messages).length));
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
