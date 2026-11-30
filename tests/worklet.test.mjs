// Runs the REAL AudioWorklet processor in Node: the module source is produced by buildWorkletSource(),
// exactly what the app hands to audioWorklet.addModule(), and the audio it produces is checked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const esbuild = await import('esbuild').catch(() => null);   // dev dependency: the rename test is skipped without it
import { buildWorkletSource } from '../js/worklet.js';

function makeProcessor(source) {
  let P;
  class AudioWorkletProcessor { constructor() { this.port = {}; } }
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', source)(AudioWorkletProcessor, (n, c) => { P = c; }, 48000);
  return P;
}
let Proc = makeProcessor(buildWorkletSource());

const SR = 48000;
function render(bands0, events, hz, blocks = 100) {
  const p = new Proc({ processorOptions: { bands: bands0 } });
  const out = []; let phase = 0;
  for (let b = 0; b < blocks; b++) {
    if (events[b]) p.port.onmessage({ data: { bands: events[b] } });
    const i = new Float32Array(128), i2 = new Float32Array(128), o = new Float32Array(128), o2 = new Float32Array(128);
    for (let n = 0; n < 128; n++) { i[n] = Math.sin(phase); i2[n] = i[n]; phase += 2 * Math.PI * hz / SR; }
    p.process([[i, i2]], [[o, o2]]);
    out.push(...o);
  }
  return out;
}
const maxStep = (o, from = 1) => { let m = 0; for (let i = from; i < o.length; i++) m = Math.max(m, Math.abs(o[i] - o[i - 1])); return m; };
const natural = (hz) => 2 * Math.sin(Math.PI * hz / SR);
const pass = (type, a) => [{ t: type, f: type === 'lowpass' ? 500 : 2000, q: 0.707, g: 0, a }];

test('toggling a high-pass or low-pass is click-free (was 17x / 3x a clean sine step)', () => {
  for (const [type, hz] of [['highpass', 331], ['lowpass', 3137]]) {
    for (const [name, start, ev] of [
      ['bypass', pass(type, true), { 50: pass(type, false) }],
      ['enable', pass(type, false), { 50: pass(type, true) }],
      ['rapid on/off', pass(type, true), { 20: pass(type, false), 40: pass(type, true), 60: pass(type, false), 80: pass(type, true) }]
    ]) {
      const ratio = maxStep(render(start, ev, hz)) / natural(hz);
      assert.ok(ratio < 1.15, `${type} ${name}: largest sample step is ${ratio.toFixed(2)}x a clean sine`);
    }
  }
});

test('after a pass filter is bypassed the audio becomes exactly the dry signal', () => {
  // The crossfade uses the worklet's 16 ms smoothing, which settles (to 1e-4) after ~150 ms = ~55 blocks.
  const hz = 1013, out = render(pass('highpass', true), { 10: pass('highpass', false) }, hz, 90);
  let phase = 0; const ref = []; for (let n = 0; n < out.length; n++) { ref.push(Math.fround(Math.sin(phase))); phase += 2 * Math.PI * hz / SR; }
  for (let n = 75 * 128; n < out.length; n++) assert.ok(Math.abs(out[n] - ref[n]) < 1e-6, `sample ${n}`);
});

test('a pass filter that stays on still filters (the crossfade does not weaken it)', () => {
  const o = render(pass('highpass', true), {}, 331);                       // 331 Hz through a 2 kHz high-pass
  assert.ok(Math.max(...o.slice(-1000).map(Math.abs)) < 0.1);
  const lp = render(pass('lowpass', true), {}, 3137);                      // 3.1 kHz through a 500 Hz low-pass
  assert.ok(Math.max(...lp.slice(-1000).map(Math.abs)) < 0.1);
});

test('peaking and shelf filters are unaffected: no new clicks when bypassed', () => {
  for (const type of ['peaking', 'lowshelf', 'highshelf']) {
    const mk = (a) => [{ t: type, f: 2000, q: 0.707, g: 6, a }];
    const steady = maxStep(render(mk(true), {}, 1013), 256);
    const toggled = maxStep(render(mk(true), { 50: mk(false) }, 1013), 256);
    assert.ok(toggled < steady * 1.4, `${type}: toggled ${toggled.toFixed(3)} vs steady ${steady.toFixed(3)}`);
  }
});

test('stays finite and bounded under extreme settings and rapid toggling', () => {
  const ev = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [i * 2, [{ t: 'highpass', f: 20 + i * 300, q: 18, g: 0, a: i % 2 === 0 }]]));
  const o = render([{ t: 'highpass', f: 20, q: 18, g: 0, a: true }], ev, 1013, 110);
  assert.ok(o.every(Number.isFinite) && Math.max(...o.map(Math.abs)) < 10);
});

test('the worklet source is self-contained and registers the processor', () => {
  const src = buildWorkletSource();
  assert.match(src, /^function computeBiquadCoeffs\(/);
  assert.match(src, /registerProcessor\('sona-eq'/);
  assert.doesNotThrow(() => makeProcessor(src));
});

test('still correct when a bundler renames computeBiquadCoeffs (the worklet body is renamed with it)', { skip: !esbuild && 'esbuild not installed (npm install)' }, async () => {
  // Two modules defining the same top-level name make esbuild rename one of them to computeBiquadCoeffs2.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-rename-'));
  fs.writeFileSync(path.join(dir, 'other.js'), "export function computeBiquadCoeffs() { return 'decoy'; }\n");
  fs.writeFileSync(path.join(dir, 'entry.js'),
    `import { computeBiquadCoeffs as decoy } from './other.js';\nimport { buildWorkletSource } from ${JSON.stringify(new URL('../js/worklet.js', import.meta.url).pathname)};\nglobalThis.__decoy = decoy; globalThis.__src = buildWorkletSource();\n`);
  const out = (await esbuild.build({ entryPoints: [path.join(dir, 'entry.js')], bundle: true, format: 'iife', write: false, logLevel: 'error' })).outputFiles[0].text;
  assert.match(out, /computeBiquadCoeffs2/, 'the test must actually trigger a rename');
  const g = {}; new Function('globalThis', out)(g);
  const Renamed = makeProcessor(g.__src);
  const run = (P) => render0(P, [{ t: 'highpass', f: 500, q: 0.9, g: 0, a: true }, { t: 'peaking', f: 2000, q: 1.2, g: 6, a: true }], 1013);
  assert.deepEqual(run(Renamed), run(Proc));
});

function render0(P, bands, hz) {
  const p = new P({ processorOptions: { bands } }); const out = []; let ph = 0;
  for (let b = 0; b < 20; b++) {
    const i = new Float32Array(128), o = new Float32Array(128);
    for (let n = 0; n < 128; n++) { i[n] = Math.sin(ph); ph += 2 * Math.PI * hz / 48000; }
    p.process([[i]], [[o]]); out.push(...o);
  }
  return out;
}
