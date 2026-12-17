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

console.log('\n-- a section that cannot be read is reported, never silently dropped --');
{
  // Reproduction from the review: 10 board pins read fine, the section 403s.
  // The crawl used to fall back to scrolling the page, find nothing, and report
  // "done, 10 pins" — the failed section simply disappeared from the outcome.
  const h = loadContentScript({
    pins: { board: mkPins(10, 'b'), 'section:S1': mkPins(10, 's') },
    sections: [{ id: 'S1', title: 'Organic Cotton', slug: 'organic-cotton' }],
    failResources: new Set(['BoardSectionPins']),
  });
  const end = await h.crawl({ kind: 'board', username: 'denver', boardSlug: 'moodboard' }, { engine: 'auto' });
  ok(end.type === 'plm:crawl-done', 'the crawl still completes with what it could read', end.error);
  ok(pinsFrom(h.messages).length === 10, 'the 10 board pins are kept', String(pinsFrom(h.messages).length));
  ok(Array.isArray(end.partial) && end.partial.length === 1, 'the unreadable section is reported as partial', JSON.stringify(end.partial));
  ok(/Organic Cotton/.test(end.partial?.[0]?.feed || ''), 'and named', JSON.stringify(end.partial));
  ok(!h.messages.some((m) => /falling back/i.test(m.text || '')), 'with no pointless fallback to page scrolling');
}

console.log('\n-- a board feed that fails part-way is reported, not mixed with scraped pins --');
{
  const h = loadContentScript({ pins: { board: mkPins(60) }, failAfter: { BoardFeed: 1 } });
  const end = await h.crawl({ kind: 'board', username: 'denver', boardSlug: 'moodboard' }, { engine: 'auto' });
  ok(end.type === 'plm:crawl-done', 'completes', end.error);
  ok(pinsFrom(h.messages).length === 25, 'keeps the first page it read', String(pinsFrom(h.messages).length));
  ok(end.partial?.length >= 1 && /board/i.test(end.partial[0].feed), 'reports the board feed as incomplete', JSON.stringify(end.partial));
  ok(!h.messages.some((m) => m.source === 'dom'), 'never merges in DOM-scraped pins');
}

console.log('\n-- DOM fallback only runs on the page being downloaded --');
{
  // The tab navigated to another board mid-job. Scrolling THAT page would
  // harvest the wrong board's pins under this board's name.
  const h = loadContentScript({
    pins: { board: mkPins(5) }, failResources: new Set(['BoardFeed']),
    pathname: '/denver/some-other-board/',
    pageImages: [{ currentSrc: 'https://i.pinimg.com/236x/aa/bb/cc/aabbccddeeff00112233445566778899.jpg', src: '', alt: 'x', naturalWidth: 10, naturalHeight: 10, closest: () => null }],
  });
  const end = await h.crawl({ kind: 'board', username: 'denver', boardSlug: 'moodboard' }, { engine: 'auto' });
  ok(end.type === 'plm:crawl-error' && /no longer on|navigated|different page/i.test(end.error || ''), 'refuses, with a clear reason', end.error || end.type);
  ok(pinsFrom(h.messages).length === 0, 'and emits nothing from the wrong page');
}

