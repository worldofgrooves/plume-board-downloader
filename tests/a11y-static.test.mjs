// Every form control must have an accessible name.
// Review finding: the visible captions for output mode, pin limit, naming
// templates, concurrency and request delay were <div>s with no programmatic link
// to their field, so a screen reader announced an unlabelled control.
import fs from 'node:fs';

let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };

function controls(html) {
  const out = [];
  const re = /<(input|select|textarea)\b([^>]*)>/gi;
  let m;
  while ((m = re.exec(html))) {
    const attrs = m[2];
    if (/type="(hidden|submit|button)"/i.test(attrs)) continue;
    const id = (/\bid="([^"]+)"/.exec(attrs) || [])[1] || null;
    out.push({ tag: m[1], attrs, id, index: m.index });
  }
  return out;
}

function named(html, c) {
  if (/\baria-label="[^"]+"/.test(c.attrs) || /\baria-labelledby="[^"]+"/.test(c.attrs)) return true;
  if (c.id && new RegExp(`<label\\b[^>]*\\bfor="${c.id}"`, 'i').test(html)) return true;
  // Wrapped: the nearest preceding <label> opened and not yet closed.
  const before = html.slice(0, c.index);
  const open = before.lastIndexOf('<label');
  const close = before.lastIndexOf('</label>');
  return open > close;
}

for (const file of ['src/popup/popup.html', 'src/options/options.html', 'src/manager/manager.html']) {
  console.log(`\n-- ${file} --`);
  const html = fs.readFileSync(file, 'utf8');
  const all = controls(html);
  ok(all.length > 0, 'has form controls to check', String(all.length));
  const bad = all.filter((c) => !named(html, c));
  ok(bad.length === 0, `every control is named (${all.length} checked)`, JSON.stringify(bad.map((c) => c.id || c.attrs.trim().slice(0, 40))));
}

console.log('\n-- captions are labels, not bare divs --');
for (const file of ['src/popup/popup.html', 'src/options/options.html']) {
  const html = fs.readFileSync(file, 'utf8');
  const bare = (html.match(/<div class="field-label">/g) || []).length;
  ok(bare === 0, `${file}: no <div class="field-label"> left`, String(bare));
}

console.log('\n-- a single top-level heading per page --');
for (const file of ['src/popup/popup.html', 'src/options/options.html', 'src/manager/manager.html']) {
  const html = fs.readFileSync(file, 'utf8');
  ok((html.match(/<h1\b/g) || []).length === 1, `${file}: exactly one <h1>`, String((html.match(/<h1\b/g) || []).length));
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
