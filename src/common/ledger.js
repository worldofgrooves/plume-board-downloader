// A record of what has already been saved to disk.
//
// Backs two features that share the same question — "did we already get this?":
//   · resume, after a worker restart leaves a job half-finished
//   · skip-existing, when re-pulling a board to collect only what is new
//
// Keyed on the media's content signature rather than its URL, so the same
// image re-encountered at a different size (or re-pinned to another board)
// is recognised as the same file.

import { shortHash } from './util.js';

const LEDGER_KEY = 'downloadLedger';
const MAX_ENTRIES = 50000;
const PRUNE_TO = 40000;

/**
 * Stable identity for a piece of Pinterest media.
 * i.pinimg.com paths end in a 32-hex content hash that is identical across
 * every size variant, which is exactly the identity we want.
 */
export function mediaSignature(url) {
  if (typeof url !== 'string' || !url) return '';
  let last = url;
  try {
    last = new URL(url).pathname.split('/').filter(Boolean).pop() || url;
  } catch {
    last = url.split('?')[0].split('/').pop() || url;
  }
  const hex = /([0-9a-f]{32})/i.exec(last);
  // Keep the whole 128-bit hash. Truncating would save a few hundred KB at the
  // cap, but a collision means silently skipping a file the user asked for —
  // the one failure mode worth spending bytes to rule out.
  if (hex) return hex[1].toLowerCase();
  return `u${shortHash(url)}`;
}

export async function loadLedger() {
  try {
    const stored = await chrome.storage.local.get(LEDGER_KEY);
    const l = stored[LEDGER_KEY];
    return l && typeof l === 'object' ? l : {};
  } catch {
    return {};
  }
}

async function saveLedger(ledger) {
  await chrome.storage.local.set({ [LEDGER_KEY]: ledger });
}

/** Oldest-first prune so the ledger cannot grow without bound. */
export function pruneLedger(ledger, max = MAX_ENTRIES, pruneTo = PRUNE_TO) {
  const keys = Object.keys(ledger);
  if (keys.length <= max) return ledger;
  const sorted = keys.sort((a, b) => (ledger[a] || 0) - (ledger[b] || 0));
  const next = {};
  for (const k of sorted.slice(keys.length - pruneTo)) next[k] = ledger[k];
  return next;
}

/** Mark assets as saved. Call once per run, not per file. */
export async function recordCompleted(assets) {
  if (!assets?.length) return;
  const ledger = await loadLedger();
  const now = Date.now();
  for (const a of assets) {
    const sig = mediaSignature(a.url);
    if (sig) ledger[sig] = now;
  }
  await saveLedger(pruneLedger(ledger));
}

/**
 * Split assets into those not yet saved and those already in the ledger.
 * Pure: the caller supplies the ledger, so this is cheap to test and to call
 * repeatedly without touching storage.
 */
export function partitionByLedger(assets, ledger) {
  const fresh = [];
  const known = [];
  for (const a of assets) {
    const sig = mediaSignature(a.url);
    if (sig && ledger[sig]) known.push(a); else fresh.push(a);
  }
  return { fresh, known };
}

export async function ledgerSize() {
  return Object.keys(await loadLedger()).length;
}

export async function forgetLedger() {
  await chrome.storage.local.remove(LEDGER_KEY);
}
