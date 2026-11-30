// worklet.js: the AudioWorklet EQ engine (stereo TDF-II biquad cascade with smoothed parameters).
// Its source text is injected into a Blob module, so the body must stay self-contained.

import { computeBiquadCoeffs } from './biquad.js';

// --------------------------------------------------------------------
// AudioWorklet EQ engine. Its body is stringified into the worklet module,
// so it must stay self-contained (computeBiquadCoeffs is prepended to it).
// --------------------------------------------------------------------
export function sonaEqWorkletBody() {
  const N = 10;
  const TAU = 0.016;

  class SonaEqProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      this.bands = [];
      for (let i = 0; i < N; i++) {
        this.bands.push({
          type: 'peaking',
          active: false,
          tlf: Math.log(1000), tlq: 0, tg: 0, // targets: ln(freq), ln(Q), gain dB
          clf: Math.log(1000), clq: 0, cg: 0, // smoothed current values
          tm: 0, cm: 0,                       // pass filters: target / current wet-dry mix (crossfade)
          z: new Float64Array(4)              // TDF-II state, 2 channels x (z1, z2)
        });
      }
      this.coef = new Float64Array(5);
      const init = options && options.processorOptions;
      if (init && init.bands) this.applyParams(init.bands, true);
      this.port.onmessage = (ev) => {
        const m = ev.data;
        if (m && m.bands) this.applyParams(m.bands, false);
      };
    }

    applyParams(list, snap) {
      for (let i = 0; i < N; i++) {
        const p = list[i];
        const b = this.bands[i];
        if (!p) { b.active = false; b.tg = 0; b.tm = 0; continue; }
        const pass = p.t === 'lowpass' || p.t === 'highpass';
        const wasActive = b.active;
        const typeChanged = b.type !== p.t;
        b.type = p.t;
        b.active = !!p.a;
        b.tlf = Math.log(p.f);
        b.tlq = Math.log(p.q);
        b.tg = p.a && !pass ? p.g : 0;
        b.tm = p.a && pass ? 1 : 0;
        // Sweep frequency/Q only while a band is audible; otherwise jump straight there.
        if (snap || typeChanged || !wasActive) { b.clf = b.tlf; b.clq = b.tlq; }
        if (snap) { b.cg = b.tg; b.cm = b.tm; }
      }
    }

    process(inputs, outputs) {
      const input = inputs[0];
      const output = outputs[0];
      if (!input || input.length === 0 || !output || output.length === 0) return true;

      const len = output[0].length;
      const nch = Math.min(output.length, 2);
      for (let c = 0; c < output.length; c++) {
        output[c].set(input[Math.min(c, input.length - 1)]);
      }

      const k = 1 - Math.exp(-len / (sampleRate * TAU));
      const co = this.coef;
      for (let i = 0; i < N; i++) {
        const b = this.bands[i];
        const pass = b.type === 'lowpass' || b.type === 'highpass';

        b.clf += (b.tlf - b.clf) * k;
        b.clq += (b.tlq - b.clq) * k;
        b.cg += (b.tg - b.cg) * k;
        if (Math.abs(b.tg - b.cg) < 1e-4) b.cg = b.tg;
        // Low/high-pass bands have no gain to ramp, so they crossfade between the filtered and
        // dry signal. Without this, toggling one swaps the whole waveform in a single sample (a click).
        const m0 = b.cm;
        b.cm += (b.tm - b.cm) * k;
        if (Math.abs(b.tm - b.cm) < 1e-4) b.cm = b.tm;
        const m1 = b.cm;

        const idle = pass ? (b.tm === 0 && b.cm === 0) : (b.tg === 0 && b.cg === 0);
        if (idle) { b.z.fill(0); continue; }

        computeBiquadCoeffs(b.type, Math.exp(b.clf), b.cg, Math.exp(b.clq), sampleRate, false, co);
        const b0 = co[0], b1 = co[1], b2 = co[2], a1 = co[3], a2 = co[4];
        if (!(Number.isFinite(b0) && Number.isFinite(b1) && Number.isFinite(b2) &&
              Number.isFinite(a1) && Number.isFinite(a2))) continue;

        for (let ch = 0; ch < nch; ch++) {
          const x = output[ch];
          let z1 = b.z[ch * 2];
          let z2 = b.z[ch * 2 + 1];
          if (pass && (m0 !== 1 || m1 !== 1)) {
            // mix ramps linearly across the block so it is continuous from block to block
            const dm = (m1 - m0) / len;
            for (let n = 0; n < len; n++) {
              const xn = x[n];
              const y = b0 * xn + z1;
              z1 = b1 * xn - a1 * y + z2;
              z2 = b2 * xn - a2 * y;
              x[n] = xn + (y - xn) * (m0 + dm * (n + 1));
            }
          } else {
            for (let n = 0; n < len; n++) {
              const xn = x[n];
              const y = b0 * xn + z1;
              z1 = b1 * xn - a1 * y + z2;
              z2 = b2 * xn - a2 * y;
              x[n] = y;
            }
          }
          if (!Number.isFinite(z1) || Math.abs(z1) < 1e-20) z1 = 0;
          if (!Number.isFinite(z2) || Math.abs(z2) < 1e-20) z2 = 0;
          b.z[ch * 2] = z1;
          b.z[ch * 2 + 1] = z2;
        }
      }
      return true;
    }
  }

  registerProcessor('sona-eq', SonaEqProcessor);
}

// Module source for audioWorklet.addModule(): the declaration text of computeBiquadCoeffs followed by the
// engine body. The declaration carries whatever name the function has at runtime, and the body's calls
// were renamed by the same bundler to match, so this stays correct even if a bundler renames the function
// (tests/worklet.test.mjs forces such a rename). Do not alias it to a fixed name.
export function buildWorkletSource() {
  return computeBiquadCoeffs.toString() + '\n(' + sonaEqWorkletBody.toString() + ')();';
}
