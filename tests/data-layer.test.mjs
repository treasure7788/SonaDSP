// Run with:  node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePhoneBook, parseFrPoints, resampleToGrid, averageCurvesDb, loadMeasurement, loadPhoneBook,
  channelNameGroups, buildDataUrl, applyProxy, makeCustomSite, searchEntries,
  entryToShareTuple, entryFromShareTuple, SQUIG_SITES, SquigFetchError
} from '../js/squig.js';
import { REAL_TARGETS, TARGET_GRID_FREQS, TARGET_GRID_POINTS } from '../js/targets-data.js';

const SITE = { id: 'test', label: 'test.squig.link', base: 'https://test.squig.link', rig: 'unknown', ear: 'in-ear' };
const GRID = Float64Array.from({ length: 512 }, (_, i) => 20 * Math.pow(1000, i / 511));

// Mock fetch: `files` maps URL -> body. Unknown URL -> 404. `mode` simulates a CORS block / hang.
function mockFetch(files, { block = false, hang = false } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push(url);
    if (block) throw new TypeError('Failed to fetch');
    if (hang) return new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    if (url in files) return { ok: true, status: 200, text: async () => files[url] };
    return { ok: false, status: 404, text: async () => '' };
  };
  fn.calls = calls;
  return fn;
}
const rewText = (fn) => '* Measurement data\n* Freq(Hz)\tSPL(dB)\tPhase(degrees)\n' +
  Array.from({ length: 200 }, (_, i) => { const f = 20 * Math.pow(1000, i / 199); return `${f.toFixed(3)}\t${fn(f).toFixed(3)}\t0.0`; }).join('\n');

// ------------------------------------------------------------------ phone book
test('parsePhoneBook: string phones, object phones, file+suffix variants', () => {
  const book = [
    { name: 'Elysian', suffix: 'Acoustic Labs', phones: ['Artemis', { name: 'Carbo Tenore ZH-DX200-CT', file: 'Tenore' }] },
    { name: 'Moondrop', phones: [{ name: 'R3', file: ['R3', 'R3 C'], suffix: ['', 'Custom'] }, { name: 'Gemini', file: ['Gemini', 'Gemini Bass'] }] }
  ];
  const { entries, skipped } = parsePhoneBook(book, SITE);
  assert.equal(skipped, 0);
  const byName = Object.fromEntries(entries.map((e) => [e.name, e.file]));
  assert.equal(byName['Elysian Artemis'], 'Elysian Artemis');          // string phone -> "Brand Model"
  assert.equal(byName['Elysian Carbo Tenore ZH-DX200-CT'], 'Tenore');   // explicit file wins
  assert.equal(byName['Moondrop R3'], 'R3');
  assert.equal(byName['Moondrop R3 (Custom)'], 'R3 C');                 // suffix list names the variant
  assert.equal(byName['Moondrop Gemini (Gemini Bass)'], 'Gemini Bass'); // no suffix -> file name
  assert.equal(entries.every((e) => e.provider === 'squig' && e.siteId === 'test'), true);
});

test('parsePhoneBook: variants already wrapped in brackets are not double-wrapped', () => {
  const { entries } = parsePhoneBook([{ name: 'ThieAudio', phones: [{ name: 'Monarch MkIV', file: ['Monarch', 'Monarch Rumble'], suffix: ['(mode: balanced)', '(mode: rumble)'] }] }], SITE);
  assert.deepEqual(entries.map((e) => e.name), ['ThieAudio Monarch MkIV (mode: balanced)', 'ThieAudio Monarch MkIV (mode: rumble)']);
  const plain = parsePhoneBook([{ name: 'A', phones: [{ name: 'B', file: ['B', 'B2'], suffix: ['', 'Custom'] }] }], SITE).entries;
  assert.equal(plain[1].name, 'A B (Custom)');                               // unbracketed suffixes still get brackets
});

test('parsePhoneBook: malformed input is skipped and counted, never throws', () => {
  assert.deepEqual(parsePhoneBook({ not: 'array' }, SITE).entries, []);
  const { entries, skipped } = parsePhoneBook([null, { name: '' }, { name: 'X', phones: 'nope' }, { name: 'Y', phones: [42, { name: '' }, 'Ok'] }], SITE);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'Y Ok');
  assert.ok(skipped >= 4);
});

test('searchEntries: all tokens must match, site filter, limit', () => {
  const { entries } = parsePhoneBook([{ name: 'Moondrop', phones: ['Blessing 3', 'Variations', 'Chu 2'] }], SITE);
  assert.equal(searchEntries(entries, 'moon bless').length, 1);
  assert.equal(searchEntries(entries, '').length, 3);
  assert.equal(searchEntries(entries, '', 2).length, 2);
  assert.equal(searchEntries(entries, 'chu', 50, 'other-site').length, 0);
});

