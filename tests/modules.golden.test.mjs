// Characterization tests for the modules split out of app.js (audio-info, biquad, export, import).
// tests/fixtures/golden.json holds inputs plus the outputs the ORIGINAL implementation produced for them,
// recorded before the code was moved. They pin the behaviour: a failure here means a behaviour change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { computeBiquadCoeffs } from '../js/biquad.js';
import { parseAudioContainerInfo, describeAudioMetadata, formatHz, formatChannels } from '../js/audio-info.js';
import * as X from '../js/export.js';
import * as I from '../js/import.js';

const G = JSON.parse(fs.readFileSync(new URL('./fixtures/golden.json', import.meta.url), 'utf8'));
const canon = (v) => v === undefined ? { $undef: 1 } : typeof v === 'number' && !Number.isFinite(v) ? { $num: String(v) } : Array.isArray(v) ? v.map(canon) : ArrayBuffer.isView(v) ? { $typed: v.constructor.name, v: Array.from(v, canon) } : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, canon(x)])) : v;
const attempt = (fn) => { try { return { ok: canon(fn()) }; } catch (e) { return { threw: String(e && e.message) }; } };
const quiet = (fn) => { const w = console.warn; console.warn = () => {}; try { return fn(); } finally { console.warn = w; } };
const bytes = (b64) => new Uint8Array(Buffer.from(b64, 'base64'));
const buf = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
const sha = (u8) => crypto.createHash('sha256').update(Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength)).digest('hex');
const GRID = Float32Array.from({ length: 512 }, (_, i) => Math.pow(10, Math.log10(20) + (i / 511) * (Math.log10(20000) - Math.log10(20))));

test('fixture is the expected size (guards against a truncated or regenerated file)', () => {
  assert.equal(G.biquad.length, 70); assert.equal(G.audio.length, 84); assert.equal(G.exp.length, 6); assert.equal(G.imports.length, 83);
});

test('biquad: coefficients are bit-identical to the original for 70 parameter sets', () => {
  for (const { args, out } of G.biquad) assert.deepEqual(Array.from(computeBiquadCoeffs(...args)), out, JSON.stringify(args));
});

test('audio-info: 84 files (valid and corrupted) parse and describe exactly as before', () => {
  let recognized = 0;
  for (const a of G.audio) {
    const got = quiet(() => attempt(() => parseAudioContainerInfo(buf(bytes(a.bytes)), a.fileName)));
    assert.deepEqual(got, a.info, a.name);
    if (got.ok) recognized++;
    for (const d of a.describe) assert.deepEqual(attempt(() => describeAudioMetadata(got.ok, d.args[1], d.args[2], d.args[3])), d.out, a.name);
  }
  assert.ok(recognized >= 60, `only ${recognized} recognized`);
});

test('audio-info: formatHz / formatChannels', () => {
  for (const { v, out } of G.fmt.hz) assert.deepEqual(attempt(() => formatHz(v)), out, String(v));
  for (const { v, out } of G.fmt.ch) assert.deepEqual(attempt(() => formatChannels(v)), out, String(v));
});

test('audio-info: real containers report their true format', () => {
  const find = (n) => G.audio.find((a) => a.name === n);
  const info = (n) => quiet(() => parseAudioContainerInfo(buf(bytes(find(n).bytes)), n + '.bin'));
  assert.equal(info('wav-pcm24-96k').sampleRate, 96000);
  assert.equal(info('wav-pcm24-96k').bitDepth, '24-bit');
  assert.equal(info('flac-44k-16').sampleRate, 44100);
  assert.equal(info('ogg-opus').opusAlways48k, true);
  assert.equal(info('aiff-96k-24').sampleRate, 96000);
  assert.equal(info('m4a-alac').lossless, true);
});

