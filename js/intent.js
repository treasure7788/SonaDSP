// intent.js — turns a natural-language tuning request into target-shaping filters, and sanitises
// filter lists returned by an LLM. Pure functions, no DOM, unit-tested.
//
// The old offline parser used substring checks, which misfired: "4k" matched "14k", "250" matched
// "2500", "less warm" boosted the bass, and "remove 240 Hz mud" always cut 235 Hz whatever number
// the user typed. This parser instead
//   * matches whole words and phrases only;
//   * reads explicit frequencies only when they carry a unit ("240 Hz", "4.5k", "11 kHz");
//   * works out direction per clause, treating complaints ("harsh", "muddy") and wishes ("warm",
//     "air") differently, so "less harsh" and "no harshness" both cut, while "less warm" cuts and
//     "warmer" boosts;
//   * reports what it understood and what it did not, instead of silently ignoring text.

const MAX_SHAPING_DB = 12;

// kind 'complaint': the word names something unwanted, so the default direction is a cut.
// kind 'wish': the word names something wanted, so the default direction is a boost.
// `lack` words are complaints about missing content ("thin", "dull") and therefore mean a boost.
const DESCRIPTORS = [
  // ---- unwanted (cut) ----
  { words: ['mud', 'muddy', 'muddiness', 'bloat', 'bloated', 'bloom', 'congested'], kind: 'complaint', type: 'peaking', f: 240, g: 2.0, q: 1.3, label: 'mud' },
  { words: ['boomy', 'boom', 'boominess', 'bass bleed', 'bloated bass'], kind: 'complaint', type: 'peaking', f: 120, g: 2.5, q: 1.0, label: 'boominess' },
  { words: ['boxy', 'boxiness'], kind: 'complaint', type: 'peaking', f: 400, g: 2.0, q: 1.5, label: 'boxiness' },
  { words: ['honky', 'nasal', 'cupped'], kind: 'complaint', type: 'peaking', f: 1000, g: 2.0, q: 1.8, label: 'honk' },
  { words: ['shouty', 'shout', 'aggressive mids'], kind: 'complaint', type: 'peaking', f: 2800, g: 2.5, q: 2.0, label: 'shout' },
  { words: ['harsh', 'harshness', 'glare', 'glaring', 'abrasive', 'fatiguing', 'fatigue', 'edgy'], kind: 'complaint', type: 'peaking', f: 4500, g: 3.0, q: 2.5, label: 'harshness' },
  { words: ['sibilance', 'sibilant', 'sibilants', 'essy', 'sss'], kind: 'complaint', type: 'peaking', f: 6800, g: 3.0, q: 3.0, label: 'sibilance' },
  { words: ['shrill', 'piercing', 'tinny', 'bright', 'brightness', 'sharp', 'spiky'], kind: 'complaint', type: 'peaking', f: 6000, g: 2.5, q: 1.5, label: 'brightness' },
  // ---- missing (boost) ----
  { words: ['thin', 'lean', 'weak', 'anemic', 'hollow'], kind: 'wish', type: 'lowshelf', f: 200, g: 2.0, q: 0.71, label: 'body' },
  { words: ['dark', 'dull', 'veiled', 'muffled', 'muted', 'rolled off', 'lifeless'], kind: 'wish', type: 'highshelf', f: 7000, g: 3.0, q: 0.71, label: 'treble' },
  { words: ['recessed', 'distant', 'buried'], kind: 'wish', type: 'peaking', f: 2000, g: 2.0, q: 1.2, label: 'vocal presence' },
  // ---- wanted (boost) ----
  { words: ['sub bass', 'sub-bass', 'subbass', 'rumble', 'slam', 'impact', 'deep bass'], kind: 'wish', type: 'lowshelf', f: 70, g: 3.0, q: 0.71, label: 'sub-bass' },
  { words: ['bass', 'low end', 'lows', 'punch', 'punchy', 'bass boost'], kind: 'wish', type: 'lowshelf', f: 120, g: 2.5, q: 0.71, label: 'bass' },
  { words: ['warm', 'warmth', 'warmer', 'body', 'full', 'fuller', 'thick', 'thicker', 'lush'], kind: 'wish', type: 'lowshelf', f: 180, g: 2.0, q: 0.71, label: 'warmth' },
  { words: ['vocal', 'vocals', 'voice', 'voices', 'forward', 'presence', 'clarity', 'intimate', 'mids', 'midrange'], kind: 'wish', type: 'peaking', f: 2000, g: 2.0, q: 1.2, label: 'vocal presence' },
  { words: ['treble', 'highs', 'detail', 'detailed', 'brighter', 'sparkle', 'sparkly', 'crisp', 'crisper'], kind: 'wish', type: 'highshelf', f: 7000, g: 2.5, q: 0.71, label: 'treble' },
  { words: ['air', 'airy', 'airier', 'open', 'openness', 'extension', 'shimmer'], kind: 'wish', type: 'highshelf', f: 11000, g: 2.5, q: 0.71, label: 'air' }
];

