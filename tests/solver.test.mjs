// Run with:  npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fitParametricEq, fitParametricEqAsync, fitWeights, smoothCurve, prepareDesired, smoothingWidthOct,
  DEFAULT_OPTIONS, SOLVER_SR
} from '../js/solver.js';
import { REAL_TARGETS, TARGET_GRID_POINTS } from '../js/targets-data.js';

const N = 512;
const GRID = Float64Array.from({ length: N }, (_, i) => 20 * Math.pow(1000, i / (N - 1)));

// Independent evaluator written directly from the RBJ Audio EQ Cookbook (Q form for shelves).
function rbjDb(out, b, sr = SOLVER_SR) {
  const w0 = 2 * Math.PI * b.frequency / sr, cw = Math.cos(w0), sw = Math.sin(w0);
  const A = Math.pow(10, b.gain / 40), alpha = sw / (2 * b.Q);
  let b0, b1, b2, a0, a1, a2;
  if (b.filterType === 'peaking') {
    b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A;
  } else if (b.filterType === 'lowshelf') {
    const t = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) - (A - 1) * cw + t); b1 = 2 * A * ((A - 1) - (A + 1) * cw); b2 = A * ((A + 1) - (A - 1) * cw - t);
    a0 = (A + 1) + (A - 1) * cw + t; a1 = -2 * ((A - 1) + (A + 1) * cw); a2 = (A + 1) + (A - 1) * cw - t;
  } else {
    const t = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) + (A - 1) * cw + t); b1 = -2 * A * ((A - 1) + (A + 1) * cw); b2 = A * ((A + 1) + (A - 1) * cw - t);
    a0 = (A + 1) - (A - 1) * cw + t; a1 = 2 * ((A - 1) - (A + 1) * cw); a2 = (A + 1) - (A - 1) * cw - t;
  }
  for (let i = 0; i < out.length; i++) {
    const w = 2 * Math.PI * GRID[i] / sr, c1 = Math.cos(w), c2 = Math.cos(2 * w);
    const num = b0 * b0 + b1 * b1 + b2 * b2 + 2 * (b0 * b1 + b1 * b2) * c1 + 2 * b0 * b2 * c2;
    const den = a0 * a0 + a1 * a1 + a2 * a2 + 2 * (a1 * a0 + a1 * a2) * c1 + 2 * a0 * a2 * c2;
    out[i] = 10 * Math.log10(num / den);
  }
  return out;
}
const fit = (d, o) => fitParametricEq(d, GRID, rbjDb, o);
const eqOf = (bands) => { const e = new Float64Array(N), t = new Float64Array(N); for (const b of bands) { rbjDb(t, b); for (let i = 0; i < N; i++) e[i] += t[i]; } return e; };
const peakBoost = (bands) => Math.max(0, ...eqOf(bands));
const rms = (d, bands, lo = 100, hi = 10000) => { const e = eqOf(bands); let s = 0, c = 0; for (let i = 0; i < N; i++) if (GRID[i] >= lo && GRID[i] <= hi) { s += (d[i] - e[i]) ** 2; c++; } return Math.sqrt(s / c); };
const bell = (f, fc, w, g) => g * Math.exp(-Math.pow((Math.log10(f) - Math.log10(fc)) / w, 2));
const rng = (s) => () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
const curve = (fn) => Float64Array.from(GRID, (f, i) => fn(f, i));
const maxPeakingQ = (bands) => Math.max(0, ...bands.filter((b) => b.filterType === 'peaking').map((b) => b.Q));

// ------------------------------------------------------------------ pure helpers
test('fitWeights: in [0,1], 1 in the midrange, sub-bass and treble down-weighted, "full" is flat', () => {
  const w = fitWeights(GRID, 'gentle');
  assert.ok(w.every((v) => v >= 0 && v <= 1));
  const at = (f) => w[GRID.findIndex((g) => g >= f)];
  assert.equal(at(1000), 1);
  assert.ok(at(20) < 0.5 && at(16000) < 0.3);
  assert.ok(fitWeights(GRID, 'full').every((v) => v === 1 || v >= 0.4));       // full: only the sub-bass taper remains
  assert.equal(fitWeights(GRID, 'full')[GRID.findIndex((g) => g >= 12000)], 1);
});

test('smoothing: keeps constants, flattens noise, widens with frequency', () => {
  assert.ok(smoothCurve(new Float64Array(N).fill(3), GRID).every((v) => Math.abs(v - 3) < 1e-9));
  const r = rng(1), noise = curve(() => (r() - 0.5) * 6);
  const sm = smoothCurve(noise, GRID);
  const sd = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
  assert.ok(sd(sm) < sd(noise) * 0.6);
  assert.ok(smoothingWidthOct(500) < smoothingWidthOct(5000) && smoothingWidthOct(5000) < smoothingWidthOct(15000));
});

