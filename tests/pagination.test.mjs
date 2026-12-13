// Regression: paginate() must terminate when the server echoes the request
// cursor back in `options.bookmarks` instead of supplying a fresh bookmark.
// This once turned a 50-pin board into 9,975 duplicate pins and ran forever.
import fs from 'node:fs';
import vm from 'node:vm';

const PWS = JSON.stringify({ appVersion:'a1', initialHandlerId:'h', context:{ is_authenticated:true, user:{username:'d'} } });
let calls = 0;
const messages = [];
let onConnect = null;

const sandbox = {
  console, Promise, JSON, Math, Date, Number, String, Array, Object, Error, RegExp, Set, Map,
  setTimeout: (fn) => fn(), clearTimeout: () => {},
  document: {
    getElementById: (id) => id === '__PWS_DATA__' ? { textContent: PWS } : null,
    querySelector: () => null, querySelectorAll: () => [],
    title: 't', addEventListener: () => {}, documentElement: { scrollHeight: 100 },
    body: { appendChild: () => {} }, createElement: () => ({ style:{}, addEventListener(){}, appendChild(){} }),
  },
  location: { pathname: '/d/b/', search: '', href: 'https://www.pinterest.com/d/b/' },
  window: { scrollBy: () => {}, innerHeight: 800, addEventListener: () => {} },
  async fetch(url) {
    const m = /\/resource\/(\w+)Resource\/get\//.exec(url);
    const resource = m[1];
    const data = JSON.parse(decodeURIComponent((/[?&]data=([^&]+)/.exec(url)||[])[1] || '{}'));
    const opts = data.options || {};
    calls++;
    if (calls > 400) throw new Error('RUNAWAY: exceeded 400 requests — paginate did not terminate');
    let rr;
    if (resource === 'Board') {
      rr = { data: { id:'B1', name:'B', url:'/d/b/', pin_count: 50, section_count: 0 } };
    } else {
      // THE SCENARIO: server returns pins + echoes the request options back,
      // but never supplies a fresh top-level bookmark.
      rr = {
        data: Array.from({length:25},(_,i)=>({ id:`p${calls}_${i}`, images:{ orig:{url:`https://i.pinimg.com/originals/a/b/c/${calls}_${i}.jpg`,width:10,height:10} } })),
        options: { bookmarks: [ opts.bookmarks ? opts.bookmarks[0] : 'CURSOR-1' ] },
      };
    }
    return { ok:true, status:200, headers:{get:()=>null}, async json(){ return { resource_response: rr }; } };
  },
  chrome: {
    runtime: { onConnect:{ addListener:(f)=>{onConnect=f;} }, onMessage:{ addListener(){} }, sendMessage(){} },
    storage: { local: { get: async()=>({settings:{showInPageButton:false}}) } },
  },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync('src/content/content.js','utf8'), sandbox, { filename:'content.js' });

const port = { name:'plm-crawl', _h:[], postMessage:(m)=>messages.push(m), onMessage:{ addListener(f){ port._h.push(f); } } };
onConnect(port);

const done = new Promise((resolve) => {
  const t = setInterval(() => {
    const end = messages.find(m => m.type==='plm:crawl-done' || m.type==='plm:crawl-error');
    if (end) { clearInterval(t); resolve(end); }
  }, 1);
});

port._h.forEach(h => h({ type:'plm:crawl', jobId:'j1',
  target:{ kind:'board', username:'d', boardSlug:'b' },
  options:{ requestDelayMs:0, maxPins:0, engine:'api' } }));

const end = await done;
const pins = messages.filter(m=>m.type==='plm:crawl-pins').reduce((n,m)=>n+(m.pins?.length||0),0);
console.log('requests issued :', calls);
console.log('pins emitted    :', pins);
console.log('outcome         :', end.type, end.error ? '-> ' + end.error : '');
console.log('');
const runaway = end.type === 'plm:crawl-error' && /RUNAWAY/.test(end.error || '');
const sane = !runaway && calls < 10 && pins <= 50;
console.log(sane ? '  PASS terminates on an echoed cursor' : '  FAIL runaway pagination');
console.log(`\n${sane ? 1 : 0} passed, ${sane ? 0 : 1} failed\n`);
process.exit(sane ? 0 : 1);
