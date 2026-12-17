// The offscreen document keeps the service worker alive during long jobs.
//
// Chrome resets a worker's 30s idle timer when it RECEIVES an event or an API
// call. Opening a port stopped counting in Chrome 114, and a port that the
// offscreen document disconnects itself never fires its own onDisconnect — so
// the old "connect, disconnect after 20s, reconnect from onDisconnect" scheme
// never reconnected. A periodic message is what actually works.
let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };

const intervals = [];
const sent = [];
let connects = 0;
globalThis.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; };
globalThis.clearInterval = () => {};
globalThis.chrome = {
  runtime: {
    sendMessage: async (m) => { sent.push(m); return { ok: true, running: true }; },
    connect: () => { connects++; return { onDisconnect: { addListener() {} }, disconnect() {} }; },
    onMessage: { addListener() {} },
  },
};

await import('../src/offscreen/offscreen.js');

console.log('\n-- keepalive --');
ok(intervals.length >= 1, 'a repeating timer is started on load', String(intervals.length));
const ka = intervals.find((i) => i.ms <= 25000);
ok(!!ka, 'it fires inside the worker 30s idle window', JSON.stringify(intervals.map((i) => i.ms)));
ok(connects === 0, 'no port is opened (a port no longer resets the idle timer)', String(connects));
ok(sent.some((m) => m?.type === 'plm:ping'), 'a ping is sent immediately, not only after the first interval', JSON.stringify(sent));

const before = sent.length;
ka.fn();
await new Promise((r) => setTimeout(r, 5));
ok(sent.length === before + 1 && sent.at(-1)?.type === 'plm:ping', 'every tick sends another ping', JSON.stringify(sent.slice(-2)));

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
