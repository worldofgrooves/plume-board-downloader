// Structural validation: manifest paths, HTML asset refs, ES import graph, syntax.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

let errors = 0, checks = 0;
const fail = (m) => { errors++; console.log('  FAIL', m); };
const pass = (m) => { checks++; console.log('  ok  ', m); };
const exists = (p) => fs.existsSync(p);

console.log('\n[1] manifest references');
const mf = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));
const refs = [
  ...Object.values(mf.icons || {}),
  ...Object.values(mf.action?.default_icon || {}),
  mf.background?.service_worker,
  mf.options_page,
  mf.action?.default_popup,
  ...(mf.content_scripts || []).flatMap((c) => [...(c.js || []), ...(c.css || [])]),
  ...(mf.web_accessible_resources || []).flatMap((w) => w.resources.filter((r) => !r.includes('*'))),
].filter(Boolean);
for (const r of refs) exists(r) ? pass(r) : fail(`manifest points at missing file: ${r}`);

console.log('\n[2] HTML asset references');
for (const html of ['src/popup/popup.html', 'src/manager/manager.html', 'src/options/options.html', 'src/offscreen/offscreen.html']) {
  if (!exists(html)) { fail(`missing ${html}`); continue; }
  const src = fs.readFileSync(html, 'utf8');
  const dir = path.dirname(html);
  for (const m of src.matchAll(/(?:src|href)="([^"#][^"]*)"/g)) {
    if (/^(https?:|mailto:)/.test(m[1])) continue;
    const target = path.normalize(path.join(dir, m[1]));
    exists(target) ? pass(`${html} -> ${m[1]}`) : fail(`${html} references missing ${m[1]}`);
  }
}

console.log('\n[3] ES import graph');
const walk = (d) => fs.readdirSync(d, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const jsFiles = walk('src').filter((f) => f.endsWith('.js'));
for (const f of jsFiles) {
  const src = fs.readFileSync(f, 'utf8');
  for (const m of src.matchAll(/^\s*import\s+(?:[^'"]+\s+from\s+)?['"](\.[^'"]+)['"]/gm)) {
    const target = path.normalize(path.join(path.dirname(f), m[1]));
    exists(target) ? pass(`${f} -> ${m[1]}`) : fail(`${f} imports missing ${m[1]}`);
  }
}

console.log('\n[4] syntax');
for (const f of jsFiles) {
  try { execSync(`node --check "${f}"`, { stdio: 'pipe' }); pass(`syntax ${f}`); }
  catch (e) { fail(`syntax error in ${f}: ${e.stderr?.toString().split('\n')[4] || ''}`); }
}

console.log('\n[5] content script must not use ES imports (classic script context)');
{
  const src = fs.readFileSync('src/content/content.js', 'utf8');
  /^\s*import\s/m.test(src)
    ? fail('content.js uses import — content scripts are not modules')
    : pass('content.js is self-contained');
}

console.log('\n[6] manifest sanity');
mf.manifest_version === 3 ? pass('MV3') : fail('not MV3');
mf.background?.type === 'module' ? pass('worker is a module') : fail('worker must be type:module for imports');
(mf.permissions || []).includes('downloads') ? pass('downloads permission') : fail('missing downloads permission');
(mf.host_permissions || []).some((h) => h.includes('pinimg')) ? pass('pinimg host permission') : fail('missing pinimg host permission');

console.log(`\n${checks} checks passed, ${errors} failed\n`);
process.exit(errors ? 1 : 0);
