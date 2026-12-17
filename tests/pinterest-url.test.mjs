// "Is this tab a Pinterest page?" must look at the parsed HOST, not search the
// whole URL for the word. The manager page's own URL carries the board it is
// showing in a ?url= parameter, so a substring test took the manager for a
// Pinterest tab — and the worker then tried to inject into it.
import { isPinterestUrl } from '../src/common/context.js';

let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, e); } };

console.log('\n-- real Pinterest pages --');
for (const u of ['https://www.pinterest.com/denver/board/', 'https://pinterest.com/', 'https://www.pinterest.co.uk/x/', 'https://in.pinterest.com/pin/123/', 'https://www.pinterest.com.au/x/']) {
  ok(isPinterestUrl(u), u);
}

console.log('\n-- things that merely mention it --');
ok(!isPinterestUrl('chrome-extension://abc/src/manager/manager.html?url=https%3A%2F%2Fwww.pinterest.com%2Fa%2Fb%2F&auto=1'),
   "the extension's own manager page (the real bug)");
ok(!isPinterestUrl('https://evil.example/?next=pinterest.com'), 'pinterest.com in a query string');
ok(!isPinterestUrl('https://evil.example/pinterest.com/x'), 'pinterest.com in a path');
ok(!isPinterestUrl('https://pinterest.com.evil.example/'), 'a lookalike host');
ok(!isPinterestUrl('https://notpinterest.com/'), 'a host that merely ends in the same letters');
ok(!isPinterestUrl('about:blank') && !isPinterestUrl('') && !isPinterestUrl(null) && !isPinterestUrl(undefined), 'blank / missing');
ok(!isPinterestUrl('ftp://www.pinterest.com/x'), 'a non-web scheme');

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