const BOOST_WORDS = ['more', 'boost', 'boosted', 'increase', 'add', 'lift', 'raise', 'bump', 'extra', 'enhance', 'emphasize', 'emphasise', 'stronger', 'turn up', 'dial up', 'bring out', 'push', 'warmer', 'brighter', 'fuller', 'airier', 'thicker', 'crisper'];
const CUT_WORDS = ['less', 'reduce', 'reduced', 'lower', 'lowered', 'tame', 'tone down', 'decrease', 'cut', 'remove', 'minimize', 'minimise', 'avoid', 'no', 'not', 'without', 'too much', 'soften', 'pull back', 'back off', 'dial down', 'turn down', 'notch', 'dip', 'attenuate', 'smooth', 'smoother', 'less of'];

// "not enough bass", "needs more air", "lacking warmth" all mean MORE, even though they contain "not".
const WANT_MORE_PHRASES = /\b(not enough|too little|too few|lacking|lacks|lack of|needs? more|want more|could use more|a bit more|a little more|slightly more|missing)\b/g;

const SLIGHT = /\b(slightly|a bit|a little|little|subtle|subtly|gently|mild|mildly|touch of|hint of)\b/;
const STRONG = /\b(a lot|lots|strongly|significantly|heavily|heavy|massively|really|very|way)\b/;
const NARROW = /\b(narrow|narrowly|surgical|surgically|notch|precise)\b/;
const BROAD = /\b(broad|broadly|wide|wider|gentle slope|smooth)\b/;
const SHELF = /\b(shelf|shelving)\b/;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = (w) => new RegExp(`(?<![a-z0-9])${escapeRe(w).replace(/\\ /g, '[\\s-]+')}(?![a-z0-9])`);
const hasWord = (text, list) => list.some((w) => wordRe(w).test(text));

/** Frequencies written with a unit: "240 Hz", "4.5khz", "11k", "3 kHz". Returns Hz or null. */
export function extractFrequencyHz(text) {
  text = String(text).toLowerCase();
  const out = [];
  const re = /(?<![a-z0-9.])(\d+(?:\.\d+)?)\s*(k)?\s*hz(?![a-z])|(?<![a-z0-9.])(\d+(?:\.\d+)?)\s*k(?![a-z0-9])/g;
  let m;
  while ((m = re.exec(text))) {
    const num = parseFloat(m[1] !== undefined ? m[1] : m[3]);
    const hz = (m[2] || m[3] !== undefined) ? num * 1000 : num;
    if (Number.isFinite(hz) && hz >= 20 && hz <= 20000) out.push(hz);
  }
  return out;
}

