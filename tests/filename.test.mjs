// Filename safety and performance, from the review's findings:
//  - a 95-character CJK title produced a 294-byte name against a 255-byte limit
//  - values substituted into a template were split on "/" AFTER substitution, so
//    a board called "AC/DC" silently became two nested folders
//  - the pin id was spliced into the fallback name unsanitised
//  - collision handling restarted its suffix search at 2 for every asset, which
//    made 5,000 identical titles take ~9 seconds
import { sanitizeSegment } from '../src/common/util.js';
import { buildPath, assignPaths, renderTemplate } from '../src/common/filename.js';

let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };
const bytes = (s) => new TextEncoder().encode(s).length;
const lastSeg = (p) => p.split('/').at(-1);

console.log('\n-- byte limits (filesystems limit BYTES, not characters) --');
{
  const cjk = '日本語のタイトル'.repeat(12).slice(0, 95);
  ok(cjk.length === 95 && bytes(cjk) > 255, 'fixture: 95 characters is more than 255 bytes', String(bytes(cjk)));
  const path = buildPath({ title: cjk, boardName: 'Board', ext: 'jpg', pinId: '1', url: 'u' }, { index: 1 });
  ok(bytes(lastSeg(path)) <= 255, 'the file name fits in 255 bytes', String(bytes(lastSeg(path))));
  ok(path.endsWith('.jpg'), 'and still ends with its extension');
  ok(!lastSeg(path).includes('�'), 'without cutting a character in half', lastSeg(path));

  const emoji = '😀'.repeat(80);
  ok(bytes(sanitizeSegment(emoji, { maxLength: 80 })) <= 200, 'four-byte characters are counted by bytes too', String(bytes(sanitizeSegment(emoji))));

  const folder = buildPath({ title: 't', boardName: '板'.repeat(60), ext: 'jpg', pinId: '1', url: 'u' }, { index: 1 });
  ok(folder.split('/').every((seg) => bytes(seg) <= 255), 'every folder segment fits too', JSON.stringify(folder.split('/').map(bytes)));

  const dupes = assignPaths(Array.from({ length: 3 }, () => ({ title: cjk, boardName: 'B', ext: 'jpg', pinId: '1', url: 'u' })), {});
  ok(dupes.every((d) => bytes(lastSeg(d.path)) <= 255), 'including after a collision suffix is added', JSON.stringify(dupes.map((d) => bytes(lastSeg(d.path)))));
}

console.log('\n-- substituted values are sanitised individually --');
{
  const p = buildPath({ title: 'Logo', boardName: 'AC/DC', ext: 'jpg', pinId: '1', url: 'u' }, { index: 1, rootFolder: 'Root', folderTemplate: '{board}' });
  ok(p.split('/').length === 3, 'a board named "AC/DC" is ONE folder, not two (was: AC then DC)', p);
  ok(/AC.?DC/.test(p.split('/')[1]) && !p.split('/')[1].includes('/'), 'and the name stays readable', p.split('/')[1]);

  const nested = buildPath({ title: 'Logo', boardName: 'Board', sectionName: 'Sofas', ext: 'jpg', pinId: '1', url: 'u' },
    { index: 1, rootFolder: 'Root', folderTemplate: '{board}/{section}' });
  ok(nested === 'Root/Board/Sofas/001. Logo.jpg', "the template's OWN slash still makes a nested folder", nested);

  const trav = buildPath({ title: '../../etc/passwd', boardName: '..', ext: 'jpg', pinId: '1', url: 'u' }, { index: 1, rootFolder: 'Root' });
  ok(!trav.split('/').some((seg) => seg === '..' || seg === '.'), 'no path segment is ever .. or .', trav);
  ok(trav.startsWith('Root/'), 'and the path stays under the root', trav);
}

console.log('\n-- the pin id fallback --');
{
  const p = buildPath({ title: '', pinId: '../../evil/9', boardName: 'B', ext: 'jpg', url: 'u' }, { index: 1, rootFolder: 'R' });
  ok(!p.includes('..') && p.split('/').length === 3, 'a hostile pin id cannot add path segments', p);
  const q = buildPath({ title: '', pinId: '123456', boardName: 'B', ext: 'jpg', url: 'u' }, { index: 7, nameTemplate: '{title}' });
  ok(/pin-123456\.jpg$/.test(q), 'a normal pin id still names an untitled pin', q);
}

console.log('\n-- collisions scale --');
{
  const many = Array.from({ length: 5000 }, (_, i) => ({ title: 'Same Title', boardName: 'B', ext: 'jpg', pinId: String(i), url: `u${i}` }));
  const t0 = Date.now();
  const out = assignPaths(many, { nameTemplate: '{title}' });
  const ms = Date.now() - t0;
  ok(ms < 1500, `5,000 identical titles are numbered quickly (was ~9s)`, `${ms}ms`);
  ok(new Set(out.map((o) => o.path.toLowerCase())).size === 5000, 'and every path is unique');
  ok(out[0].path.endsWith('Same Title.jpg') && out[1].path.endsWith('Same Title (2).jpg') && out[2].path.endsWith('Same Title (3).jpg'),
     'suffixes run 2, 3, 4… in order', JSON.stringify(out.slice(0, 3).map((o) => lastSeg(o.path))));
}

console.log('\n-- unchanged behaviour --');
{
  const p = buildPath({ title: 'Orange Curtains', boardName: 'Living Room', ext: 'jpg', pinId: '1', url: 'u' }, { index: 1 });
  ok(p === 'PLM Pinterest/Living Room/001. Orange Curtains.jpg', 'the default layout is unchanged', p);
  ok(renderTemplate('{index}-{title}', { title: 'A', ext: 'jpg' }, { index: 5, padWidth: 3 }) === '005-A', 'tokens still render');
  ok(renderTemplate('{nope}', { title: 'A' }) === '{nope}', 'unknown tokens stay visible');
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
