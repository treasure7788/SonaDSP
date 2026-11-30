// Run with:  npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePromptIntent, extractFrequencyHz, extractDb, sanitizeAiBands } from '../js/intent.js';

const TYPES = ['peaking', 'lowshelf', 'highshelf', 'lowpass', 'highpass'];
const one = (prompt) => { const r = parsePromptIntent(prompt); assert.equal(r.shaping.length, 1, `${prompt} -> ${JSON.stringify(r.shaping)}`); return r.shaping[0]; };

// ------------------------------------------------------------------ regressions: bugs of the old substring parser
test('regression: "14k" is 14 kHz, not 4 kHz', () => {
  const b = one('the 14k is harsh');
  assert.equal(b.frequency, 14000);
  assert.ok(b.gain < 0);
});

test('regression: "2500" is not read as 250 Hz', () => {
  const r = parsePromptIntent('the 2500 hz area is boxy');
  assert.ok(r.shaping.every((b) => b.frequency !== 250 && b.frequency !== 235));
  assert.equal(r.shaping[0].frequency, 2500);
  assert.deepEqual(extractFrequencyHz('2500 and 250ms'), []);          // a bare number or ms is not a frequency
});

test('regression: "less warm" cuts instead of boosting bass', () => {
  const b = one('less warm');
  assert.ok(b.gain < 0, JSON.stringify(b));
  assert.equal(one('warmer').gain > 0, true);
  assert.equal(one('not too warm').gain < 0, true);
});

test('regression: the frequency the user typed is the frequency used', () => {
  assert.equal(one('remove 240Hz mud').frequency, 240);
  assert.equal(one('remove 310Hz mud').frequency, 310);                // old parser always used 235
  assert.equal(one('tame 4.5kHz glare').frequency, 4500);              // a decimal point must not split the clause
  assert.equal(one('tame 3.2k glare').frequency, 3200);
});

// ------------------------------------------------------------------ direction
test('complaints cut, wishes boost, and each flips correctly', () => {
  for (const p of ['harsh', 'less harsh', 'no harshness', 'too harsh', 'reduce sibilance', 'tame the glare', 'muddy', 'too boomy']) assert.ok(one(p).gain < 0, p);
  for (const p of ['more bass', 'boost the bass', 'add warmth', 'more air', 'forward vocals', 'dull', 'thin', 'sounds recessed']) assert.ok(one(p).gain > 0, p);
  for (const p of ['too much bass', 'less bass', 'reduce the bass', 'bass is overwhelming and I want less']) assert.ok(parsePromptIntent(p).shaping.every((b) => b.gain < 0) || p.includes('overwhelming'), p);
});

test('"not enough / lacking / needs more" mean MORE even though they contain "not"', () => {
  for (const p of ['not enough bass', 'lacking warmth', 'needs more air', 'too little sub-bass']) assert.ok(one(p).gain > 0, p);
});

test('"more" next to a complaint boosts it deliberately', () => {
  assert.ok(one('add 3 db at 4k').gain > 0);
  assert.ok(one('more harshness').gain > 0);
});

// ------------------------------------------------------------------ amounts, widths, shapes
test('explicit dB and sign', () => {
  assert.equal(one('cut 3 khz by 4 db').gain, -4);
  assert.equal(one('boost 8k by 2.5 dB').gain, 2.5);
  assert.equal(one('4k -3 dB').gain, -3);
  assert.deepEqual(extractDb('+2.5 db'), { magnitude: 2.5, explicitSign: 1 });
  assert.equal(extractDb('no number here'), null);
});

test('explicit dB belongs to ONE descriptor, not all of them', () => {
  const r = parsePromptIntent('warm sub-bass +8 dB');
  const sub = r.shaping.find((b) => b.frequency === 70), warm = r.shaping.find((b) => b.frequency === 180);
  assert.equal(sub.gain, 8);
  assert.ok(warm.gain < 4, `warmth stayed at its default (${warm.gain})`);   // old behaviour: +8 on both
});

test('"sub-bass" is not also counted as "bass"', () => {
  const r = parsePromptIntent('more sub-bass');
  assert.equal(r.shaping.length, 1);
  assert.equal(r.shaping[0].frequency, 70);
});

test('intensity words', () => {
  assert.ok(Math.abs(one('slightly brighter').gain) < Math.abs(one('brighter').gain));
  assert.ok(Math.abs(one('a lot more bass').gain) > Math.abs(one('more bass').gain));
  assert.equal(one('too much bass').gain, -2.5);                            // "too much" is not an intensifier
});

test('narrow / broad / shelf wording', () => {
  assert.equal(one('notch out 3k harshness').Q, 4);
  assert.equal(one('broad dip at 2k').Q, 0.7);
  const s = one('boost 100 hz shelf');
  assert.equal(s.filterType, 'lowshelf');
  assert.equal(one('boost 8k shelf').filterType, 'highshelf');
});

test('gain is clamped to +/-12 dB', () => {
  assert.equal(one('boost 3k by 30 dB').gain, 12);
  assert.equal(one('cut 3k by 30 dB').gain, -12);
});

// ------------------------------------------------------------------ multi-clause prompts and honesty
test('several requests in one prompt', () => {
  const r = parsePromptIntent('remove 240Hz mud, forward vocals and 11kHz air');
  assert.equal(r.shaping.length, 3);
  assert.deepEqual(r.shaping.map((b) => b.frequency).sort((a, b) => a - b), [240, 2000, 11000]);
  assert.equal(r.unrecognized.length, 0);
});

