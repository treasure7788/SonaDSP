// export.js: preset and impulse-response exporters (Equalizer APO, CamillaDSP, Easy Effects, Wavelet,
// DSP JSON, minimum-phase IR .wav). Pure functions; no DOM.

import { computeBiquadCoeffs } from './biquad.js';

export function exportIrLength(sr) {
  return sr > 48000 ? 32768 : 16384; // ~340 ms: long enough for 20 Hz / low-Q filters to decay
}

// Pushes a unit impulse (scaled by the preamp) through every enabled band in series.
// Returns a minimum-phase IR as Float64Array. Band enabled flags are honoured; the
// global A/B bypass is deliberately ignored so an export always contains the profile.
export function renderImpulseResponse(bands, preampDb, sr, length) {
  const ir = new Float64Array(length);
  ir[0] = Math.pow(10, preampDb / 20);
  const co = new Float64Array(5);

  bands.forEach((band) => {
    if (!band.enabled) return;
    computeBiquadCoeffs(band.filterType, band.frequency, band.gain, band.Q, sr, false, co);
    const b0 = co[0], b1 = co[1], b2 = co[2], a1 = co[3], a2 = co[4];
    let z1 = 0, z2 = 0;
    for (let n = 0; n < length; n++) {
      const x = ir[n];
      const y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      ir[n] = y;
    }
  });

  // Short raised-cosine fade on the tail so the truncated IR never clicks.
  const fade = Math.min(1024, length >> 2);
  for (let i = 0; i < fade; i++) {
    ir[length - fade + i] *= 0.5 * (1 + Math.cos(Math.PI * (i + 1) / fade));
  }
  return ir;
}

// Mono, 32-bit IEEE float WAV (format tag 3, with the fact chunk non-PCM files should carry).
// Equalizer APO's Convolution command applies a mono IR to every channel.
export function encodeWavFloat32Mono(samples, sr) {
  const n = samples.length;
  const dataBytes = n * 4;
  const buf = new ArrayBuffer(12 + 26 + 12 + 8 + dataBytes);
  const dv = new DataView(buf);
  let p = 0;
  const str = (s) => { for (let i = 0; i < s.length; i++) dv.setUint8(p++, s.charCodeAt(i)); };
  const u32 = (v) => { dv.setUint32(p, v, true); p += 4; };
  const u16 = (v) => { dv.setUint16(p, v, true); p += 2; };

  str('RIFF'); u32(buf.byteLength - 8); str('WAVE');
  str('fmt '); u32(18);
  u16(3);          // IEEE float
  u16(1);          // channels
  u32(sr);
  u32(sr * 4);     // byte rate
  u16(4);          // block align
  u16(32);         // bits per sample
  u16(0);          // cbSize
  str('fact'); u32(4); u32(n);
  str('data'); u32(dataBytes);
  for (let i = 0; i < n; i++) { dv.setFloat32(p, samples[i], true); p += 4; }
  return buf;
}

export function fmtNum(v, digits) {
  return String(Number(Number(v).toFixed(digits)));
}

export function camillaBiquadType(t) {
  return { peaking: 'Peaking', lowshelf: 'Lowshelf', highshelf: 'Highshelf', lowpass: 'Lowpass', highpass: 'Highpass' }[t] || 'Peaking';
}

// CamillaDSP v1+ configuration. Filters use Q (not slope/bandwidth) so they match the graph.
export function buildCamillaYaml(bands, preampDb, sr, meta) {
  const active = bands.filter((b) => b.enabled);
  const L = [];
  L.push('# SonaDSP -> CamillaDSP config (CamillaDSP v1.0 or newer)');
  L.push(`# Model: ${meta.model}`);
  L.push(`# Target: ${meta.target}`);
  L.push('# EDIT the capture/playback devices below for your own setup.');
  L.push('');
  L.push('devices:');
  L.push(`  samplerate: ${sr}`);
  L.push('  chunksize: 2048');
  L.push('  capture:');
  L.push('    type: Alsa');
  L.push('    channels: 2');
  L.push('    device: "hw:Loopback,1"   # <- EDIT: your capture device');
  L.push('    format: S32LE');
  L.push('  playback:');
  L.push('    type: Alsa');
  L.push('    channels: 2');
  L.push('    device: "hw:0,0"          # <- EDIT: your DAC / output device');
  L.push('    format: S32LE');
  L.push('');
  L.push('filters:');
  L.push('  sona_preamp:');
  L.push('    type: Gain');
  L.push('    parameters:');
  L.push(`      gain: ${fmtNum(preampDb, 1)}`);
  active.forEach((b, i) => {
    const pass = b.filterType === 'lowpass' || b.filterType === 'highpass';
    L.push(`  sona_eq_${i + 1}:`);
    L.push('    type: Biquad');
    L.push('    parameters:');
    L.push(`      type: ${camillaBiquadType(b.filterType)}`);
    L.push(`      freq: ${fmtNum(b.frequency, 1)}`);
    if (!pass) L.push(`      gain: ${fmtNum(b.gain, 1)}`);
    L.push(`      q: ${fmtNum(b.Q, 3)}`);
  });
  L.push('');
  L.push('pipeline:');
  L.push('  - type: Filter');
  L.push('    channels: [0, 1]');
  L.push('    names:');
  L.push('      - sona_preamp');
  active.forEach((_, i) => L.push(`      - sona_eq_${i + 1}`));
  L.push('');
  return L.join('\n');
}