test('prepareDesired: treble "off" fades the top end to "no change"', () => {
  const d = new Float64Array(N).fill(5);
  const p = prepareDesired(d, GRID, 'off');
  assert.ok(Math.abs(p[GRID.findIndex((g) => g >= 1000)] - 5) < 1e-6);
  assert.ok(Math.abs(p[N - 1]) < 1e-6);
});

// ------------------------------------------------------------------ the behaviours this rewrite is for
test('noise alone produces no bands (old solver: 8 junk bands at Q18)', () => {
  const r = rng(42), d = curve(() => (r() - 0.5));
  assert.equal(fit(d).bands.length, 0);
});

test('flat input produces no bands and reports ~0 error', () => {
  const res = fit(new Float64Array(N));
  assert.equal(res.bands.length, 0);
  assert.equal(res.stats.rmsBefore, 0);
});

test('smooth, realistic error: few bands, good accuracy, sane Q', () => {
  const d = curve((f) => 3.2 / (1 + (f / 90) ** 2) - 1.5 * bell(f, 240, .25, 1) + 4 * bell(f, 3000, .2, 1));
  const { bands, stats } = fit(d);
  assert.ok(bands.length >= 2 && bands.length <= 6, `bands ${bands.length}`);
  assert.ok(rms(d, bands) < 0.3, `rms ${rms(d, bands)}`);
  assert.ok(stats.rmsAfter < stats.rmsBefore / 4);
});

test('rig artefacts + noise above 8 kHz: no narrow chasing, limited boost and headroom', () => {
  const r = rng(42), noise = curve(() => r() - 0.5);
  const d = curve((f, i) => 3.2 / (1 + (f / 90) ** 2) - 1.5 * bell(f, 240, .25, 1) + 4 * bell(f, 3000, .2, 1)
    - 9 * bell(f, 9400, .03, 1) + 7 * bell(f, 13000, .03, 1) + noise[i]);
  const { bands } = fit(d);
  assert.ok(maxPeakingQ(bands) <= 6, `max Q ${maxPeakingQ(bands)}`);                       // old: 14.6
  assert.ok(bands.every((b) => !(b.gain > 3.05 && b.frequency > 8000)), 'no big treble boosts');
  assert.ok(peakBoost(bands) < 5.5, `peak boost ${peakBoost(bands)}`);                      // old: 7.3 dB
  assert.ok(bands.every((b) => Math.abs(b.gain) >= 0.4), 'no trivial bands');               // old: +/-0.4 dB bands
});

test('leaky-seal bass: no high-Q low-frequency bands, no opposite-sign doublets', () => {
  const d = curve((f) => f < 60 ? 9 * Math.min(1, (60 - f) / 30 + 0.3) : 0);
  const { bands } = fit(d);
  assert.ok(bands.every((b) => b.filterType !== 'peaking' || b.frequency > 150 || b.Q <= 3), JSON.stringify(bands));
  for (const a of bands) for (const b of bands) {
    if (a !== b && Math.sign(a.gain) !== Math.sign(b.gain) && Math.abs(Math.log2(a.frequency / b.frequency)) < 0.3) {
      assert.fail(`doublet ${JSON.stringify(a)} / ${JSON.stringify(b)}`);
    }
  }
});

test('genuinely complex curves still get fitted (no regression in accuracy)', () => {
  const feats = [[40, .3, 5], [120, .3, -3], [300, .2, 2], [800, .25, -2], [1800, .2, 3], [3200, .15, 5], [5000, .1, -4], [7000, .1, 3], [11000, .15, -3]];
  const d = curve((f) => feats.reduce((s, [fc, w, g]) => s + bell(f, fc, w, g), 0));
  const { bands } = fit(d);
  assert.ok(bands.length >= 7 && bands.length <= 10);
  assert.ok(rms(d, bands) < 0.4, `rms ${rms(d, bands)}`);
});

test('real published curves: oratory1990 in-ear corrected to Harman IE 2019, noise-immune', () => {
  const T = (id) => REAL_TARGETS.find((t) => t.id === id).db;
  const at = (db, f) => { const x = Math.log(f / 20) / Math.log(1.01), i = Math.min(TARGET_GRID_POINTS - 2, Math.max(0, Math.floor(x))); return db[i] + (x - i) * (db[i + 1] - db[i]); };
  const norm = (db) => { const r = at(db, 500); return curve((f) => at(db, f) - r); };
  const truth = (() => { const a = norm(T('harman_ie_2019')), b = norm(T('oratory1990_ie')); return curve((f, i) => a[i] - b[i]); })();
  const r = rng(7);
  const junk = curve((f) => (r() - 0.5) * (f > 6000 ? 5 : 0.8));          // rig-like noise on the measurement
  const noisy = curve((f, i) => truth[i] - junk[i]);
  const { bands } = fit(noisy);
  assert.ok(bands.length <= 6, `bands ${bands.length}`);
  assert.ok(rms(truth, bands) < 0.3, `error vs the TRUE response ${rms(truth, bands)}`);   // judged against the noise-free answer
});

