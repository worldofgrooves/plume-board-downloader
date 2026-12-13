/**
 * Plume Board Downloader — content script (page transport).
 *
 * Runs same-origin inside a Pinterest tab. This matters: Pinterest's
 * /resource/ endpoints reject out-of-browser callers (403 "Invalid Resource
 * Request"), but accept the identical request issued from the page's own
 * origin with the page's cookies. So all crawling happens here and results are
 * streamed to the service worker over a long-lived port.
 *
 * Two engines:
 *   api — paginate Pinterest's own resource endpoints (fast, complete, rich metadata)
 *   dom — scroll the masonry grid and harvest what renders (slower, but survives
 *         any API change because it reads exactly what the user can see)
 *
 * Content scripts can't be ES modules, so this file is deliberately self-contained.
 */
(() => {
  'use strict';

  if (window.__PLM_PINTEREST_DL__) return;
  window.__PLM_PINTEREST_DL__ = true;

  const MSG = {
    CRAWL: 'plm:crawl',
    PROBE: 'plm:probe',
    CANCEL_CRAWL: 'plm:cancel-crawl',
    CRAWL_PROGRESS: 'plm:crawl-progress',
    CRAWL_PINS: 'plm:crawl-pins',
    CRAWL_DONE: 'plm:crawl-done',
    CRAWL_ERROR: 'plm:crawl-error',
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cancelled = new Set();

  // ---------------------------------------------------------------------------
  // Page state
  // ---------------------------------------------------------------------------

  /** Read Pinterest's bootstrap blob for the app version and route handler. */
  function readPageState() {
    const fallback = { appVersion: '', handler: 'www/[username]/[slug].js', isAuth: false, username: '' };
    try {
      const el = document.getElementById('__PWS_DATA__');
      if (!el) return fallback;
      const data = JSON.parse(el.textContent);
      const ctx = data.context || {};
      return {
        appVersion: data.appVersion || ctx.app_version || '',
        handler: data.initialHandlerId || fallback.handler,
        isAuth: !!ctx.is_authenticated,
        username: ctx.user?.username || '',
      };
    } catch {
      return fallback;
    }
  }

  let pageState = readPageState();

  /** Pinterest returns these when a feed is exhausted. */
  function isEndBookmark(b) {
    // "Y2JOb25lO" is base64 for "cbNone;" — the encoded end-of-feed cursor.
    return !b || b === '-end-' || (typeof b === 'string' && b.startsWith('Y2JOb25lO'));
  }

  // ---------------------------------------------------------------------------
  // Resource API client
  // ---------------------------------------------------------------------------

  /** Turn an HTTP status into something a person can act on. */
  function describeStatus(status, resource) {
    switch (status) {
      case 401:
      case 403:
        return 'Pinterest refused the request. Sign in to Pinterest in this tab — '
          + 'secret and private boards are only visible to an account that can already see them.';
      case 404:
        return 'Pinterest has no such board, section or pin at this URL.';
      case 429:
        return 'Pinterest is rate-limiting this session. Wait a minute, or raise the '
          + 'delay between requests in Settings.';
      default:
        return status >= 500
          ? `Pinterest returned a server error (${status}). This is usually temporary.`
          : `${resource} request failed (HTTP ${status}).`;
    }
  }

  class ResourceError extends Error {
    constructor(message, status, retryAfterSeconds) {
      super(message);
      this.status = status;
      this.retryAfterSeconds = retryAfterSeconds;
    }
  }

  /**
   * Call one Pinterest resource endpoint.
   * Header set mirrors what the Pinterest SPA itself sends; omitting these is
   * what gets non-browser clients blocked.
   */
  async function callResource(resource, options, { handler, sourceUrl } = {}) {
    const data = JSON.stringify({ options, context: {} });
    const src = sourceUrl || location.pathname + location.search;
    const url = `/resource/${resource}Resource/get/`
      + `?source_url=${encodeURIComponent(src)}&data=${encodeURIComponent(data)}`;

    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: {
        'Accept': 'application/json, text/javascript, */*, q=0.01',
        'X-Requested-With': 'XMLHttpRequest',
        // Omit rather than send an empty version if the page blob was missing.
        ...(pageState.appVersion ? { 'X-APP-VERSION': pageState.appVersion } : {}),
        'X-Pinterest-AppState': 'active',
        'X-Pinterest-Source-Url': src,
        'X-Pinterest-PWS-Handler': handler || pageState.handler,
      },
    });

    if (!res.ok) {
      const retryAfter = Number(res.headers.get('Retry-After')) || undefined;
      throw new ResourceError(describeStatus(res.status, resource), res.status, retryAfter);
    }

    const json = await res.json();
    const rr = json?.resource_response;
    if (!rr) throw new ResourceError(`${resource}: malformed response`, res.status);
    if (rr.error) {
      throw new ResourceError(`${resource}: ${rr.error.message || 'resource error'}`, res.status);
    }
    return rr;
  }

  /** callResource with backoff on 429/5xx and transient network faults. */
  async function callResourceRetry(resource, options, meta, attempts = 4) {
    let lastErr;
    for (let i = 1; i <= attempts; i++) {
      try {
        return await callResource(resource, options, meta);
      } catch (err) {
        lastErr = err;
        const status = err.status;
        // 403/404 are terminal for this resource — retrying just burns quota.
        const retryable = !status || status === 429 || status >= 500;
        if (!retryable || i === attempts) break;
        const wait = err.retryAfterSeconds
          ? err.retryAfterSeconds * 1000
          : Math.min(1000 * 2 ** (i - 1), 12000) * (1 + Math.random() * 0.3);
        await sleep(wait);
      }
    }
    throw lastErr;
  }

  // ---------------------------------------------------------------------------
  // Feed pagination
  // ---------------------------------------------------------------------------

  /**
   * Walk a bookmark-paginated feed, invoking `onBatch` per page.
   * Stops on end-of-feed, cancellation, or the caller's pin cap.
   */
  /** Absolute ceiling so a malformed cursor can never spin forever. */
  const MAX_PAGES = 2000;          // 2000 x 25 = 50,000 pins
  const MAX_EMPTY_PAGES = 3;

  async function paginate({
    resource, baseOptions, handler, sourceUrl,
    onBatch, delayMs = 350, maxItems = 0, jobId,
  }) {
    let bookmark = null;
    let seen = 0;
    let pages = 0;
    let emptyRun = 0;
    const usedBookmarks = new Set();

    while (pages < MAX_PAGES) {
      if (cancelled.has(jobId)) return { seen, pages, stopped: 'cancelled' };

      const options = { ...baseOptions };
      if (bookmark) options.bookmarks = [bookmark];

      const rr = await callResourceRetry(resource, options, { handler, sourceUrl });
      const items = Array.isArray(rr.data) ? rr.data : [];
      pages += 1;
      seen += items.length;

      await onBatch(items, { pages, seen });

      // Only a NEW top-level bookmark advances the feed. `rr.options.bookmarks`
      // is the request we just sent echoed back, so trusting it re-fetches the
      // same page forever — a 50-pin board once yielded 9,975 duplicate pins.
      const next = rr.bookmark;
      if (isEndBookmark(next)) return { seen, pages, stopped: 'end' };
      if (usedBookmarks.has(next)) return { seen, pages, stopped: 'cursor-repeat' };
      usedBookmarks.add(next);
      bookmark = next;

      if (maxItems && seen >= maxItems) return { seen, pages, stopped: 'cap' };

      // An empty page can be a fully-filtered page rather than the end, but a
      // run of them means the feed is spent.
      emptyRun = items.length ? 0 : emptyRun + 1;
      if (emptyRun >= MAX_EMPTY_PAGES) return { seen, pages, stopped: 'empty' };

      if (delayMs) await sleep(delayMs);
    }
    return { seen, pages, stopped: 'page-limit' };
  }

  // ---------------------------------------------------------------------------
  // Target crawlers
  // ---------------------------------------------------------------------------

  async function resolveBoard(username, slug) {
    const rr = await callResourceRetry(
      'Board',
      { username, slug, field_set_key: 'detailed' },
      { handler: 'www/[username]/[slug].js', sourceUrl: `/${username}/${slug}/` },
    );
    const b = rr.data;
    if (!b?.id) throw new Error(`Board not found: ${username}/${slug}`);
    return b;
  }

  function boardFeedOptions(board) {
    return {
      board_id: board.id,
      board_url: board.url,
      currentFilter: -1,
      field_set_key: 'react_grid_pin',
      filter_section_pins: true,
      sort: 'default',
      layout: 'default',
      page_size: 25,
      redux_normalize_feed: true,
    };
  }

  async function crawlBoard(target, emit, opts) {
    const board = await resolveBoard(target.username, target.boardSlug);
    const ctx = { boardId: board.id, boardName: board.name };
    emit.status(`Reading “${board.name}” (${board.pin_count ?? '?'} pins)…`, { total: board.pin_count || 0 });

    await paginate({
      resource: 'BoardFeed',
      baseOptions: boardFeedOptions(board),
      handler: 'www/[username]/[slug].js',
      sourceUrl: board.url,
      delayMs: opts.requestDelayMs,
      maxItems: opts.maxPins,
      jobId: opts.jobId,
      onBatch: (items) => emit.pins(items, ctx),
    });

    // Section pins are excluded from the board feed (filter_section_pins), so
    // fetch them separately or a sectioned board silently loses most of its pins.
    if (opts.includeSections !== false && (board.section_count || 0) > 0) {
      const sections = await listSections(board.id);
      for (const section of sections) {
        if (cancelled.has(opts.jobId)) break;
        emit.status(`Reading section “${section.title}”…`);
        await crawlSectionPins(board, section, emit, opts);
      }
    }
  }

  async function listSections(boardId) {
    const rr = await callResourceRetry('BoardSections', { board_id: boardId }, {});
    return Array.isArray(rr.data) ? rr.data : [];
  }

  async function crawlSectionPins(board, section, emit, opts) {
    const ctx = { boardId: board.id, boardName: board.name, sectionName: section.title || section.slug };
    return paginate({
      resource: 'BoardSectionPins',
      baseOptions: {
        section_id: section.id,
        field_set_key: 'react_grid_pin',
        page_size: 25,
        redux_normalize_feed: true,
      },
      handler: 'www/[username]/[slug]/[sectionSlug].js',
      sourceUrl: `${board.url}${section.slug}/`,
      delayMs: opts.requestDelayMs,
      maxItems: opts.maxPins,
      jobId: opts.jobId,
      onBatch: (items) => emit.pins(items, ctx),
    });
  }

  async function crawlSection(target, emit, opts) {
    const board = await resolveBoard(target.username, target.boardSlug);
    const sections = await listSections(board.id);
    const match = sections.find(
      (s) => s.slug === target.sectionSlug
        || String(s.title || '').toLowerCase() === String(target.sectionSlug).replace(/-/g, ' ').toLowerCase(),
    );
    if (!match) throw new Error(`Section not found: ${target.sectionSlug}`);
    emit.status(`Reading section “${match.title}”…`);
    await crawlSectionPins(board, match, emit, opts);
  }

  async function crawlProfile(target, emit, opts) {
    emit.status(`Listing boards for @${target.username}…`);
    const boards = [];
    await paginate({
      resource: 'Boards',
      baseOptions: {
        username: target.username,
        field_set_key: 'profile_grid_item',
        sort: 'last_pinned_to',
        page_size: 25,
      },
      handler: 'www/[username].js',
      sourceUrl: `/${target.username}/`,
      delayMs: opts.requestDelayMs,
      jobId: opts.jobId,
      onBatch: (items) => { boards.push(...items.filter((b) => b?.id)); },
    });

    emit.status(`Found ${boards.length} boards. Reading pins…`);
    // maxPins is a budget for the whole profile, not per board — spending it
    // per board meant a cap of 100 could crawl 100 x (number of boards).
    let budget = opts.maxPins || 0;
    const spend = (r) => { if (budget) budget = Math.max(0, budget - (r?.seen || 0)); };

    for (const b of boards) {
      if (cancelled.has(opts.jobId)) break;
      if (opts.maxPins && budget <= 0) break;
      emit.status(`Board “${b.name}”…`);
      const ctx = { boardId: b.id, boardName: b.name };
      spend(await paginate({
        resource: 'BoardFeed',
        baseOptions: boardFeedOptions(b),
        handler: 'www/[username]/[slug].js',
        sourceUrl: b.url,
        delayMs: opts.requestDelayMs,
        maxItems: budget,
        jobId: opts.jobId,
        onBatch: (items) => emit.pins(items, ctx),
      }));
      if ((b.section_count || 0) > 0 && (!opts.maxPins || budget > 0)) {
        for (const section of await listSections(b.id)) {
          if (cancelled.has(opts.jobId)) break;
          if (opts.maxPins && budget <= 0) break;
          spend(await crawlSectionPins(b, section, emit, { ...opts, maxPins: budget }));
        }
      }
    }
  }

  async function crawlCreated(target, emit, opts) {
    emit.status(`Reading pins created by @${target.username}…`);
    await paginate({
      resource: 'UserActivityPins',
      baseOptions: { username: target.username, field_set_key: 'grid_item', page_size: 25 },
      handler: 'www/[username]/_created.js',
      sourceUrl: `/${target.username}/_created/`,
      delayMs: opts.requestDelayMs,
      maxItems: opts.maxPins,
      jobId: opts.jobId,
      onBatch: (items) => emit.pins(items, { boardName: `${target.username} — created` }),
    });
  }

  async function crawlSearch(target, emit, opts) {
    emit.status(`Searching “${target.query}”…`);
    await paginate({
      resource: 'BaseSearch',
      baseOptions: {
        applied_filters: null, append_search_metadata: true, auto_correction_disabled: false,
        query: target.query, scope: 'pins', rs: 'typed', page_size: 25, redux_normalize_feed: true,
      },
      handler: 'www/search/[scope].js',
      sourceUrl: `/search/pins/?q=${encodeURIComponent(target.query)}`,
      delayMs: opts.requestDelayMs,
      maxItems: opts.maxPins || 500,
      jobId: opts.jobId,
      onBatch: (items) => emit.pins(items.filter((p) => p?.id), { boardName: `Search — ${target.query}` }),
    });
  }

  async function crawlPin(target, emit) {
    emit.status(`Reading pin ${target.pinId}…`);
    const rr = await callResourceRetry(
      'Pin',
      { id: target.pinId, field_set_key: 'detailed', fetch_visual_search_objects: false },
      { handler: 'www/pin/[id].js', sourceUrl: `/pin/${target.pinId}/` },
    );
    const pin = rr.data;
    if (!pin) throw new Error('Pin not found');
    await emit.pins([pin], { boardName: pin.board?.name || 'Pins' });
  }

  // ---------------------------------------------------------------------------
  // DOM harvest engine (fallback)
  // ---------------------------------------------------------------------------

  /**
   * Scroll the virtualised grid and collect pins as they render.
   * Pinterest unmounts off-screen pins, so we sample continuously rather than
   * reading the DOM once at the end.
   */
  async function harvestDom(emit, opts) {
    const found = new Map();
    let idleRounds = 0;
    let lastHeight = 0;

    const sample = () => {
      let added = 0;
      for (const img of document.querySelectorAll('img[src*="pinimg.com"], img[srcset*="pinimg.com"]')) {
        const src = img.currentSrc || img.src;
        if (!src || /\/(?:75x75_RS|30x30|avatars|user_)/i.test(src)) continue; // avatars, not pins

        const anchor = img.closest('a[href*="/pin/"]');
        const href = anchor?.getAttribute('href') || '';
        const pinId = (href.match(/\/pin\/(\d+)/) || [])[1] || '';
        // Key on the image hash so the same pin sampled twice collapses.
        const key = (src.match(/\/([0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{32})\./i) || [])[1] || src;
        if (found.has(key)) continue;

        found.set(key, {
          pinId, url: src, alt: img.alt || '',
          title: img.alt || '',
          width: Number(img.naturalWidth) || 0,
          height: Number(img.naturalHeight) || 0,
        });
        added++;
      }
      return added;
    };

    const boardName = document.querySelector('[data-test-id="board-title"]')?.textContent?.trim()
      || document.title.replace(/\s*\|\s*Pinterest.*$/i, '').trim()
      || 'Pinterest';

    emit.status('Scrolling to load pins (DOM mode)…');

    while (idleRounds < 4) {
      if (cancelled.has(opts.jobId)) break;
      const added = sample();
      emit.status(`Scrolling… ${found.size} pins found`, { collected: found.size });

      if (opts.maxPins && found.size >= opts.maxPins) break;

      window.scrollBy({ top: Math.max(window.innerHeight * 0.85, 600), behavior: 'instant' });
      await sleep(650);

      const h = document.documentElement.scrollHeight;
      // No new pins AND no growth in page height => we've hit the bottom.
      if (added === 0 && h === lastHeight) idleRounds++; else idleRounds = 0;
      lastHeight = h;
    }
    sample();

    await emit.harvested([...found.values()], { boardName });
    return found.size;
  }

  // ---------------------------------------------------------------------------
  // Job runner
  // ---------------------------------------------------------------------------

  async function runCrawl(port, msg) {
    const { jobId, target, options } = msg;
    const opts = { requestDelayMs: 350, maxPins: 0, engine: 'auto', ...options, jobId };
    pageState = readPageState();

    let pinCount = 0;
    const emit = {
      status(text, extra = {}) {
        port.postMessage({ type: MSG.CRAWL_PROGRESS, jobId, text, ...extra });
      },
      async pins(rawPins, ctx) {
        const list = (rawPins || []).filter((p) => p && (p.id || p.node_id));
        if (!list.length) return;
        pinCount += list.length;
        port.postMessage({ type: MSG.CRAWL_PINS, jobId, source: 'api', pins: list, ctx, collected: pinCount });
      },
      async harvested(items, ctx) {
        pinCount += items.length;
        port.postMessage({ type: MSG.CRAWL_PINS, jobId, source: 'dom', harvested: items, ctx, collected: pinCount });
      },
    };

    const runApi = async () => {
      switch (target.kind) {
        case 'board':           return crawlBoard(target, emit, opts);
        case 'section':         return crawlSection(target, emit, opts);
        case 'profile':         return crawlProfile(target, emit, opts);
        case 'profile_created': return crawlCreated(target, emit, opts);
        case 'search':          return crawlSearch(target, emit, opts);
        case 'pin':             return crawlPin(target, emit, opts);
        case 'home':            throw new Error('home-feed-needs-dom');
        default:                throw new Error(`Unsupported target: ${target.kind}`);
      }
    };

    try {
      if (opts.engine === 'dom') {
        await harvestDom(emit, opts);
      } else {
        try {
          await runApi();
          // An API pass that finds nothing usually means Pinterest changed a
          // resource contract — fall back rather than reporting an empty board.
          if (pinCount === 0 && opts.engine === 'auto') {
            emit.status('API returned no pins — falling back to page scrolling…');
            await harvestDom(emit, opts);
          }
        } catch (err) {
          if (opts.engine === 'api') throw err;
          emit.status(`API unavailable (${err.message}) — falling back to page scrolling…`);
          await harvestDom(emit, opts);
        }
      }
      port.postMessage({ type: MSG.CRAWL_DONE, jobId, collected: pinCount, cancelled: cancelled.has(jobId) });
    } catch (err) {
      port.postMessage({ type: MSG.CRAWL_ERROR, jobId, error: String(err?.message || err) });
    } finally {
      cancelled.delete(jobId);
    }
  }

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'plm-crawl') return;
    port.onMessage.addListener((msg) => {
      if (msg?.type === MSG.CRAWL) runCrawl(port, msg);
      if (msg?.type === MSG.CANCEL_CRAWL) cancelled.add(msg.jobId);
    });
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === MSG.PROBE) {
      pageState = readPageState();
      const pinCountEl = document.querySelector('[data-test-id="pin-count"]');
      sendResponse({
        ok: true,
        isAuth: pageState.isAuth,
        username: pageState.username,
        appVersion: pageState.appVersion,
        boardTitle: document.querySelector('[data-test-id="board-title"]')?.textContent?.trim() || '',
        pinCountText: pinCountEl?.textContent?.trim() || '',
        url: location.href,
      });
      return true;
    }
    if (msg?.type === MSG.CANCEL_CRAWL) {
      cancelled.add(msg.jobId);
      sendResponse({ ok: true });
      return true;
    }
    return false;
  });

  // ---------------------------------------------------------------------------
  // In-page launcher button
  // ---------------------------------------------------------------------------

  const RESERVED_FIRST = new Set([
    'search', 'ideas', 'today', 'categories', 'settings', 'business', 'news_hub',
    'notifications', 'messages', 'discover', 'topics', 'videos', 'shop', 'login',
    'signup', 'about', 'careers', 'help', 'developers', 'resource', 'oauth',
  ]);

  /** Mirrors common/context.js: is this URL something we can crawl? */
  function isDownloadablePath() {
    const parts = location.pathname.split('/').filter(Boolean);
    if (!parts.length) return false;                       // home feed: scroll-only
    if (parts[0] === 'pin') return true;
    if (parts[0] === 'search') return true;
    if (RESERVED_FIRST.has(parts[0])) return false;
    return true;                                           // profile, board, section
  }

  function syncButton() {
    const btn = document.getElementById('plm-dl-launcher');
    const wanted = isDownloadablePath();
    if (wanted && !btn) mountButton();
    else if (!wanted && btn) btn.remove();
    else if (btn) btn.textContent = labelForPath();
  }

  function labelForPath() {
    const parts = location.pathname.split('/').filter(Boolean);
    if (parts[0] === 'pin') return 'Download pin';
    if (parts[0] === 'search') return 'Download results';
    if (parts.length === 1 || parts[1] === '_saved') return 'Download all boards';
    return 'Download board';
  }

  /** Pinterest is a single-page app, so poll for route changes. */
  function watchNavigation() {
    let last = location.pathname;
    setInterval(() => {
      if (location.pathname === last) return;
      last = location.pathname;
      syncButton();
    }, 1000);
  }

  function mountButton() {
    if (document.getElementById('plm-dl-launcher')) return;
    const btn = document.createElement('button');
    btn.id = 'plm-dl-launcher';
    btn.type = 'button';
    btn.textContent = labelForPath();
    btn.title = 'Plume Board Downloader';
    btn.addEventListener('click', () => {
      btn.disabled = true;
      btn.textContent = 'Opening…';
      chrome.runtime.sendMessage({ type: 'plm:open-manager', url: location.href }, () => {
        setTimeout(() => { btn.disabled = false; btn.textContent = labelForPath(); }, 1200);
      });
    });
    document.body.appendChild(btn);
  }

  chrome.storage.local.get('settings').then(({ settings }) => {
    if (settings?.showInPageButton === false) return;
    const boot = () => { syncButton(); watchNavigation(); };
    if (document.body) boot();
    else document.addEventListener('DOMContentLoaded', boot, { once: true });
  }).catch(() => {});
})();