// Structured, tool-agnostic JSON: parameters plus ready-to-use biquad coefficients.
// Sign convention: y[n] = b0*x[n] + b1*x[n-1] + b2*x[n-2] - a1*y[n-1] - a2*y[n-2]  (a0 = 1)
export function buildDspJson(bands, preampDb, sr, meta) {
  const co = new Float64Array(5);
  return {
    format: 'SonaDSP-parametric-eq',
    version: 1,
    model: meta.model,
    target: meta.target,
    sampleRate: sr,
    preampDb: Number(Number(preampDb).toFixed(1)),
    applyTo: 'all-channels',
    coefficientConvention: 'normalized (a0 = 1); y[n] = b0*x[n] + b1*x[n-1] + b2*x[n-2] - a1*y[n-1] - a2*y[n-2]',
    bands: bands.map((b, i) => {
      computeBiquadCoeffs(b.filterType, b.frequency, b.gain, b.Q, sr, false, co);
      const pass = b.filterType === 'lowpass' || b.filterType === 'highpass';
      return {
        index: i + 1,
        enabled: !!b.enabled,
        type: b.filterType,
        frequencyHz: Math.round(b.frequency * 10) / 10,
        gainDb: pass ? 0 : Number(Number(b.gain).toFixed(1)),
        q: Number(Number(b.Q).toFixed(3)),
        coefficients: { b0: co[0], b1: co[1], b2: co[2], a1: co[3], a2: co[4] }
      };
    })
  };
}
// Standard AutoEq ParametricEQ.txt, supported by Poweramp's preset importer.
// Do not invent a native Poweramp JSON schema or silently drop active filters.
// AutoEq's portable subset is PK/LSC/HSC; APO remains available for pass filters.
export function buildAutoEqParametricText(bands, preampDb) {
  const types = { peaking: 'PK', lowshelf: 'LSC', highshelf: 'HSC' };
  const active = bands.filter((b) => b.enabled);
  if (!Number.isFinite(preampDb)) throw new Error('Preamp must be a finite number.');
  const unsupported = active.filter((b) => !types[b.filterType]);
  if (unsupported.length) {
    throw new Error('AutoEq export supports peaking and shelf filters. Disable low/high-pass filters or use Equalizer APO / convolution WAV to preserve them.');
  }
  const lines = [`Preamp: ${preampDb.toFixed(1)} dB`];
  active.forEach((b, i) => {
    if (![b.frequency, b.gain, b.Q].every(Number.isFinite) || b.frequency <= 0 || b.Q <= 0) {
      throw new Error(`Invalid parameters in active band ${i + 1}.`);
    }
    lines.push(`Filter ${i + 1}: ON ${types[b.filterType]} Fc ${Math.round(b.frequency)} Hz Gain ${b.gain.toFixed(1)} dB Q ${b.Q.toFixed(2)}`);
  });
  // Some importers need a filter to recognize a preamp-only/flat preset.
  if (!active.length) lines.push('Filter 1: ON PK Fc 1000 Hz Gain 0.0 dB Q 1.00');
  return lines.join('\n') + '\n';
}

// ------------------------------------------------------------------
// Error score: RMS deviation from target.
// Every point on the 512-point grid is log-spaced, so a plain mean over the points in
// the band weights each octave equally. Both curves are already matched at the
// normalization frequency (500 Hz / 1 kHz), which is what makes the number comparable.
//   before = RMS(stock - target)
//   after  = RMS(stock + EQ - target)
// Returns null when no grid point falls inside the band.
// Function declaration + default params on purpose: it is called from the telemetry
// renderer, which can run before this section's consts are initialised.
// ------------------------------------------------------------------
export function rmsDeviationDb(freqs, stockDb, eqDb, targetDb, loHz = 100, hiHz = 10000) {
  let n = 0, sumBefore = 0, sumAfter = 0;
  for (let i = 0; i < freqs.length; i++) {
    const f = freqs[i];
    if (f < loHz || f > hiHz) continue;
    const eb = stockDb[i] - targetDb[i];
    const ea = eb + eqDb[i];
    sumBefore += eb * eb;
    sumAfter += ea * ea;
    n++;
  }
  if (n === 0) return null;
  return { before: Math.sqrt(sumBefore / n), after: Math.sqrt(sumAfter / n), points: n, loHz, hiHz };
}

