// Persisted user settings with safe defaults.

export const DEFAULTS = {
  // Output
  outputMode: 'files',            // 'files' | 'zip'
  rootFolder: 'PLM Pinterest',
  folderTemplate: '{board}',
  nameTemplate: '{index}. {title}',
  padWidth: 3,

  // What to fetch
  includeImages: true,
  includeVideos: true,
  includeStoryPins: true,
  skipHlsOnlyVideos: false,       // HLS needs stitching; off = still record them

  // Metadata sidecars
  writeCsv: true,
  writeJson: false,

  // Behaviour
  concurrency: 4,                 // parallel file downloads
  requestDelayMs: 350,            // pacing between API pages
  maxPins: 0,                     // 0 = unlimited
  dedupe: true,
  // Off by default on purpose: a stale ledger (files moved or deleted) would
  // otherwise silently produce an incomplete download, which is worse than the
  // duplicate files you get without it.
  skipExisting: false,
  engine: 'auto',                 // 'auto' | 'api' | 'dom'

  // UI
  showInPageButton: true,
};

export async function getSettings() {
  const stored = await chrome.storage.local.get('settings');
  return { ...DEFAULTS, ...(stored.settings || {}) };
}

export async function saveSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}

export async function resetSettings() {
  await chrome.storage.local.set({ settings: { ...DEFAULTS } });
  return { ...DEFAULTS };
}
