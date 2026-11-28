// solver.js — parametric EQ fitter for the "AutoEQ to Target" button.
//
// Pure module (no DOM, no globals). The biquad maths stays in app.js, which also feeds the audio
// engine; the solver receives it as `evalBand(outDb, band)` and `grid` (the log-frequency grid),
// so the fit is always judged by exactly the filters the user will hear.
//
// Why this exists: the original fitter minimised an unweighted error over the whole 20 Hz-20 kHz
// grid. Measured above ~8 kHz (and below ~50 Hz) the data is dominated by ear-canal and seal
// artefacts that differ from ear to ear, so the fitter spent bands, Q and headroom reproducing
// noise: Q 6-15 notch fills, +8 dB boosts at 13 kHz, +/-0.4 dB Q18 bands. This version:
//   1. smooths the error curve, lightly in the mids and harder in the treble;
//   2. weights the fit by frequency (sub-bass and treble count for less);
//   3. limits Q (tighter at the extremes) and caps boosts (tighter in the treble);
//   4. prunes bands that do not earn their place, which also removes opposite-sign "doublets";
//   5. yields to the UI thread so the page never freezes.

export const SOLVER_SR = 48000; // fixed design rate: results must not depend on the visitor's sound card

export const TREBLE_MODES = ['gentle', 'off', 'full'];

export const DEFAULT_OPTIONS = {
  maxBands: 10,
  treble: 'gentle',     // 'gentle' = fit above 8 kHz with low weight and small boosts; 'off' = leave it alone; 'full' = no special treatment
  maxBoostDb: 9,
  maxCutDb: 15,
  minGainDb: 0.4,       // bands quieter than this are dropped
  minImprove: 0.03,     // a new band must reduce the weighted mean-square error (dB^2) by at least this
  pruneTolerance: 0.02, // a band is removed if dropping it costs less than this (dB^2)
  stopRms: 0.15         // good enough: weighted RMS error (dB)
};

const FREQ_MIN = 20;
const PEAK_Q_MIN = 0.35;
const SHELF_Q_MIN = 0.35;
const SHELF_Q_MAX = 1.0;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const smoothstep = (x) => { const t = clamp(x, 0, 1); return t * t * (3 - 2 * t); };
const log2 = Math.log2;

// ---------------------------------------------------------------- frequency-dependent policy

function trebleShape(treble) {
  if (treble === 'off') return { start: 6000, end: 10000, floor: 0.25, centreMax: 9000, boostEnd: 6000 };
  if (treble === 'full') return null;
  return { start: 7000, end: 12000, floor: 0.2, centreMax: 14000, boostEnd: 12000 };
}

/** Fit weight per grid point, 0..1. Sub-bass is down-weighted (seal dependent); treble tapers off. */
export function fitWeights(grid, treble = 'gentle') {
  const shape = trebleShape(treble);
  const w = new Float64Array(grid.length);
  for (let i = 0; i < grid.length; i++) {
    const f = grid[i];
    const lf = f >= 60 ? 1 : 0.4 + 0.6 * smoothstep(log2(f / 20) / log2(60 / 20));
    const hf = shape ? 1 - (1 - shape.floor) * smoothstep(log2(f / shape.start) / log2(shape.end / shape.start)) : 1;
    w[i] = lf * hf;
  }
  return w;
}

/** Smoothing width in octaves: 1/12 up to 2 kHz, widening to 1/3 by 10 kHz. */
export function smoothingWidthOct(f) {
  if (f <= 2000) return 1 / 12;
  if (f >= 10000) return 1 / 3;
  const t = log2(f / 2000) / log2(5);
  return 1 / 12 + t * (1 / 3 - 1 / 12);
}

/** Variable-width moving average along the (log-spaced) grid. Constant curves are unchanged. */
export function smoothCurve(values, grid) {
  const n = values.length;
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + values[i];
  const octPerIndex = log2(grid[n - 1] / grid[0]) / (n - 1);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const half = Math.max(0, Math.round(smoothingWidthOct(grid[i]) / (2 * octPerIndex)));
    const lo = Math.max(0, i - half), hi = Math.min(n - 1, i + half);
    out[i] = (prefix[hi + 1] - prefix[lo]) / (hi - lo + 1);
  }
  return out;
}

/** The curve the solver actually fits: smoothed, and for treble 'off' faded to "no change" above ~10 kHz. */
export function prepareDesired(desired, grid, treble = 'gentle') {
  const out = smoothCurve(desired, grid);
  if (treble === 'off') {
    const s = trebleShape('off');
    for (let i = 0; i < out.length; i++) out[i] *= 1 - smoothstep(log2(grid[i] / s.start) / log2(s.end / s.start));
  }
  return out;
}

function peakingQMax(f, treble) {
  const hfCap = treble === 'full' ? 6 : 2.5;
  if (f < 150) return 3;
  if (f <= 6000) return 6;
  if (f >= 10000) return hfCap;
  return 6 + smoothstep(log2(f / 6000) / log2(10000 / 6000)) * (hfCap - 6);
}

