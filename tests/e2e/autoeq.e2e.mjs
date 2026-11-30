import { boot, tick } from './harness.mjs';
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('  ok  ', m); } else { fail++; console.log('  FAIL', m); } };
const click = (w, el) => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
const decode = (w) => JSON.parse(Buffer.from(w.location.hash.slice(3).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
const bandsOf = async (w, d) => { click(w, d.getElementById('btnCopyShareLinkBar')); await tick(80); return decode(w).b; };

async function loadVariations(w, d) {
  click(w, d.getElementById('btnToggleAutoEqPopover')); click(w, d.getElementById('tabSquig')); await tick(150);
  const inp = d.getElementById('squigSearchInput'); inp.value = 'variations'; inp.dispatchEvent(new w.Event('input', { bubbles: true })); await tick(200);
  click(w, d.querySelector('#squigResultsBox button[data-mode="fr"]')); await tick(200);
}
async function solve(w, d) {
  click(w, d.getElementById('btnAutoEqToTarget'));
  const mid = { disabled: d.getElementById('btnAutoEqToTarget').disabled, text: d.getElementById('btnAutoEqToTarget').textContent.trim() };
  for (let i = 0; i < 60 && d.getElementById('btnAutoEqToTarget').disabled; i++) await tick(50);
  return mid;
}

console.log('1) controls exist with defaults');
let { w, d, errors } = await boot();
ok(errors.length === 0, 'no runtime errors at boot');
ok(d.getElementById('solverBandsSelect')?.value === '10' && d.getElementById('solverTrebleSelect')?.value === 'gentle', 'defaults: 10 bands, treble gentle');
ok(d.querySelectorAll('#solverBandsSelect option').length === 9, 'Bands offers 2-10');
ok(d.getElementById('solverBandsSelect').closest('div').nextElementSibling === d.getElementById('btnAutoEqToTarget'), 'controls sit directly before the AutoEQ button');

console.log('2) AutoEQ button: async, button state, result');
await loadVariations(w, d);
const label = d.getElementById('btnAutoEqToTarget').textContent.trim();
const mid = await solve(w, d);
ok(mid.disabled && /Solving/.test(mid.text), `button disabled and shows "${mid.text}" while solving`);
ok(!d.getElementById('btnAutoEqToTarget').disabled && d.getElementById('btnAutoEqToTarget').textContent.trim() === label, 'button restored afterwards');
const toastText = d.getElementById('toastBanner').textContent;
ok(/AutoEQ: \d+ bands?, error [\d.]+ to [\d.]+ dB RMS/.test(toastText), `toast reports result: "${toastText.slice(0, 80)}"`);
const base = await bandsOf(w, d);
ok(base.length >= 1 && base.length <= 10, `produced ${base.length} bands`);
ok(base.every((b) => Math.abs(b[3]) <= 15 && b[4] >= 0.35 && b[4] <= 6.01), 'all bands within the solver limits (Q 0.35-6, gain +/-15)');
ok(errors.length === 0, 'no runtime errors during solve');

console.log('3) settings change the result and persist');
d.getElementById('solverBandsSelect').value = '2'; d.getElementById('solverBandsSelect').dispatchEvent(new w.Event('change', { bubbles: true }));
d.getElementById('solverTrebleSelect').value = 'off'; d.getElementById('solverTrebleSelect').dispatchEvent(new w.Event('change', { bubbles: true }));
await solve(w, d);
const two = await bandsOf(w, d);
ok(two.length <= 2, `Bands=2 respected (${two.length})`);
await tick(700);   // session auto-save is debounced
const saved = JSON.parse(w.localStorage.getItem('sonadsp_session_v1') || '{}');
ok(saved.solver && saved.solver.maxBands === 2 && saved.solver.treble === 'off', `settings saved in session: ${JSON.stringify(saved.solver)}`);
const store = w.localStorage.getItem('sonadsp_session_v1');
({ w, d, errors } = await boot('', (win) => win.localStorage.setItem('sonadsp_session_v1', store)));
await tick(100);
ok(d.getElementById('solverBandsSelect').value === '2' && d.getElementById('solverTrebleSelect').value === 'off', 'settings restored after reload');
({ w, d, errors } = await boot('', (win) => win.localStorage.setItem('sonadsp_session_v1', JSON.stringify({ v: 1, ts: Date.now(), solver: { maxBands: 999, treble: '<script>' }, bands: [] }))));
await tick(100);
ok(d.getElementById('solverBandsSelect').value === '10' && d.getElementById('solverTrebleSelect').value === 'gentle' && errors.length === 0, 'garbage stored settings are sanitized to defaults');

console.log('4) rapid clicks are safe (newer request supersedes older)');
({ w, d, errors } = await boot());
await loadVariations(w, d);
click(w, d.getElementById('btnAutoEqToTarget')); click(w, d.getElementById('btnAutoEqToTarget')); click(w, d.getElementById('btnAutoEqToTarget'));
for (let i = 0; i < 60 && d.getElementById('btnAutoEqToTarget').disabled; i++) await tick(50);
ok(!d.getElementById('btnAutoEqToTarget').disabled && errors.length === 0, 'settles cleanly, button usable');
ok((await bandsOf(w, d)).length >= 1, 'bands present');

console.log('5) undo restores the previous bands after AutoEQ');
const before = await bandsOf(w, d);
d.getElementById('solverBandsSelect').value = '3'; d.getElementById('solverBandsSelect').dispatchEvent(new w.Event('change', { bubbles: true }));
await solve(w, d);
d.activeElement?.blur?.();   // the search popover left a text field focused; the app (correctly) ignores Ctrl+Z while typing
w.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true })); await tick(100);
const after = await bandsOf(w, d);
ok(JSON.stringify(after.map((b) => b.slice(0, 5))) === JSON.stringify(before.map((b) => b.slice(0, 5))), 'Ctrl+Z returns to the earlier bands');

console.log('6) offline AI fallback: prompt shaping now actually changes the result');
({ w, d, errors } = await boot());
await loadVariations(w, d);
const lowGain = (bs) => bs.filter((b) => b[2] < 200).reduce((s, b) => s + b[3], 0);
d.getElementById('aiPromptInput').value = 'balanced';
click(w, d.getElementById('btnRunAiController')); await tick(900);
const plain = await bandsOf(w, d);
d.getElementById('aiPromptInput').value = 'warm sub-bass +8 dB';
click(w, d.getElementById('btnRunAiController')); await tick(900);
const warm = await bandsOf(w, d);
ok(errors.length === 0, 'no runtime errors');
ok(lowGain(warm) - lowGain(plain) >= 1.5, `"warm sub-bass +8 dB" adds low-end gain (sum below 200 Hz: ${lowGain(plain).toFixed(1)} -> ${lowGain(warm).toFixed(1)} dB)`);

console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
