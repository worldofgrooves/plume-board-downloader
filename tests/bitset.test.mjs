// A compact, persistable set of small integers (per-job completion records).
import { Bitset } from '../src/common/bitset.js';

let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };

const b = new Bitset(10);
ok(b.count() === 0 && !b.has(3), 'starts empty');
b.set(3); b.set(9); b.set(3);
ok(b.has(3) && b.has(9) && !b.has(4), 'set / has');
ok(b.count() === 2, 'setting twice does not double count', String(b.count()));
b.clear(3);
ok(!b.has(3) && b.count() === 1, 'clear removes');
ok(!b.has(-1) && !b.has(10) && !b.has(1e9), 'out-of-range reads are false, not errors');
b.set(-5); b.set(1.5); b.set(NaN);
ok(b.count() === 1, 'negative and non-integer writes are ignored');
b.set(10);
ok(b.has(10) && b.count() === 2, 'an index past the initial size grows the set (it is not out of range)');

console.log('\n-- round trip --');
const big = new Bitset(5000);
for (let i = 0; i < 5000; i += 3) big.set(i);
const text = big.toBase64();
ok(typeof text === 'string' && text.length < 1000, '5,000 flags fit in under 1KB of text', String(text.length));
const back = Bitset.fromBase64(text, 5000);
ok(back.count() === big.count(), 'count survives', `${back.count()} vs ${big.count()}`);
let same = true;
for (let i = 0; i < 5000; i++) if (back.has(i) !== big.has(i)) { same = false; break; }
ok(same, 'every flag survives');
ok(Bitset.fromBase64('', 40).count() === 0, 'empty text gives an empty set');
ok(Bitset.fromBase64('!!!not base64!!!', 40).count() === 0, 'corrupt text gives an empty set instead of throwing');
ok(Bitset.fromBase64(null, 40).count() === 0, 'null gives an empty set');

console.log('\n-- iteration --');
const s = new Bitset(8); s.set(1); s.set(4); s.set(7);
ok(JSON.stringify([...s.indexes()]) === '[1,4,7]', 'indexes() lists set bits in order');

console.log('\n-- growth --');
const g = new Bitset(0);
g.set(100);
ok(g.has(100) && g.count() === 1, 'a zero-size set grows on demand');

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