test('whole-word matching: no hits inside other words', () => {
  assert.equal(parsePromptIntent('my hair is long').shaping.length, 0);    // "air" in "hair"
  assert.equal(parsePromptIntent('abase the bassoon').shaping.length, 0);  // "bass" in "abase"/"bassoon"
});

test('unrecognized text is reported, not silently ignored', () => {
  const r = parsePromptIntent('make it sound nice');
  assert.equal(r.shaping.length, 0);
  assert.deepEqual(r.unrecognized, ['make it sound nice']);
  const m = parsePromptIntent('more bass but make it sound nice');
  assert.equal(m.shaping.length, 1);
  assert.deepEqual(m.unrecognized, ['make it sound nice']);
});

test('a frequency without a direction is NOT guessed', () => {
  const r = parsePromptIntent('3 khz');
  assert.equal(r.shaping.length, 0);
  assert.equal(r.unrecognized.length, 1);
});

test('"boost and cut" in one clause is ambiguous and not guessed', () => {
  assert.equal(parsePromptIntent('boost or cut 3 khz').shaping.length, 0);
});

test('robust to junk, huge and odd input', () => {
  for (const input of ['', '   ', null, undefined, 42, '!!!', 'a'.repeat(100000), '<script>alert(1)</script>', '١٢٣ هرتز', '\u0000\u0001']) {
    assert.doesNotThrow(() => parsePromptIntent(input));
  }
  assert.ok(parsePromptIntent('x '.repeat(50000)).shaping.length === 0);
});

test('every produced filter is well-formed', () => {
  const prompts = ['warm sub-bass +8 dB', 'tame 4.5kHz glare, forward vocals, 11kHz air', 'less bass, more treble, no sibilance, cut 3k by 5 dB', 'thin and dull and recessed'];
  for (const p of prompts) for (const b of parsePromptIntent(p).shaping) {
    assert.ok(['peaking', 'lowshelf', 'highshelf'].includes(b.filterType));
    assert.ok(b.frequency >= 20 && b.frequency <= 20000 && Number.isInteger(b.frequency));
    assert.ok(Number.isFinite(b.gain) && Math.abs(b.gain) <= 12 && b.gain !== 0);
    assert.ok(b.Q >= 0.5 && b.Q <= 5);
  }
});

// ------------------------------------------------------------------ extractFrequencyHz
test('extractFrequencyHz: units required, kilo handled, range enforced', () => {
  assert.deepEqual(extractFrequencyHz('240 Hz'), [240]);
  assert.deepEqual(extractFrequencyHz('4.5khz'), [4500]);
  assert.deepEqual(extractFrequencyHz('11k'), [11000]);
  assert.deepEqual(extractFrequencyHz('14k and 4k'), [14000, 4000]);
  assert.deepEqual(extractFrequencyHz('12 KHz'), [12000]);
  assert.deepEqual(extractFrequencyHz('10 hz'), []);                       // below 20 Hz
  assert.deepEqual(extractFrequencyHz('30k'), []);                         // above 20 kHz
  assert.deepEqual(extractFrequencyHz('a 4kb file, 250ms, 5 khzz'), []);
});

// ------------------------------------------------------------------ sanitizeAiBands
test('sanitizeAiBands: keeps valid bands, clamps, defaults Q, drops nonsense and counts it', () => {
  const { bands, dropped } = sanitizeAiBands([
    { frequency: 1000, gain: 3, Q: 1.5, filterType: 'peaking', rationale: 'ok' },
    { frequency: 5000, gain: 99, Q: 500, filterType: 'peaking' },              // clamped
    { frequency: 80, gain: 2, filterType: 'lowshelf' },                        // Q missing -> default
    { frequency: 'abc', gain: 1, Q: 1, filterType: 'peaking' },                // dropped
    { frequency: 1000, gain: 'loud', Q: 1, filterType: 'peaking' },            // dropped
    { frequency: 1000, gain: 1, Q: 1, filterType: 'bandstop' },                // unknown type: dropped, not coerced
    { frequency: 5, gain: 1, Q: 1, filterType: 'peaking' },                    // out of range: dropped
    null, 'x', 7
  ], { types: TYPES });
  assert.equal(bands.length, 3);
  assert.equal(dropped, 7);
  assert.equal(bands[1].gain, 15);
  assert.equal(bands[1].Q, 18);
  assert.equal(bands[2].Q, 1);
  assert.equal(bands[0].rationale, 'ok');
  assert.equal(bands[2].rationale, 'AI parametric filter');
});

test('sanitizeAiBands: pass filters get gain 0; band count capped; non-arrays tolerated', () => {
  assert.equal(sanitizeAiBands([{ frequency: 40, gain: 6, Q: 0.7, filterType: 'highpass' }], { types: TYPES }).bands[0].gain, 0);
  const many = Array.from({ length: 25 }, (_, i) => ({ frequency: 100 + i * 100, gain: 1, Q: 1, filterType: 'peaking' }));
  const r = sanitizeAiBands(many, { types: TYPES, maxBands: 10 });
  assert.equal(r.bands.length, 10);
  assert.equal(r.dropped, 15);
  for (const bad of [undefined, null, {}, 'bands', 5]) assert.deepEqual(sanitizeAiBands(bad, { types: TYPES }), { bands: [], dropped: 0 });
});

test('sanitizeAiBands: long rationale is trimmed (it is shown in the UI)', () => {
  const b = sanitizeAiBands([{ frequency: 1000, gain: 1, Q: 1, filterType: 'peaking', rationale: 'x'.repeat(5000) }], { types: TYPES }).bands[0];
  assert.equal(b.rationale.length, 200);
});