console.log('\n-- the DOM engine checks the real host, not a substring --');
{
  const img = (src) => ({ currentSrc: src, src, alt: 'pin', naturalWidth: 100, naturalHeight: 100,
    closest: () => ({ getAttribute: () => '/pin/123/' }) });
  const h = loadContentScript({
    pins: {}, pathname: '/denver/moodboard/',
    pageImages: [
      img('https://i.pinimg.com/236x/aa/bb/cc/aabbccddeeff00112233445566778899.jpg'),          // genuine
      img('https://evil.example/pinimg.com/report.html'),                                       // pinimg.com in the PATH
      img('https://evil.example/x.jpg?ref=i.pinimg.com'),                                       // ... in the query
      img('https://i.pinimg.com.evil.example/236x/aa/bb/cc/00112233445566778899aabbccddeeff.jpg'), // lookalike host
      img('http://i.pinimg.com/236x/aa/bb/cc/ffeeddccbbaa99887766554433221100.jpg'),           // not https
    ],
  });
  await h.crawl({ kind: 'board', username: 'denver', boardSlug: 'moodboard' }, { engine: 'dom' });
  const harvested = h.messages.filter((m) => m.type === 'plm:crawl-pins').flatMap((m) => m.harvested || []);
  ok(harvested.length === 1, 'only the genuine Pinterest image is harvested', JSON.stringify(harvested.map((x) => x.url)));
  ok(/^https:\/\/i\.pinimg\.com\//.test(harvested[0]?.url || ''), 'and it is the genuine one', harvested[0]?.url);
}

console.log('\n-- one pin budget covers a board and all its sections --');
{
  const h = loadContentScript({
    pins: { board: mkPins(10, 'b'), 'section:S1': mkPins(30, 'x'), 'section:S2': mkPins(5, 'y') },
    sections: [{ id: 'S1', title: 'One', slug: 'one' }, { id: 'S2', title: 'Two', slug: 'two' }],
  });
  const end = await h.crawl({ kind: 'board', username: 'denver', boardSlug: 'moodboard' }, { maxPins: 20 });
  ok(end.type === 'plm:crawl-done', 'completes', end.error);
  ok(pinsFrom(h.messages).length === 20, 'exactly 20 pins, however many pages that spans (was: up to 40)', String(pinsFrom(h.messages).length));
  ok(!end.partial?.length, 'a cap the user asked for is not an error', JSON.stringify(end.partial));
}

console.log('\n-- a search with no limit set stops at a stated default, not silently --');
{
  const h = loadContentScript({ pins: { search: mkPins(525, 'q') } });
  const end = await h.crawl({ kind: 'search', query: 'chair' }, { maxPins: 0 });
  ok(pinsFrom(h.messages).length === 500, 'stops at 500', String(pinsFrom(h.messages).length));
  ok(end.notes?.some((n) => /500/.test(n)), 'and says so', JSON.stringify(end.notes));
  ok(!end.partial?.length, 'without calling it a failure', JSON.stringify(end.partial));
}

console.log('\n-- a feed that ends far short of the board\'s own pin count is flagged --');
{
  // Pinterest says the board holds 60 pins but the feed ended after 25 with no
  // error. That is the shape of a silent truncation, so it must be visible.
  const h = loadContentScript({ pins: { board: mkPins(25) }, declaredPinCount: 60 });
  const end = await h.crawl({ kind: 'board', username: 'denver', boardSlug: 'moodboard' }, {});
  ok(end.type === 'plm:crawl-done', 'completes', end.error);
  ok(end.notes?.some((n) => /60/.test(n) && /25/.test(n)), 'a note states both numbers', JSON.stringify(end.notes));
}
{
  // Pinterest's count is routinely off by a pin or two (deleted pins), as on the
  // live boards: 51 declared / 50 returned. That must NOT raise an alarm.
  const h = loadContentScript({ pins: { board: mkPins(50) }, declaredPinCount: 51 });
  const end = await h.crawl({ kind: 'board', username: 'denver', boardSlug: 'moodboard' }, {});
  ok(!end.notes?.length, 'a one-pin difference is not flagged', JSON.stringify(end.notes));
}
{
  // The user asked for 10 of 60: stopping early is what they wanted.
  const h = loadContentScript({ pins: { board: mkPins(60) }, declaredPinCount: 60 });
  const end = await h.crawl({ kind: 'board', username: 'denver', boardSlug: 'moodboard' }, { maxPins: 10 });
  ok(!end.notes?.length, 'a requested cap is not flagged', JSON.stringify(end.notes));
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