// ------------------------------------------------------------------ FR text parsing
test('parseFrPoints: REW header, 3 columns, decimal commas, CSV header, duplicates', () => {
  assert.equal(parseFrPoints(rewText(() => 60)).length, 200);
  assert.deepEqual(parseFrPoints('frequency,raw\n20.00,-1.38\n20.20,-1.37\n'), [{ f: 20, db: -1.38 }, { f: 20.2, db: -1.37 }]);
  assert.deepEqual(parseFrPoints('1000,5\t60,25\n2000,0\t61,5'), [{ f: 1000.5, db: 60.25 }, { f: 2000, db: 61.5 }]); // decimal comma
  assert.equal(parseFrPoints('100 50\n100 51\n200 52').length, 2);                       // duplicate frequency dropped
  assert.equal(parseFrPoints('<html>404</html>').length, 0);
  assert.equal(parseFrPoints('5 10\n30000 10\n100 10').length, 1);                       // out-of-range frequencies dropped
});

// ------------------------------------------------------------------ resampling
test('resampleToGrid: matches a smooth curve closely', () => {
  const f = (x) => 6 * Math.exp(-Math.pow(Math.log10(x / 3000) / 0.2, 2)) + 3 / (1 + Math.pow(x / 90, 2));
  const pts = parseFrPoints(rewText(f));
  const out = resampleToGrid(pts, GRID);
  let worst = 0; for (let i = 0; i < 512; i++) worst = Math.max(worst, Math.abs(out[i] - f(GRID[i])));
  assert.ok(worst < 0.1, `worst error ${worst}`);
});

test('resampleToGrid: dense noisy data is averaged, not aliased', () => {
  // 8000 points with +-3 dB uniform noise around 0: grid values should be far less noisy than raw.
  let s = 7; const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  const pts = Array.from({ length: 8000 }, (_, i) => ({ f: 20 * Math.pow(1000, i / 7999), db: (rnd() - 0.5) * 6 }));
  const out = resampleToGrid(pts, GRID);
  const rms = Math.sqrt(out.reduce((a, v) => a + v * v, 0) / out.length);
  assert.ok(rms < 0.6, `rms ${rms} (raw rms would be ~1.73)`);
});

test('resampleToGrid: sparse data interpolates in log-frequency; ends are held', () => {
  const out = resampleToGrid([{ f: 100, db: 0 }, { f: 10000, db: 10 }], GRID);
  const at1k = out[GRID.findIndex((g) => g >= 1000)];
  assert.ok(Math.abs(at1k - 5) < 0.1, `at 1 kHz ${at1k}`);   // geometric midpoint -> halfway in dB
  assert.equal(out[0], 0);
  assert.equal(out[511], 10);
});

test('averageCurvesDb', () => {
  const o = averageCurvesDb([Float32Array.of(0, 10), Float32Array.of(2, 20)]);
  assert.deepEqual(Array.from(o), [1, 15]);
});

// ------------------------------------------------------------------ loading
test('loadMeasurement: fetches L and R from the right URLs', async () => {
  const body = rewText(() => 60);
  const f = mockFetch({
    [buildDataUrl(SITE, 'data', 'Moondrop Variations L')]: body,
    [buildDataUrl(SITE, 'data', 'Moondrop Variations R')]: body
  });
  const r = await loadMeasurement({ file: 'Moondrop Variations' }, SITE, { fetchFn: f });
  assert.equal(r.channels.length, 2);
  assert.equal(f.calls[0], 'https://test.squig.link/data/Moondrop%20Variations%20L.txt');
});

test('loadMeasurement: one channel only is accepted', async () => {
  const f = mockFetch({ [buildDataUrl(SITE, 'data', 'A L')]: rewText(() => 1) });
  assert.equal((await loadMeasurement({ file: 'A' }, SITE, { fetchFn: f })).channels.length, 1);
});

test('loadMeasurement: falls back to L1/R1 sample naming, then to a bare file name', async () => {
  const body = rewText(() => 1);
  let f = mockFetch({ [buildDataUrl(SITE, 'data', 'A L1')]: body, [buildDataUrl(SITE, 'data', 'A R2')]: body });
  assert.equal((await loadMeasurement({ file: 'A' }, SITE, { fetchFn: f })).channels.length, 2);
  f = mockFetch({ [buildDataUrl(SITE, 'data', 'B')]: body });
  assert.equal((await loadMeasurement({ file: 'B' }, SITE, { fetchFn: f })).channels.length, 1);
});

test('loadMeasurement: tries alternate data directories', async () => {
  const site = { ...SITE, dirs: ['data/phones', 'data'] };
  const f = mockFetch({ [buildDataUrl(site, 'data', 'A L')]: rewText(() => 1) });
  assert.equal((await loadMeasurement({ file: 'A' }, site, { fetchFn: f })).channels.length, 1);
});

test('loadMeasurement: everything 404 -> clear "not found" error', async () => {
  await assert.rejects(loadMeasurement({ file: 'Nope' }, SITE, { fetchFn: mockFetch({}) }),
    (e) => e instanceof SquigFetchError && e.kind === 'http' && e.status === 404);
});

