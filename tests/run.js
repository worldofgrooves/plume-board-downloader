// Runs every test suite plus structural validation.
import { execSync } from 'node:child_process';
const suites = [
  ['structure', 'node tools/validate.mjs'],
  ['module load', 'node tests/module-load.test.mjs'],
  ['ledger', 'node tests/ledger.test.mjs'],
  ['hls', 'node tests/hls.test.mjs'],
  ['normalizer', 'node tests/normalize.test.mjs'],
  ['content script', 'node tests/content.test.mjs'],
  ['live fixture', 'node tests/live-fixture.test.mjs'],
  ['pagination', 'node tests/pagination.test.mjs'],
  ['download queue', 'node tests/download-queue.test.mjs'],
  ['worker end-to-end', 'node tests/worker-e2e.test.mjs'],
  ['media url', 'node tests/media-url.test.mjs'],
  ['bitset', 'node tests/bitset.test.mjs'],
  ['filename', 'node tests/filename.test.mjs'],
  ['manager logic', 'node tests/manager-logic.test.mjs'],
  ['offscreen', 'node tests/offscreen.test.mjs'],
  ['worker review scenarios', 'node tests/worker-review.test.mjs'],
  ['accessibility (static)', 'node tests/a11y-static.test.mjs'],
  ['pinterest url check', 'node tests/pinterest-url.test.mjs'],
  ['zip writer', 'node tests/zip.test.mjs'],
];
let failed = 0;
for (const [name, cmd] of suites) {
  console.log(`\n${'='.repeat(58)}\n  ${name}\n${'='.repeat(58)}`);
  try { console.log(execSync(cmd, { encoding: 'utf8' })); }
  catch (e) { failed++; console.log(e.stdout || '', e.stderr || ''); console.log(`  >>> ${name} FAILED`); }
}
console.log(failed ? `\n${failed} suite(s) failed\n` : '\nAll suites passed\n');
process.exit(failed ? 1 : 0);
