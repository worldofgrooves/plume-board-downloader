// Maps a Pinterest URL onto a download target the crawler understands.

/** First path segments that are Pinterest routes, never usernames. */
const RESERVED = new Set([
  'pin', 'search', 'ideas', 'today', 'categories', 'settings', 'business',
  'news_hub', 'notifications', 'messages', 'discover', 'topics', 'videos',
  'shop', 'login', 'signup', 'about', 'careers', 'help', 'developers',
  'resource', 'oauth', '_created', '_saved', 'edit', 'following', 'followers',
]);

export const TargetKind = {
  BOARD: 'board',
  SECTION: 'section',
  PROFILE: 'profile',
  PROFILE_CREATED: 'profile_created',
  SEARCH: 'search',
  PIN: 'pin',
  HOME: 'home',
  UNKNOWN: 'unknown',
};

export function isPinterestHost(hostname = '') {
  return /(^|\.)pinterest\.[a-z.]{2,7}$/i.test(hostname);
}

/**
 * Is this URL a page ON Pinterest? Looks at the parsed host, never at the whole
 * string: the manager page's own URL carries the board it is showing in a
 * ?url=…pinterest.com… parameter, and a substring test took the manager for a
 * Pinterest tab (the worker then tried to inject the crawler into it).
 */
export function isPinterestUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  try {
    const u = new URL(url);
    return (u.protocol === 'https:' || u.protocol === 'http:') && isPinterestHost(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Parse a Pinterest URL into `{ kind, ...identifiers, label }`.
 * Returns kind UNKNOWN (never throws) for anything unrecognised.
 */
export function parseTarget(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return { kind: TargetKind.UNKNOWN, label: 'Unknown page' };
  }
  if (!isPinterestHost(u.hostname)) {
    return { kind: TargetKind.UNKNOWN, label: 'Not a Pinterest page' };
  }

  const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const origin = u.origin;

  if (parts.length === 0) {
    return { kind: TargetKind.HOME, origin, label: 'Home feed' };
  }

  const [first, second, third] = parts;

  if (first === 'pin' && second) {
    // Pin URLs may carry a trailing slug: /pin/12345--some-slug/
    const pinId = (second.match(/^(\d+)/) || [])[1] || second;
    return { kind: TargetKind.PIN, origin, pinId, label: `Pin ${pinId}` };
  }

  if (first === 'search') {
    const query = u.searchParams.get('q') || '';
    const scope = second === 'boards' ? 'boards' : 'pins';
    return { kind: TargetKind.SEARCH, origin, query, scope, label: `Search: ${query || '(empty)'}` };
  }

  if (RESERVED.has(first)) {
    return { kind: TargetKind.UNKNOWN, origin, label: 'Unsupported Pinterest page' };
  }

  const username = first;

  if (!second || second === '_saved') {
    return { kind: TargetKind.PROFILE, origin, username, label: `@${username} — all boards` };
  }
  if (second === '_created') {
    return { kind: TargetKind.PROFILE_CREATED, origin, username, label: `@${username} — created pins` };
  }

  // Ignore Pinterest's own sub-routes hanging off a board URL.
  if (third && !['pins', 'more_ideas', 'organize', 'edit', 'collaborators'].includes(third)) {
    return {
      kind: TargetKind.SECTION, origin, username,
      boardSlug: second, sectionSlug: third,
      label: `${username}/${second}/${third}`,
    };
  }

  return {
    kind: TargetKind.BOARD, origin, username, boardSlug: second,
    label: `${username}/${second}`,
  };
}

/** True when this target can be crawled into a download job. */
export function isDownloadable(target) {
  return [
    TargetKind.BOARD, TargetKind.SECTION, TargetKind.PROFILE,
    TargetKind.PROFILE_CREATED, TargetKind.SEARCH, TargetKind.PIN, TargetKind.HOME,
  ].includes(target?.kind);
}