test('export: every exporter produces exactly what the original did', () => {
  for (const c of G.exp) {
    const { bands, pre, sr, meta } = c;
    assert.equal(X.exportIrLength(sr), c.irLength);
    const ir = attempt(() => X.renderImpulseResponse(bands, pre, sr, c.irLength));
    if (c.irSha) {
      const raw = X.renderImpulseResponse(bands, pre, sr, c.irLength);
      assert.equal(sha(new Uint8Array(raw.buffer)), c.irSha, 'impulse response');
      assert.equal(sha(new Uint8Array(X.encodeWavFloat32Mono(raw, sr))), c.wavSha, 'wav bytes');
    } else assert.ok(ir.threw !== undefined || c.irSha === null);
    assert.deepEqual(attempt(() => X.buildCamillaYaml(bands, pre, sr, meta)), c.camilla, 'camilla');
    assert.deepEqual(attempt(() => X.buildDspJson(bands, pre, sr, meta)), c.dspjson, 'dsp json');
    assert.deepEqual(attempt(() => X.buildWaveletGraphicEq(bands, pre, sr)), c.wavelet, 'wavelet');
    assert.deepEqual(attempt(() => X.buildAutoEqParametricText(bands, pre)), c.apo, 'apo');
    assert.deepEqual(attempt(() => X.buildEasyEffectsPreset(bands, pre)), c.easyeffects, 'easy effects');
    assert.deepEqual(attempt(() => X.bandsResponseDb(bands, GRID, sr)), c.response, 'response');
  }
});

test('export: low/high-pass bands are refused by formats that cannot hold them', () => {
  const withPass = G.exp.find((c) => c.bands.some((b) => b.filterType === 'lowpass' || b.filterType === 'highpass'));
  assert.ok(withPass);
  assert.throws(() => X.buildAutoEqParametricText(withPass.bands, withPass.pre), /peaking and shelf/);
});

test('export: rmsDeviationDb', () => {
  const stock = Float64Array.from(GRID, (_, i) => Math.sin(i / 30) * 5), eq = Float64Array.from(GRID, (_, i) => Math.cos(i / 40) * 3), tgt = Float64Array.from(GRID, (_, i) => Math.sin(i / 50) * 4);
  assert.deepEqual(attempt(() => X.rmsDeviationDb(GRID, stock, eq, tgt)), G.rms[0]);
  assert.deepEqual(attempt(() => X.rmsDeviationDb(GRID, stock, eq, tgt, 50, 5000)), G.rms[1]);
});

test('import: 83 inputs (every format, plus corrupted variants) parse or are rejected exactly as before', () => {
  let parsed = 0, rejected = 0;
  for (const c of G.imports) {
    const u8 = bytes(c.bytes);
    const got = quiet(() => attempt(() => I.parsePresetBuffer(buf(u8), GRID)));
    assert.deepEqual(got, c.buf, c.name);
    assert.deepEqual(attempt(() => I.parseEqualizerApo(new TextDecoder().decode(u8), 'r')), c.apo, c.name + ' (apo)');
    got.ok ? parsed++ : rejected++;
  }
  assert.ok(parsed >= 40 && rejected >= 15, `parsed ${parsed}, rejected ${rejected}: both paths must be exercised`);
});

test('import: round trip. Our own exports read back as the same filters', () => {
  const apoCase = G.exp.find((c) => c.apo.ok && c.bands.length >= 3 && c.bands.every((b) => b.enabled));
  const src = apoCase || G.exp.find((c) => c.apo.ok && c.bands.length > 0);
  const res = I.parsePresetBuffer(buf(new TextEncoder().encode(src.apo.ok)), GRID);
  const enabled = src.bands.filter((b) => b.enabled);
  assert.equal(res.bands.length, enabled.length);
  enabled.forEach((b, i) => { assert.equal(Math.round(res.bands[i].frequency), b.frequency); assert.ok(Math.abs(res.bands[i].gain - b.gain) < 0.11); });
});

test('import: helpers and limits', () => {
  for (const h of G.importHelpers) assert.deepEqual(attempt(() => I[h.fn](...h.args.map((a) => (a && a.$num ? Number(a.$num) : a)))), h.out, h.fn);
  assert.deepEqual([I.IMPORT_PREAMP_MAX_DB, I.IMPORT_PREAMP_MIN_DB, I.IMPORT_MAX_BYTES], G.importConsts);
  assert.throws(() => I.parsePresetBuffer(new ArrayBuffer(65 * 1024 * 1024), GRID), /too large/);
  assert.throws(() => I.parsePresetBuffer(buf(new TextEncoder().encode('fLaC....')), GRID), /audio file/);
});