test('loadMeasurement: CORS-style block aborts early instead of hammering the site', async () => {
  const f = mockFetch({}, { block: true });
  await assert.rejects(loadMeasurement({ file: 'A' }, SITE, { fetchFn: f }), (e) => e.kind === 'network');
  assert.equal(f.calls.length, 2, 'should stop after the first L/R pair');
});

test('loadMeasurement: a hanging server times out', async () => {
  await assert.rejects(loadMeasurement({ file: 'A' }, SITE, { fetchFn: mockFetch({}, { hang: true }), timeoutMs: 30 }), (e) => e.kind === 'timeout');
});

test('loadMeasurement: HTML error page served with 200 is not accepted as data', async () => {
  const f = mockFetch({ [buildDataUrl(SITE, 'data', 'A L')]: '<html>soft 404</html>', [buildDataUrl(SITE, 'data', 'A R')]: '<html>soft 404</html>' });
  await assert.rejects(loadMeasurement({ file: 'A' }, SITE, { fetchFn: f }), (e) => e.kind === 'parse');
});

test('loadPhoneBook: invalid JSON -> parse error; valid -> entries', async () => {
  const url = `${SITE.base}/data/phone_book.json`;
  await assert.rejects(loadPhoneBook(SITE, { fetchFn: mockFetch({ [url]: '<html>' }) }), (e) => e.kind === 'parse');
  const r = await loadPhoneBook(SITE, { fetchFn: mockFetch({ [url]: JSON.stringify([{ name: 'A', phones: ['B'] }]) }) });
  assert.equal(r.entries.length, 1);
});

test('proxy: only https proxies are honoured; {url} placeholder supported', () => {
  assert.equal(applyProxy('https://a/b c', ''), 'https://a/b c');
  assert.equal(applyProxy('https://a/b', 'http://evil/'), 'https://a/b');
  assert.equal(applyProxy('https://a/b', 'https://p/?u={url}'), 'https://p/?u=https%3A%2F%2Fa%2Fb');
  assert.equal(applyProxy('https://a/b', 'https://p/'), 'https://p/https://a/b');
});

test('makeCustomSite normalises input and rejects non-https', () => {
  assert.equal(makeCustomSite('https://x.squig.link/data/phone_book.json').base, 'https://x.squig.link');
  assert.equal(makeCustomSite('https://x.squig.link/sub/').base, 'https://x.squig.link/sub');
  assert.equal(makeCustomSite('http://x.squig.link'), null);
  assert.equal(makeCustomSite('javascript:alert(1)'), null);
  assert.equal(makeCustomSite('nonsense'), null);
});

// ------------------------------------------------------------------ share links (untrusted input)
test('share tuples: round trip for built-in sites; unknown sites and path tricks rejected', () => {
  const e = { provider: 'squig', siteId: SQUIG_SITES[0].id, file: 'Brand Model', name: 'Brand Model' };
  const back = entryFromShareTuple(entryToShareTuple(e));
  assert.equal(back.file, 'Brand Model');
  assert.equal(back.siteId, SQUIG_SITES[0].id);
  assert.equal(entryFromShareTuple(['https://evil.example', 'x']), null);   // not a built-in site id
  assert.equal(entryFromShareTuple(['squig', '../../etc/passwd']), null);
  assert.equal(entryFromShareTuple(['squig', 'a/b']), null);
  assert.equal(entryFromShareTuple('garbage'), null);
  assert.equal(entryToShareTuple({ provider: 'squig', siteId: 'custom:x', file: 'f' }), null); // custom sites are not shareable
});

test('every site id is unique and https', () => {
  assert.equal(new Set(SQUIG_SITES.map((s) => s.id)).size, SQUIG_SITES.length);
  assert.ok(SQUIG_SITES.every((s) => s.base.startsWith('https://')));
});

// ------------------------------------------------------------------ targets
test('REAL_TARGETS: integrity', () => {
  assert.equal(REAL_TARGETS.length, 8);
  assert.equal(new Set(REAL_TARGETS.map((t) => t.id)).size, 8);
  for (const t of REAL_TARGETS) {
    assert.equal(t.db.length, TARGET_GRID_POINTS, t.id);
    assert.ok(t.db.every(Number.isFinite), t.id);
    assert.ok(Math.max(...t.db) < 25 && Math.min(...t.db) > -40, `${t.id} range looks wrong`);
  }
  assert.ok(Math.abs(TARGET_GRID_FREQS[0] - 20) < 1e-9 && Math.abs(TARGET_GRID_FREQS[694] - 19955.5) < 1);
});

test('Harman IE 2019 has its known shape: bass shelf, ~3 kHz ear-gain peak, falling top end', () => {
  const t = REAL_TARGETS.find((x) => x.id === 'harman_ie_2019');
  const at = (f) => t.db[Math.round(Math.log(f / 20) / Math.log(1.01))];
  assert.ok(at(30) - at(500) > 6, 'bass shelf');
  assert.ok(at(3000) - at(500) > 8, 'ear gain');
  assert.ok(at(16000) < at(3000) - 15, 'top-end roll-off');
});
