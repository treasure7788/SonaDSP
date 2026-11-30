import { boot, tick } from './harness.mjs';
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('  ok  ', m); } else { fail++; console.log('  FAIL', m); } };
const click = (w, el) => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
const X = (f) => 64 + (Math.log10(f / 20) / 3) * 748, Y = (g) => 34 + (0.5 - g / 40) * 344;
function ptr(w, type, x, y, pointerType = 'mouse', id = 1) { const e = new w.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }); Object.defineProperty(e, 'pointerType', { value: pointerType }); Object.defineProperty(e, 'pointerId', { value: id }); return e; }
const decode = (w) => JSON.parse(Buffer.from(w.location.hash.slice(3).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());

console.log('1) render loop: idle, then responsive');
let { w, d, errors } = await boot(); await tick(400);
const c0 = w.__draws; await tick(1000); const idle = w.__draws - c0;
ok(idle >= 2 && idle <= 8, `idle for 1 s: ${idle} full redraws (was ~60 before; 4/s is the safety net)`);
const draws = async (fn, wait = 90) => { const before = w.__draws; fn(); await tick(wait); return w.__draws - before; };
const canvas = d.getElementById('acousticCanvas');
ok((await draws(() => canvas.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))) >= 1, 'a keyboard EQ edit redraws promptly');
ok((await draws(() => canvas.dispatchEvent(ptr(w, 'pointermove', X(1000), Y(3))))) >= 1, 'moving over the graph redraws (hover readout)');
ok((await draws(() => w.document.documentElement.setAttribute('data-theme', w.document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'))) >= 1, 'a theme change redraws');
ok((await draws(() => w.__resizeCallbacks.forEach((cb) => cb([])))) >= 1, 'a ResizeObserver callback redraws');
ok((await draws(() => click(w, d.getElementById('btnToggleAutoEqPopover')))) >= 1, 'a click anywhere marks the graph dirty (catch-all for toggles and selects)');
await tick(300); const quiet0 = w.__draws; await tick(500);
ok(w.__draws - quiet0 <= 4, `back to idle after activity (${w.__draws - quiet0} redraws in 0.5 s)`);

console.log('2) while a band is being dragged, every frame is drawn (like before)');
({ w, d, errors } = await boot()); await tick(300);
click(w, d.getElementById('btnCopyShareLinkBar')); await tick(60);
const band = decode(w).b[1]; const cv = d.getElementById('acousticCanvas');
cv.dispatchEvent(ptr(w, 'pointerdown', X(band[2]), Y(band[3])));
await tick(50); const d0 = w.__draws; await tick(300); const held = w.__draws - d0;
ok(held >= 10, `drag in progress, no movement: ${held} redraws in 0.3 s (full frame rate)`);
cv.dispatchEvent(ptr(w, 'pointerup', X(band[2]), Y(band[3]))); await tick(400);
const e0 = w.__draws; await tick(500);
ok(w.__draws - e0 <= 4, `after releasing: idle again (${w.__draws - e0} in 0.5 s)`);
ok(errors.length === 0, 'no runtime errors');

console.log('3) the loop survives a drawing error');
({ w, d, errors } = await boot()); await tick(300);
const origGet = w.HTMLCanvasElement.prototype.getBoundingClientRect; let thrown = 0;
w.HTMLCanvasElement.prototype.getBoundingClientRect = () => { thrown++; if (thrown <= 3) throw new Error('simulated layout failure'); return origGet(); };
w.document.documentElement.setAttribute('data-theme', 'dark'); await tick(150);
w.document.documentElement.setAttribute('data-theme', 'light'); const r0 = w.__draws; await tick(600);
ok(thrown > 3 && w.__draws > r0, `after ${Math.min(thrown, 3)} failed frames the loop kept running and drew again`);

console.log('4) API key storage is opt-in');
const KEY = 'sk-test-12345';
const llm = (capture) => (url, init) => /api\.openai\.com/.test(url) ? (capture.auth = init.headers.Authorization, Promise.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ acousticAnalysis: 'ok', bands: [{ frequency: 1000, gain: 2, Q: 1, filterType: 'peaking' }] }) } }] }) })) : null;
const cap = {}; ({ w, d, errors } = await boot('', null, { fetch: llm(cap) })); await tick(100);
const box = d.getElementById('cfgRememberKey');
ok(box && box.type === 'checkbox' && !box.checked && /unencrypted/.test(box.parentElement.textContent), 'a "remember" checkbox exists, off by default, and warns that storage is unencrypted');
ok(d.getElementById('cfgApiKey').nextElementSibling === box.parentElement, 'it sits directly under the key field');
d.getElementById('cfgApiKey').value = KEY; click(w, d.getElementById('btnSaveAiConfig')); await tick(50);
ok(w.localStorage.getItem('sonadsp_apikey_v1') === null, 'unticked: the key is NOT written to storage');
d.getElementById('aiPromptInput').value = 'warmer'; click(w, d.getElementById('btnRunAiController')); await tick(600);
ok(cap.auth === `Bearer ${KEY}`, 'the in-memory key is still used for requests');
box.checked = true; click(w, d.getElementById('btnSaveAiConfig')); await tick(50);
ok(w.localStorage.getItem('sonadsp_apikey_v1') === KEY, 'ticked + saved: the key is remembered');
await tick(800); click(w, d.getElementById('btnCopyShareLinkBar')); await tick(60);
const everything = [w.location.href, ...Object.keys(w.localStorage).filter((k) => k !== 'sonadsp_apikey_v1').map((k) => w.localStorage.getItem(k))].join('\n');
ok(!everything.includes(KEY), 'the key appears in neither the share link, the saved session nor any other stored data');
const stored = w.localStorage.getItem('sonadsp_apikey_v1');
const cap2 = {}; ({ w, d, errors } = await boot('', (win) => win.localStorage.setItem('sonadsp_apikey_v1', stored), { fetch: llm(cap2) })); await tick(100);
ok(d.getElementById('cfgApiKey').value === KEY && d.getElementById('cfgRememberKey').checked, 'next visit: key and checkbox restored');
d.getElementById('aiPromptInput').value = 'warmer'; click(w, d.getElementById('btnRunAiController')); await tick(600);
ok(cap2.auth === `Bearer ${KEY}`, 'and it is used without retyping');
d.getElementById('cfgRememberKey').checked = false; click(w, d.getElementById('btnSaveAiConfig')); await tick(50);
ok(w.localStorage.getItem('sonadsp_apikey_v1') === null, 'unticking and saving forgets the key');
d.getElementById('cfgApiKey').value = ''; d.getElementById('cfgRememberKey').checked = true; click(w, d.getElementById('btnSaveAiConfig')); await tick(50);
ok(w.localStorage.getItem('sonadsp_apikey_v1') === null, 'ticked but empty: nothing is stored');
ok(errors.length === 0, 'no runtime errors');

console.log('5) CSP violations are reported, once');
({ w, d, errors } = await boot()); await tick(100);
const violation = (dir, uri) => { const e = new w.Event('securitypolicyviolation', { bubbles: true }); Object.assign(e, { violatedDirective: dir, blockedURI: uri }); return e; };
w.document.dispatchEvent(violation('script-src-elem', 'blob:https://x/abc')); await tick(30);
const t1 = d.getElementById('toastBanner').textContent;
ok(/security policy blocked something \(script-src-elem: blob:/.test(t1) && /remove the Content-Security-Policy tag/.test(t1), `user is told what was blocked: "${t1.slice(0, 70)}..."`);
d.getElementById('toastBanner').textContent = 'sentinel'; w.document.dispatchEvent(violation('img-src', 'https://y/z.png')); await tick(30);
ok(d.getElementById('toastBanner').textContent === 'sentinel', 'a second violation does not spam the toast');
ok(errors.length === 0, 'no runtime errors');

console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
