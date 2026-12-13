// ZIP writer verification.
// Extraction is validated with Python's zipfile (UTF-8 aware). macOS's bundled
// Info-ZIP `unzip` predates UTF-8 filename support and mangles non-ASCII names,
// so it is used only for the integrity check, never for extraction.
import { ZipWriter, crc32 } from '../src/offscreen/zip.js';
import fs from 'node:fs';
import { execSync } from 'node:child_process';

let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };

const enc = new TextEncoder();
fs.mkdirSync('/tmp/plmzip', { recursive: true });

console.log('\n-- CRC32 --');
ok(crc32(enc.encode('123456789')) === 0xcbf43926, 'matches the standard check value');

console.log('\n-- archive with awkward names --');
{
  const chunks = [];
  const zip = new ZipWriter(async (b) => { chunks.push(Buffer.from(b)); });
  const files = [
    ['Living Room/001. Orange Curtains.txt', 'hello orange'],
    ['Living Room/002. Café Naïve — Ünicode.txt', 'unicode name test'],
    ['Sofas/003. Deep pile.txt', 'x'.repeat(100000)],
    ['pins.csv', 'index,title\r\n1,Orange Curtains\r\n'],
  ];
  for (const [n, b] of files) await zip.add(n, enc.encode(b));
  await zip.finish();
  fs.writeFileSync('/tmp/plmzip/test.zip', Buffer.concat(chunks));

  const integrity = execSync('unzip -t /tmp/plmzip/test.zip').toString();
  ok(/No errors detected/.test(integrity), 'passes unzip -t integrity check');

  const py = execSync(`python3 -c "
import zipfile,json
z=zipfile.ZipFile('/tmp/plmzip/test.zip')
print(json.dumps({
 'bad': z.testzip(),
 'names': z.namelist(),
 'first': z.read(z.namelist()[0]).decode(),
 'bigLen': len(z.read('Sofas/003. Deep pile.txt')),
}))"`).toString();
  const r = JSON.parse(py);
  ok(r.bad === null, 'python zipfile reports no corrupt entries');
  ok(r.names.length === 4, 'all 4 entries present');
  ok(r.names.some((n) => n.includes('Café') && n.includes('Ünicode')), 'UTF-8 filenames survive');
  ok(r.first === 'hello orange', 'content round-trips byte-exact');
  ok(r.bigLen === 100000, '100 KB entry intact');
  ok(r.names.every((n) => !n.startsWith('/')), 'no absolute paths (zip-slip safe)');
}

console.log('\n-- ZIP64: 65,540 entries exceeds the 16-bit count field --');
{
  const chunks = [];
  const zip = new ZipWriter(async (b) => { chunks.push(Buffer.from(b)); });
  const N = 65540;
  for (let i = 0; i < N; i++) await zip.add(`f/${i}.txt`, enc.encode('x'));
  await zip.finish();
  fs.writeFileSync('/tmp/plmzip/big.zip', Buffer.concat(chunks));

  const py = execSync(`python3 -c "
import zipfile,json
z=zipfile.ZipFile('/tmp/plmzip/big.zip')
print(json.dumps({'n':len(z.namelist()),'last':z.read('f/65539.txt').decode(),'bad':z.testzip()}))"`).toString();
  const r = JSON.parse(py);
  ok(r.n === N, `all ${N} entries readable past the 65,535 limit`, String(r.n));
  ok(r.last === 'x', 'final entry reads correctly');
  ok(r.bad === null, 'no corrupt entries in the ZIP64 archive');
  fs.unlinkSync('/tmp/plmzip/big.zip');
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
