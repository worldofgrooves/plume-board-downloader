// Import every extension module under a stubbed chrome API.
// Static checks pass on a missing export or a top-level crash; this does not.
let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };

const noop = () => {};
const listener = { addListener: noop, removeListener: noop };
globalThis.chrome = {
  runtime: {
    onMessage: listener, onConnect: listener, onInstalled: listener,
    sendMessage: async () => ({}), connect: () => ({ onDisconnect: listener, postMessage: noop, disconnect: noop }),
    getURL: (p) => `chrome-extension://test/${p}`, getPlatformInfo: async () => ({}), openOptionsPage: noop,
  },
  storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
  downloads: { onChanged: listener, download: async () => 1, search: async () => [], cancel: async () => {} },
  tabs: { query: async () => [], create: async () => ({ id: 1 }), get: async () => ({}), update: async () => {}, sendMessage: async () => ({}), connect: () => ({}), onUpdated: listener },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  alarms: { create: noop, onAlarm: listener },
  offscreen: { hasDocument: async () => false, createDocument: async () => {}, closeDocument: async () => {} },
  scripting: { executeScript: async () => [] },
};

const modules = [
  ['common/util.js', ['sanitizeSegment', 'pooled', 'withRetry', 'formatBytes']],
  ['common/context.js', ['parseTarget', 'isDownloadable', 'TargetKind']],
  ['common/pin-model.js', ['normalizePin', 'normalizeHarvested', 'dedupeAssets', 'bestVideo', 'toOriginalUrl']],
  ['common/filename.js', ['buildPath', 'assignPaths', 'renderTemplate', 'TOKENS']],
  ['common/settings.js', ['getSettings', 'saveSettings', 'resetSettings', 'DEFAULTS']],
  ['common/messages.js', ['MSG', 'PORT']],
  ['common/export.js', ['toCsv', 'toJson', 'CSV_COLUMNS']],
  ['common/pdf.js', ['buildPdf', 'PAGE_SIZES']],
  ['offscreen/zip.js', ['ZipWriter', 'crc32']],
  ['background/download-queue.js', ['DownloadQueue']],
  ['background/service-worker.js', []],
];

for (const [rel, expected] of modules) {
  try {
    const m = await import(`../src/${rel}`);
    const missing = expected.filter((e) => !(e in m));
    ok(missing.length === 0, `loads ${rel}`, missing.length ? `missing exports: ${missing.join(', ')}` : '');
  } catch (err) {
    ok(false, `loads ${rel}`, String(err.message).split('\n')[0]);
  }
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