/** "3 dB", "+2.5db", "-4 dB". Returns { magnitude, explicitSign } or null. */
export function extractDb(text) {
  text = String(text).toLowerCase().replace(/−/g, '-');
  const m = /([+\-−]?)\s*(\d+(?:\.\d+)?)\s*db(?![a-z])/.exec(text);
  if (!m) return null;
  const mag = parseFloat(m[2]);
  if (!Number.isFinite(mag)) return null;
  return { magnitude: mag, explicitSign: m[1] === '' ? 0 : (m[1] === '+' ? 1 : -1) };
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round1 = (v) => Math.round(v * 10) / 10;

function splitClauses(text) {
  return text
    .split(/(?<!\d)\.(?!\d)|[;\n!?]+|,|\band\b|\bbut\b|\bwhile\b|\bthen\b|\bplus\b|&/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Parses a prompt into shaping filters.
 *  Returns { shaping: [{filterType, frequency, gain, Q, label}], understood: [string], unrecognized: [string] } */
export function parsePromptIntent(promptText) {
  const raw = String(promptText || '').slice(0, 600).toLowerCase().replace(/−/g, '-');
  const text = raw.replace(WANT_MORE_PHRASES, ' more ');
  const shaping = [];
  const understood = [];
  const unrecognized = [];

  for (const clause of splitClauses(text)) {
    const freqs = extractFrequencyHz(clause);
    const db = extractDb(clause);
    const wantsBoost = hasWord(clause, BOOST_WORDS);
    const wantsCut = hasWord(clause, CUT_WORDS);
    // Find every descriptor word in the clause, with its position. A match that sits inside a longer
    // match of another descriptor ("bass" inside "sub-bass") is dropped, so "sub-bass" is not also "bass".
    const hits = [];
    for (const d of DESCRIPTORS) {
      for (const w of d.words) {
        const m = wordRe(w).exec(clause);
        if (m) hits.push({ d, start: m.index, end: m.index + m[0].length });
      }
    }
    const kept = hits.filter((h) => !hits.some((o) => o.d !== h.d && o.start <= h.start && o.end >= h.end && (o.end - o.start) > (h.end - h.start)));
    const matched = [];
    for (const h of kept.slice().sort((a, b) => a.start - b.start)) if (!matched.includes(h.d)) matched.push(h.d);
    const longest = kept.reduce((best, h) => (!best || (h.end - h.start) > (best.end - best.start) ? h : best), null);
    const primary = longest ? longest.d : null;   // the descriptor an explicit "240 Hz" / "+8 dB" refers to

    let scale = 1;
    if (SLIGHT.test(clause)) scale = 0.5;
    else if (STRONG.test(clause)) scale = 1.6;

    const make = (d, directionSign, freqOverride, useDb) => {
      const f = freqOverride || d.f;
      let gain;
      if (db && useDb) {
        const sign = db.explicitSign !== 0 ? db.explicitSign : directionSign;
        gain = sign * db.magnitude;
      } else {
        gain = directionSign * d.g * scale;
      }
      gain = clamp(round1(gain), -MAX_SHAPING_DB, MAX_SHAPING_DB);
      let type = d.type;
      let q = d.q;
      if (freqOverride && SHELF.test(clause)) type = f < 1000 ? 'lowshelf' : 'highshelf';
      if (type === 'peaking') q = NARROW.test(clause) ? 4 : BROAD.test(clause) ? 0.7 : d.q;
      if (type !== 'peaking') q = 0.71;
      if (gain === 0) return null;
      return { filterType: type, frequency: Math.round(f), gain, Q: q, label: d.label };
    };

    if (matched.length) {
      for (const d of matched) {
        const sign = d.kind === 'complaint'
          ? (wantsBoost && !wantsCut ? +1 : -1)
          : (wantsBoost ? +1 : wantsCut ? -1 : +1);
        const isPrimary = d === primary;
        const band = make(d, sign, isPrimary && freqs.length ? freqs[0] : 0, isPrimary);
        if (!band) continue;
        shaping.push(band);
        understood.push(`${band.gain > 0 ? '+' : ''}${band.gain} dB ${band.filterType === 'peaking' ? '' : band.filterType.replace('shelf', ' shelf') + ' '}at ${band.frequency} Hz (${d.label})`.replace('  ', ' '));
      }
      continue;
    }

    // No descriptor: an explicit frequency plus a clear direction is still actionable.
    // A written sign ("-3 dB") is a direction too. Boost and cut words together are ambiguous.
    const direction = db && db.explicitSign !== 0 ? db.explicitSign
      : wantsBoost && !wantsCut ? +1 : wantsCut && !wantsBoost ? -1 : 0;
    if (freqs.length && direction !== 0) {
      const type = SHELF.test(clause) ? (freqs[0] < 1000 ? 'lowshelf' : 'highshelf') : 'peaking';
      const mag = db ? db.magnitude : 3 * scale;
      const sign = direction;
      const gain = clamp(round1(sign * mag), -MAX_SHAPING_DB, MAX_SHAPING_DB);
      const q = type !== 'peaking' ? 0.71 : NARROW.test(clause) ? 4 : BROAD.test(clause) ? 0.7 : 1.4;
      shaping.push({ filterType: type, frequency: Math.round(freqs[0]), gain, Q: q, label: 'requested' });
      understood.push(`${gain > 0 ? '+' : ''}${gain} dB ${type === 'peaking' ? '' : type.replace('shelf', ' shelf') + ' '}at ${Math.round(freqs[0])} Hz`.replace('  ', ' '));
      continue;
    }
    unrecognized.push(clause);
  }
  return { shaping, understood, unrecognized };
}

// ---------------------------------------------------------------- LLM output validation

/** Cleans the `bands` array an LLM returned. Nothing is silently invented: a band with a missing or
 *  nonsensical frequency, gain or type is dropped and counted. Returns { bands, dropped }. */
export function sanitizeAiBands(rawBands, { types, maxBands = 10, gainLimit = 15 } = {}) {
  const bands = [];
  let dropped = 0;
  if (!Array.isArray(rawBands)) return { bands, dropped: 0 };
  for (const b of rawBands) {
    if (bands.length >= maxBands) { dropped++; continue; }
    const type = b && typeof b.filterType === 'string' ? b.filterType : '';
    const f = Number(b && b.frequency), g = Number(b && b.gain), q = Number(b && b.Q);
    const isPass = type === 'lowpass' || type === 'highpass';
    if (!types.includes(type) || !Number.isFinite(f) || f < 20 || f > 20000 || (!isPass && !Number.isFinite(g))) { dropped++; continue; }
    bands.push({
      filterType: type,
      frequency: Math.round(f),
      gain: isPass ? 0 : Number(clamp(g, -gainLimit, gainLimit).toFixed(1)),
      Q: Number(clamp(Number.isFinite(q) && q > 0 ? q : 1.0, 0.1, 18).toFixed(2)),
      rationale: typeof b.rationale === 'string' && b.rationale.trim() ? b.rationale.trim().slice(0, 200) : 'AI parametric filter'
    });
  }
  return { bands, dropped };
}
