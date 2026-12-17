// Filename templating. Default mirrors the "1. Orange Curtains.jpg" convention
// that imports cleanly into Photoshop / InDesign / Canva.

import { sanitizeSegment, pad, shortHash } from './util.js';

export const TOKENS = [
  ['{index}',  'Sequential number, zero-padded (001)'],
  ['{n}',      'Sequential number, unpadded (1)'],
  ['{title}',  'Pin title (falls back to alt text, then description)'],
  ['{board}',  'Board name'],
  ['{section}','Board section name (empty when none)'],
  ['{pinId}',  'Pinterest pin ID'],
  ['{pinner}', 'Username who pinned it'],
  ['{domain}', 'Source website domain'],
  ['{date}',   'Pin creation date (YYYY-MM-DD)'],
  ['{width}',  'Image width in pixels'],
  ['{height}', 'Image height in pixels'],
  ['{part}',   'Carousel/story slide number (empty when none)'],
  ['{kind}',   'image, video or story'],
  ['{ext}',    'File extension'],
];

function isoDate(value) {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

/**
 * Render a template against an asset record.
 * Unknown tokens are left intact so typos are visible rather than silent.
 */
export function renderTemplate(template, asset, { index = 1, padWidth = 3 } = {}) {
  // Each substituted value is sanitised on its own, BEFORE it meets the template.
  // Splitting on "/" after substitution is what turned a board called "AC/DC"
  // into two folders, and let a hostile value inject path segments.
  const clean = (v) => sanitizeSegment(v, { maxLength: 100, fallback: '' });
  const map = {
    '{index}': pad(index, padWidth),
    '{n}': String(index),
    '{title}': clean(asset.title),
    '{board}': clean(asset.boardName),
    '{section}': clean(asset.sectionName),
    '{pinId}': String(asset.pinId || '').replace(/[^\w-]/g, ''),
    '{pinner}': clean(asset.pinner),
    '{domain}': clean(asset.domain),
    '{date}': isoDate(asset.createdAt),
    '{width}': asset.width ? String(asset.width) : '',
    '{height}': asset.height ? String(asset.height) : '',
    '{part}': asset.part ? String(asset.part) : '',
    '{kind}': asset.kind || 'image',
    '{ext}': asset.ext || 'jpg',
  };
  return template.replace(/\{[a-z]+\}/gi, (tok) => (tok in map ? map[tok] : tok));
}

/** The sanitised folder segments a download root expands to (empty root -> none). */
export function rootSegments(rootFolder) {
  return String(rootFolder || '').split('/')
    .map((piece) => sanitizeSegment(piece, { maxLength: 60, fallback: '' }))
    .filter(Boolean);
}
export const rootSegmentCount = (rootFolder) => rootSegments(rootFolder).length;

/**
 * Build the full download path for one asset.
 * Returns a Chrome-downloads-safe relative path (forward slashes, no traversal).
 */
export function buildPath(asset, {
  index = 1,
  padWidth = 3,
  rootFolder = 'PLM Pinterest',
  folderTemplate = '{board}',
  nameTemplate = '{index}. {title}',
  fallbackName = 'pin',
} = {}) {
  const segments = [];

  const pushFolder = (raw) => {
    const rendered = renderTemplate(raw, asset, { index, padWidth });
    // A template may legitimately expand to nested folders.
    for (const piece of rendered.split('/')) {
      const clean = sanitizeSegment(piece, { maxLength: 60, fallback: '' });
      if (clean) segments.push(clean);
    }
  };

  if (rootFolder) pushFolder(rootFolder);
  if (folderTemplate) pushFolder(folderTemplate);

  let template = nameTemplate;
  // Carousel slides and idea-pin pages share one title. If the template doesn't
  // already place {part}, append it so the slides stay distinguishable on disk.
  if (asset.part && !/\{part\}/.test(template)) template = `${template} (${asset.part})`;

  let name = renderTemplate(template, asset, { index, padWidth })
    .replace(/\s+/g, ' ')
    .trim();
  // Collapse artefacts left by empty tokens: ". " prefixes, " - " danglers.
  name = name.replace(/\s*[-–—]\s*$/, '').replace(/^\s*[.\-–—]\s*/, '').trim();

  // Leave room for the extension inside the 255-byte per-segment budget.
  let base = sanitizeSegment(name, { maxLength: 100, fallback: '' });
  if (!base) base = `${fallbackName}-${String(asset.pinId || '').replace(/[^\w-]/g, '') || shortHash(asset.url || String(index))}`;

  const ext = (asset.ext || 'jpg').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'jpg';
  segments.push(`${base}.${ext}`);

  return segments.join('/');
}

/**
 * Assign unique paths across a whole job.
 * Chrome's `uniquify` would append (1), (2) — deterministic suffixes keep
 * re-runs and resumes stable instead.
 */
export function assignPaths(assets, options = {}) {
  const used = new Set();
  // Next suffix to try for each colliding name. Restarting the search at 2 for
  // every asset made N identical titles cost O(N^2): 5,000 took ~9 seconds.
  const nextSuffix = new Map();
  return assets.map((asset, i) => {
    let path = buildPath(asset, { ...options, index: i + 1 });
    if (used.has(path.toLowerCase())) {
      const dot = path.lastIndexOf('.');
      const stem = dot > 0 ? path.slice(0, dot) : path;
      const ext = dot > 0 ? path.slice(dot) : '';
      const key = path.toLowerCase();
      let suffix = nextSuffix.get(key) || 2;
      let candidate = `${stem} (${suffix})${ext}`;
      while (used.has(candidate.toLowerCase())) candidate = `${stem} (${++suffix})${ext}`;
      nextSuffix.set(key, suffix + 1);
      path = candidate;
    }
    used.add(path.toLowerCase());
    return { ...asset, path, index: i + 1 };
  });
}