// Net magnitude response (dB) of the enabled bands at arbitrary frequencies. Same RBJ
// coefficients and the same |H|^2 expansion as writeBandMagnitudeDb(), with shelf Q honoured
// (like every other exporter here).
export function bandsResponseDb(bands, freqsHz, sr) {
  const out = new Float64Array(freqsHz.length);
  const co = new Float64Array(5);
  bands.forEach((band) => {
    if (!band.enabled) return;
    computeBiquadCoeffs(band.filterType, band.frequency, band.gain, band.Q, sr, false, co);
    const b0 = co[0], b1 = co[1], b2 = co[2], a1 = co[3], a2 = co[4];
    const n0 = b0 * b0 + b1 * b1 + b2 * b2;
    const n1 = 2 * (b0 * b1 + b1 * b2);
    const n2 = 2 * b0 * b2;
    const d0 = 1 + a1 * a1 + a2 * a2;
    const d1 = 2 * (a1 + a1 * a2);
    const d2 = 2 * a2;
    for (let i = 0; i < freqsHz.length; i++) {
      const w = (2 * Math.PI * freqsHz[i]) / sr;
      const c1 = Math.cos(w), c2 = Math.cos(2 * w);
      const num = n0 + n1 * c1 + n2 * c2;
      const den = d0 + d1 * c1 + d2 * c2;
      out[i] += 10 * Math.log10(Math.max(1e-12, num / Math.max(1e-12, den)));
    }
  });
  return out;
}

// Wavelet (Android) only accepts its own fixed 127-frequency GraphicEQ grid, copied verbatim
// from https://pittvandewitt.github.io/Wavelet/Import/. Its docs warn that adding, changing or
// removing a frequency makes the file incompatible, so do not "tidy" this list.
export const WAVELET_GRAPHICEQ_FREQS = [
  20, 21, 22, 23, 24, 26, 27, 29, 30, 32, 34, 36, 38, 40, 43, 45, 48, 50, 53, 56, 59, 63, 66, 70, 74, 78,
  83, 87, 92, 97, 103, 109, 115, 121, 128, 136, 143, 151, 160, 169, 178, 188, 199, 210, 222, 235, 248, 262,
  277, 292, 309, 326, 345, 364, 385, 406, 429, 453, 479, 506, 534, 565, 596, 630, 665, 703, 743, 784, 829,
  875, 924, 977, 1032, 1090, 1151, 1216, 1284, 1357, 1433, 1514, 1599, 1689, 1784, 1885, 1991, 2103, 2221,
  2347, 2479, 2618, 2766, 2921, 3086, 3260, 3443, 3637, 3842, 4058, 4287, 4528, 4783, 5052, 5337, 5637, 5955,
  6290, 6644, 7018, 7414, 7831, 8272, 8738, 9230, 9749, 10298, 10878, 11490, 12137, 12821, 13543, 14305,
  15110, 15961, 16860, 17809, 18812, 19871
];

// One "GraphicEQ: f g; f g; ..." line: the parametric profile sampled on Wavelet's grid.
// The preamp is folded into the gains (the AutoEq convention for GraphicEQ files); Wavelet
// normalises imported files anyway. Wavelet shows the file name as the profile name.
export function buildWaveletGraphicEq(bands, preampDb, sr) {
  const rate = sr || 48000;
  const resp = bandsResponseDb(bands, WAVELET_GRAPHICEQ_FREQS, rate);
  const parts = WAVELET_GRAPHICEQ_FREQS.map((f, i) => `${f} ${fmtNum(resp[i] + preampDb, 1)}`);
  return `GraphicEQ: ${parts.join('; ')}`;
}

// Easy Effects (Linux / PipeWire) output preset: one equalizer#0 plugin in IIR mode.
// Every band uses the "APO (DR)" mode, which is Easy Effects' Equalizer APO-compatible biquad,
// so Fc / Gain / Q mean what they mean in the APO export and on the graph. The preamp goes to
// the equalizer's input-gain. Disabled bands are kept but muted so nothing is lost on a round trip.
export const EASY_EFFECTS_TYPES = { peaking: 'Bell', lowshelf: 'Lo-shelf', highshelf: 'Hi-shelf', lowpass: 'Lo-pass', highpass: 'Hi-pass' };

export function buildEasyEffectsPreset(bands, preampDb) {
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const makeChannel = () => {
    const ch = {};
    bands.forEach((b, i) => {
      const pass = b.filterType === 'lowpass' || b.filterType === 'highpass';
      ch[`band${i}`] = {
        frequency: Number(clamp(b.frequency, 20, 20000).toFixed(1)),
        gain: pass ? 0 : Number(Number(b.gain).toFixed(2)),
        mode: 'APO (DR)',
        mute: !b.enabled,
        q: Number(clamp(b.Q, 0.1, 18).toFixed(3)),
        slope: 'x1',
        solo: false,
        type: EASY_EFFECTS_TYPES[b.filterType] || 'Bell',
        width: 4.0
      };
    });
    return ch;
  };
  return {
    output: {
      blocklist: [],
      'equalizer#0': {
        balance: 0.0,
        bypass: false,
        'input-gain': Number(Number(preampDb).toFixed(1)),
        left: makeChannel(),
        mode: 'IIR',
        'num-bands': bands.length,
        'output-gain': 0.0,
        'pitch-left': 0.0,
        'pitch-right': 0.0,
        right: makeChannel(),
        'split-channels': false
      },
      plugins_order: ['equalizer#0']
    }
  };
}