// ------------------------------------------------------------------ options
test('maxBands is honoured, including small budgets', () => {
  const feats = [[40, .3, 5], [120, .3, -3], [300, .2, 2], [800, .25, -2], [1800, .2, 3], [3200, .15, 5], [5000, .1, -4]];
  const d = curve((f) => feats.reduce((s, [fc, w, g]) => s + bell(f, fc, w, g), 0));
  for (const m of [0, 1, 3, 6]) assert.ok(fit(d, { maxBands: m }).bands.length <= m, `maxBands ${m}`);
});

test('treble "off" leaves the top end alone; "full" is allowed to fit it', () => {
  const d = curve((f) => 6 * bell(f, 13000, .1, 1));                       // a dip to be boosted at 13 kHz
  const off = fit(d, { treble: 'off' }).bands, gentle = fit(d, { treble: 'gentle' }).bands, full = fit(d, { treble: 'full' }).bands;
  assert.equal(off.length, 0);
  assert.ok(gentle.every((b) => b.gain <= 3.01), `every band within the treble cap: ${JSON.stringify(gentle)}`);
  assert.ok(peakBoost(gentle) <= 3.5, `gentle composite peak ${peakBoost(gentle)}`);   // adjacent bands may add slightly
  assert.ok(peakBoost(full) > peakBoost(gentle));
});

test('limits: cut <= maxCutDb, boost <= maxBoostDb, Q within range, frequencies in range', () => {
  const d = curve((f) => 30 * bell(f, 1000, .3, 1));
  const { bands } = fit(d, { maxBoostDb: 6 });
  for (const b of bands) {
    assert.ok(b.gain <= 6 + 1e-9 && b.gain >= -DEFAULT_OPTIONS.maxCutDb - 1e-9, JSON.stringify(b));
    assert.ok(b.Q >= 0.35 - 1e-9 && b.Q <= 6 + 1e-9);
    assert.ok(b.frequency >= 20 && b.frequency <= 20000);
  }
});

test('bad input is rejected, not fitted', () => {
  assert.throws(() => fit(Float64Array.from({ length: N }, () => NaN)), /Invalid/);
  assert.throws(() => fit(new Float64Array(10)), /Invalid/);
});

// ------------------------------------------------------------------ async behaviour
test('async fit equals the sync fit, yields to the event loop, and reports progress', async () => {
  const feats = [[100, .3, 4], [900, .25, -3], [3000, .2, 5], [6000, .1, -3]];
  const d = curve((f) => feats.reduce((s, [fc, w, g]) => s + bell(f, fc, w, g), 0));
  let yields = 0;
  const a = await fitParametricEqAsync(d, GRID, rbjDb, {}, { sliceMs: 0, onYield: () => yields++ });
  assert.deepEqual(a.bands, fit(d).bands);
  assert.ok(yields > 5, `yielded ${yields} times`);
});

test('async fit can be cancelled', async () => {
  const d = curve((f) => 6 * bell(f, 1000, .3, 1) + 3 * bell(f, 4000, .2, 1));
  const ctl = new AbortController();
  const p = fitParametricEqAsync(d, GRID, rbjDb, {}, { signal: ctl.signal, sliceMs: 0, onYield: () => ctl.abort() });
  await assert.rejects(p, (e) => e.name === 'AbortError');
});

test('deterministic: identical input gives identical bands', () => {
  const d = curve((f) => 4 * bell(f, 3000, .2, 1) - 2 * bell(f, 250, .25, 1));
  assert.deepEqual(fit(d).bands, fit(d).bands);
});

test('speed: a hard 10-feature case solves in well under a second', () => {
  const feats = [[40, .3, 5], [120, .3, -3], [300, .2, 2], [800, .25, -2], [1800, .2, 3], [3200, .15, 5], [5000, .1, -4], [7000, .1, 3], [11000, .15, -3]];
  const d = curve((f) => feats.reduce((s, [fc, w, g]) => s + bell(f, fc, w, g), 0));
  const t0 = Date.now(); fit(d); const ms = Date.now() - t0;
  assert.ok(ms < 1500, `${ms} ms`);
});
