// biquad.js: RBJ Audio EQ Cookbook coefficients, the single source of truth for the graph, the solver,
// the exporters and the AudioWorklet. SELF-CONTAINED ON PURPOSE: worklet.js injects this function's
// source text into the AudioWorklet module, so it must not reference anything outside its own body.

// NOTE: self-contained on purpose. Its source text is injected into the AudioWorklet,
// so it must not reference anything outside its own body.
// Writes normalized [b0, b1, b2, a1, a2] into `out` (allocated if omitted).
export function computeBiquadCoeffs(type, freq, gainDb, Q, sr, fixedShelf, out) {
  out = out || new Float64Array(5);
  const isShelf = type === 'lowshelf' || type === 'highshelf';
  const f0 = Math.max(20, Math.min(sr * 0.49, freq));
  const q = fixedShelf && isShelf ? Math.SQRT1_2 : Math.max(0.1, Math.min(18.0, Q));
  const A = Math.pow(10, Math.max(-40, Math.min(40, gainDb)) / 40);
  const w0 = (2 * Math.PI * f0) / sr;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * q);

  let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;

  switch (type) {
    case 'peaking':
      b0 = 1 + alpha * A;
      b1 = -2 * cosW0;
      b2 = 1 - alpha * A;
      a0 = 1 + alpha / A;
      a1 = -2 * cosW0;
      a2 = 1 - alpha / A;
      break;
    case 'lowshelf': {
      const k2 = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) - (A - 1) * cosW0 + k2);
      b1 = 2 * A * ((A - 1) - (A + 1) * cosW0);
      b2 = A * ((A + 1) - (A - 1) * cosW0 - k2);
      a0 = (A + 1) + (A - 1) * cosW0 + k2;
      a1 = -2 * ((A - 1) + (A + 1) * cosW0);
      a2 = (A + 1) + (A - 1) * cosW0 - k2;
      break;
    }
    case 'highshelf': {
      const k2 = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) + (A - 1) * cosW0 + k2);
      b1 = -2 * A * ((A - 1) + (A + 1) * cosW0);
      b2 = A * ((A + 1) + (A - 1) * cosW0 - k2);
      a0 = (A + 1) - (A - 1) * cosW0 + k2;
      a1 = 2 * ((A - 1) - (A + 1) * cosW0);
      a2 = (A + 1) - (A - 1) * cosW0 - k2;
      break;
    }
    case 'lowpass':
      b0 = (1 - cosW0) / 2;
      b1 = 1 - cosW0;
      b2 = (1 - cosW0) / 2;
      a0 = 1 + alpha;
      a1 = -2 * cosW0;
      a2 = 1 - alpha;
      break;
    case 'highpass':
      b0 = (1 + cosW0) / 2;
      b1 = -(1 + cosW0);
      b2 = (1 + cosW0) / 2;
      a0 = 1 + alpha;
      a1 = -2 * cosW0;
      a2 = 1 - alpha;
      break;
  }

  out[0] = b0 / a0;
  out[1] = b1 / a0;
  out[2] = b2 / a0;
  out[3] = a1 / a0;
  out[4] = a2 / a0;
  return out;
}
