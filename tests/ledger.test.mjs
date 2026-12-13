// Download ledger: identity, partitioning and bounded growth.
const store = {};
globalThis.chrome = {
  storage: { local: {
    get: async (k) => (k in store ? { [k]: store[k] } : {}),
    set: async (o) => Object.assign(store, o),
    remove: async (k) => { delete store[k]; },
  } },
};
const { mediaSignature, partitionByLedger, pruneLedger, recordCompleted, loadLedger, ledgerSize, forgetLedger }
  = await import('../src/common/ledger.js');

let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };

console.log('\n-- identity --');
const orig = 'https://i.pinimg.com/originals/32/68/65/3268658fe7973644e6e6e5be15266517.jpg';
const small = 'https://i.pinimg.com/236x/32/68/65/3268658fe7973644e6e6e5be15266517.jpg';
const twelveHundred = 'https://i.pinimg.com/1200x/32/68/65/3268658fe7973644e6e6e5be15266517.jpg';
ok(mediaSignature(orig) === mediaSignature(small), 'same image at different sizes shares a signature');
ok(mediaSignature(orig) === mediaSignature(twelveHundred), 'story-pin 1200x matches its originals form');
ok(mediaSignature(orig).length === 32, 'signature keeps the full 128-bit hash', mediaSignature(orig));
// Guards the collision risk that truncation would reintroduce.
ok(mediaSignature('https://i.pinimg.com/originals/a/b/c/0000000000000000aaaaaaaaaaaaaaaa.jpg')
   !== mediaSignature('https://i.pinimg.com/originals/a/b/c/0000000000000000bbbbbbbbbbbbbbbb.jpg'),
   'hashes sharing a 16-char prefix stay distinct');
ok(mediaSignature(orig) !== mediaSignature('https://i.pinimg.com/originals/aa/bb/cc/ffffffffffffffffffffffffffffffff.jpg'),
   'different images differ');

const vid = 'https://v1.pinimg.com/videos/mc/720p/d3/22/6b/d3226b7e74223fc789d4a46007f4894f.mp4';
const vidExp = 'https://v1.pinimg.com/videos/mc/expMp4/91/ee/22/91ee22f657cd9bf8979623646d9b26fb_t2.mp4';
ok(mediaSignature(vid).length === 32, 'video URL yields a signature', mediaSignature(vid));
ok(mediaSignature(vidExp) === '91ee22f657cd9bf8979623646d9b26fb', 'expMp4 _t2 suffix stripped from the hash', mediaSignature(vidExp));
ok(mediaSignature('https://example.com/no-hash.jpg').startsWith('u'), 'non-pinimg falls back to a hashed key');
ok(mediaSignature('') === '' && mediaSignature(null) === '', 'empty input is safe');
ok(mediaSignature(orig + '?fm=webp') === mediaSignature(orig), 'query strings ignored');

console.log('\n-- partitioning --');
const assets = [
  { url: orig }, { url: 'https://i.pinimg.com/originals/a/b/c/11111111111111111111111111111111.jpg' },
  { url: vid },
];
const ledger = { [mediaSignature(orig)]: 1, [mediaSignature(vid)]: 2 };
const { fresh, known } = partitionByLedger(assets, ledger);
ok(fresh.length === 1 && known.length === 2, '2 known, 1 fresh', `${fresh.length}/${known.length}`);
ok(fresh[0].url.includes('11111111'), 'the unseen asset is the fresh one');
const all = partitionByLedger(assets, {});
ok(all.fresh.length === 3 && all.known.length === 0, 'empty ledger means everything is fresh');

console.log('\n-- bounded growth --');
const big = {};
for (let i = 0; i < 60000; i++) big[`k${i}`] = i;          // timestamp ascending
const pruned = pruneLedger(big, 50000, 40000);
ok(Object.keys(pruned).length === 40000, 'prunes down to the target', String(Object.keys(pruned).length));
ok(!('k0' in pruned) && ('k59999' in pruned), 'drops oldest, keeps newest');
ok(pruneLedger({ a: 1 }, 50000, 40000).a === 1, 'small ledgers pass through untouched');

console.log('\n-- persistence --');
await recordCompleted([{ url: orig }, { url: vid }]);
ok((await ledgerSize()) === 2, 'records two completions', String(await ledgerSize()));
await recordCompleted([{ url: small }]);
ok((await ledgerSize()) === 2, 're-recording the same image at another size does not duplicate');
const l = await loadLedger();
ok(partitionByLedger([{ url: twelveHundred }], l).known.length === 1, 'a saved image is recognised later');
await forgetLedger();
ok((await ledgerSize()) === 0, 'forget clears it');

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