function boostCap(f, o) {
  const s = trebleShape(o.treble);
  if (!s || f <= s.start) return o.maxBoostDb;
  return o.maxBoostDb - (o.maxBoostDb - 3) * smoothstep(log2(f / s.start) / log2(s.boostEnd / s.start));
}

// ---------------------------------------------------------------- the fit (generator so it can yield)

function* fitGen(desiredRaw, grid, evalBand, options) {
  const o = { ...DEFAULT_OPTIONS, ...options };
  const n = grid.length;
  if (desiredRaw.length !== n || !Array.from(desiredRaw).every(Number.isFinite)) {
    throw new Error('Invalid frequency response for EQ fitting');
  }
  if (!TREBLE_MODES.includes(o.treble)) o.treble = 'gentle';
  const sr = o.sr || SOLVER_SR;
  const maxFreq = Math.min(20000, sr * 0.49);
  const shape = trebleShape(o.treble);
  const centreMax = Math.min(maxFreq, shape ? shape.centreMax : maxFreq);

  const target = prepareDesired(desiredRaw, grid, o.treble);
  const w = fitWeights(grid, o.treble);
  let wsum = 0;
  for (let i = 0; i < n; i++) wsum += grid[i] <= maxFreq ? w[i] : 0;

  const residual = Float64Array.from(target);
  const scratch = new Float64Array(n);
  const bands = [], curves = [];

  const loss = (r, curve) => {
    let s = 0;
    for (let i = 0; i < n; i++) {
      if (grid[i] > maxFreq) continue;
      const e = r[i] - (curve ? curve[i] : 0);
      s += w[i] * e * e;
    }
    return s / wsum;
  };

  // Constraints for a band of this type at this frequency.
  const limits = (type, f) => type === 'peaking'
    ? { fLo: FREQ_MIN, fHi: centreMax, qLo: PEAK_Q_MIN, qHi: peakingQMax(f, o.treble) }
    : type === 'lowshelf'
      ? { fLo: 30, fHi: 600, qLo: SHELF_Q_MIN, qHi: SHELF_Q_MAX }
      : { fLo: 1500, fHi: centreMax, qLo: SHELF_Q_MIN, qHi: SHELF_Q_MAX };
  const constrain = (b) => {
    const f = clamp(b.frequency, limits(b.filterType, b.frequency).fLo, limits(b.filterType, b.frequency).fHi);
    const L = limits(b.filterType, f);
    return {
      filterType: b.filterType,
      frequency: f,
      Q: clamp(b.Q, L.qLo, L.qHi),
      // A high shelf lifts everything above its corner, so its boost is capped by what it does at the top.
      gain: clamp(b.gain, -o.maxCutDb, b.filterType === 'highshelf' ? Math.min(boostCap(f, o), boostCap(centreMax, o)) : boostCap(f, o))
    };
  };

  function* refine(seed, r, rounds = 40) {
    let band = constrain(seed);
    const evaluate = (b) => { evalBand(scratch, b); return loss(r, scratch); };
    let score = evaluate(band);
    let steps = [0.5, 0.65, 2]; // octaves, log2(Q), dB
    for (let round = 0; round < rounds; round++) {
      let improved = false;
      for (let axis = 0; axis < 3; axis++) {
        for (const dir of [-1, 1]) {
          const t = { ...band };
          if (axis === 0) t.frequency = band.frequency * 2 ** (dir * steps[0]);
          if (axis === 1) t.Q = band.Q * 2 ** (dir * steps[1]);
          if (axis === 2) t.gain = band.gain + dir * steps[2];
          const trial = constrain(t);
          const next = evaluate(trial);
          if (next < score - 1e-9) { band = trial; score = next; improved = true; }
        }
      }
      if (!improved) steps = steps.map((v) => v * 0.5);
      if (steps[2] < 0.01) break;
      yield;
    }
    return { band, score };
  }

  function* polish(passes) {
    for (let pass = 0; pass < passes; pass++) {
      const before = loss(residual);
      for (let j = 0; j < bands.length; j++) {
        for (let i = 0; i < n; i++) residual[i] += curves[j][i];
        bands[j] = (yield* refine(bands[j], residual)).band;
        evalBand(curves[j], bands[j]);
        for (let i = 0; i < n; i++) residual[i] -= curves[j][i];
      }
      if (before - loss(residual) < 1e-5) break;
    }
  }

  // ---- greedy placement: always judged on the weighted, smoothed error ----
  const budget = clamp(Math.floor(o.maxBands) || 0, 0, 10);
  for (let k = 0; k < budget; k++) {
    if (Math.sqrt(loss(residual)) < o.stopRms) break;
    const peaks = [];
    for (let i = 0; i < n && grid[i] <= centreMax; i++) {
      const v = w[i] * Math.abs(residual[i]);
      const left = i === 0 ? -1 : w[i - 1] * Math.abs(residual[i - 1]);
      const right = i === n - 1 || grid[i + 1] > centreMax ? -1 : w[i + 1] * Math.abs(residual[i + 1]);
      if (v >= left && v >= right) peaks.push(i);
    }
    peaks.sort((a, b) => w[b] * Math.abs(residual[b]) - w[a] * Math.abs(residual[a]));
    const current = loss(residual);
    let best = { score: current, band: null };
    for (const i of peaks.slice(0, 3)) {
      for (const Q of [0.8, 2, 4]) {
        const c = yield* refine({ filterType: 'peaking', frequency: grid[i], gain: residual[i], Q }, residual);
        if (c.score < best.score) best = c;
      }
    }
    for (const [filterType, f0, edgeFreq] of [['lowshelf', 100, grid[0]], ['highshelf', 8000, maxFreq]]) {
      let edge = 0;
      for (let i = 0; i < n; i++) if (grid[i] <= edgeFreq) edge = i;
      const c = yield* refine({ filterType, frequency: f0, gain: residual[edge], Q: Math.SQRT1_2 }, residual);
      if (c.score < best.score) best = c;
    }
    if (!best.band || current - best.score < o.minImprove) break;
    bands.push(best.band);
    const curve = evalBand(new Float64Array(n), best.band);
    curves.push(curve);
    for (let i = 0; i < n; i++) residual[i] -= curve[i];
    yield* polish(2);
  }
  yield* polish(5);

  // ---- pruning: drop bands that barely matter (this also dissolves opposite-sign doublets) ----
  for (let guard = 0; guard < 12 && bands.length; guard++) {
    const base = loss(residual);
    let victim = -1, victimCost = Infinity;
    for (let j = 0; j < bands.length; j++) {
      const trivial = Math.abs(bands[j].gain) < o.minGainDb;
      for (let i = 0; i < n; i++) scratch[i] = residual[i] + curves[j][i];
      const cost = loss(scratch) - base;
      if ((trivial && cost < o.pruneTolerance * 4) || cost < o.pruneTolerance) {
        if (cost < victimCost) { victim = j; victimCost = cost; }
      }
    }
    if (victim < 0) break;
    for (let i = 0; i < n; i++) residual[i] += curves[victim][i];
    bands.splice(victim, 1);
    curves.splice(victim, 1);
    yield* polish(1);
  }

  const out = bands
    .map((b) => ({
      filterType: b.filterType,
      frequency: Math.round(clamp(b.frequency, FREQ_MIN, maxFreq)),
      gain: Number(b.gain.toFixed(1)),
      Q: Number(b.Q.toFixed(2))
    }))
    .filter((b) => Math.abs(b.gain) >= 0.1)
    .sort((a, b) => a.frequency - b.frequency);

  // Honest report: measured on the raw (unsmoothed, unweighted) error over 100 Hz - 10 kHz.
  const eq = new Float64Array(n);
  for (const b of out) { evalBand(scratch, b); for (let i = 0; i < n; i++) eq[i] += scratch[i]; }
  const rms = (useEq) => {
    let s = 0, c = 0;
    for (let i = 0; i < n; i++) {
      if (grid[i] < 100 || grid[i] > 10000) continue;
      const e = desiredRaw[i] - (useEq ? eq[i] : 0);
      s += e * e; c++;
    }
    return Math.sqrt(s / Math.max(1, c));
  };
  let peakBoost = 0;
  for (let i = 0; i < n; i++) peakBoost = Math.max(peakBoost, eq[i]);
  return { bands: out, stats: { rmsBefore: rms(false), rmsAfter: rms(true), peakBoostDb: peakBoost } };
}

/** Synchronous fit. Returns { bands: [{filterType, frequency, gain, Q}], stats }. */
export function fitParametricEq(desiredDb, grid, evalBand, options = {}) {
  const it = fitGen(desiredDb, grid, evalBand, options);
  let step;
  do { step = it.next(); } while (!step.done);
  return step.value;
}

/** Same result, but hands control back to the browser every ~`sliceMs` so the page stays responsive.
 *  Pass an AbortSignal to cancel; it rejects with an AbortError. */
export async function fitParametricEqAsync(desiredDb, grid, evalBand, options = {}, { signal, sliceMs = 12, onYield } = {}) {
  const it = fitGen(desiredDb, grid, evalBand, options);
  const now = () => (globalThis.performance ? performance.now() : Date.now());
  let t0 = now();
  for (;;) {
    if (signal && signal.aborted) throw Object.assign(new Error('AutoEQ cancelled'), { name: 'AbortError' });
    const step = it.next();
    if (step.done) return step.value;
    if (now() - t0 >= sliceMs) {
      if (onYield) onYield();
      await new Promise((r) => setTimeout(r, 0));
      t0 = now();
    }
  }
}
