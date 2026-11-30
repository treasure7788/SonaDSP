// squig.js — client for squig.link / CrinGraph-style measurement databases.
//
// Format (documented by CrinGraph and Squiglink):
//   <site>/data/phone_book.json      list of brands: { name, suffix?, phones: [ "Model" | { name, file, suffix?, collab? } ] }
//   <site>/data/<file> L.txt / R.txt  REW-style text, one "frequency  SPL" pair per line
//
// The format is a convention, not a contract, so every parser here is defensive: a site or entry
// that does not match is skipped and counted, never guessed at. No DOM access, so it is unit-testable.

/** Sites that publish in this layout. `rig` is only filled in where the URL itself says so;
 *  everything else is 'unknown' on purpose (a wrong rig label would defeat rig-mismatch warnings).
 *  `dirs` lists measurement folders to try, in order. Review this list periodically. */
export const SQUIG_SITES = [
  { id: 'squig',        label: 'squig.link',                  base: 'https://squig.link',                       rig: 'unknown', ear: 'in-ear' },
  { id: 'squig-hp',     label: 'squig.link / headphones',     base: 'https://squig.link/headphones',            rig: 'unknown', ear: 'over-ear' },
  { id: 'hangout-711',  label: 'Hangout.Audio IEM (711)',     base: 'https://graph.hangout.audio/iem/711',      rig: '711',     ear: 'in-ear' },
  { id: 'hangout-5128', label: 'Hangout.Audio IEM (5128)',    base: 'https://graph.hangout.audio/iem/5128',     rig: '5128',    ear: 'in-ear' },
  { id: 'hangout-hp',   label: 'Hangout.Audio headphones',    base: 'https://graph.hangout.audio/headphones',   rig: 'unknown', ear: 'over-ear' },
  { id: 'precog',       label: 'precog.squig.link',           base: 'https://precog.squig.link',                rig: 'unknown', ear: 'in-ear' },
  { id: 'timmyv',       label: 'timmyv.squig.link',           base: 'https://timmyv.squig.link',                rig: 'unknown', ear: 'in-ear' },
  { id: 'hbb',          label: 'hbb.squig.link',              base: 'https://hbb.squig.link',                   rig: 'unknown', ear: 'in-ear' },
  { id: 'kr0mka',       label: 'kr0mka.squig.link',           base: 'https://kr0mka.squig.link',                rig: 'unknown', ear: 'in-ear' },
  { id: 'tgx78',        label: 'tgx78.squig.link',            base: 'https://tgx78.squig.link',                 rig: 'unknown', ear: 'in-ear' },
  { id: 'bakkwatan',    label: 'bakkwatan.squig.link',        base: 'https://bakkwatan.squig.link',             rig: 'unknown', ear: 'in-ear' },
  { id: 'jaytiss',      label: 'jaytiss.squig.link',          base: 'https://jaytiss.squig.link',               rig: 'unknown', ear: 'in-ear' },
  { id: 'doltonius',    label: 'doltonius.squig.link',        base: 'https://doltonius.squig.link',             rig: 'unknown', ear: 'in-ear', dirs: ['data/phones', 'data'] },
  { id: 'listener',     label: 'listener.squig.link',         base: 'https://listener.squig.link',              rig: 'unknown', ear: 'in-ear' },
  { id: 'pw',           label: 'pw.squig.link',               base: 'https://pw.squig.link',                    rig: 'unknown', ear: 'in-ear' },
  { id: 'kazi',         label: 'kazi.squig.link',             base: 'https://kazi.squig.link',                  rig: 'unknown', ear: 'in-ear' },
  { id: 'achoreviews',  label: 'achoreviews.squig.link',      base: 'https://achoreviews.squig.link',           rig: 'unknown', ear: 'in-ear' },
  { id: 'harpo',        label: 'harpo.squig.link',            base: 'https://harpo.squig.link',                 rig: 'unknown', ear: 'in-ear' }
];

export function siteDirs(site) { return site.dirs && site.dirs.length ? site.dirs : ['data']; }
export function siteBookUrl(site) { return `${site.base}/data/phone_book.json`; }
export function findSite(id, sites = SQUIG_SITES) { return sites.find((s) => s.id === id) || null; }

/** Turns user input ("https://x.squig.link", ".../data/phone_book.json") into a site object, or null. */
export function makeCustomSite(input) {
  let u;
  try { u = new URL(String(input || '').trim()); } catch (_) { return null; }
  if (u.protocol !== 'https:') return null;
  let path = u.pathname.replace(/\/+$/, '').replace(/\/data(\/phone_book\.json)?$/i, '');
  const base = u.origin + path;
  return { id: `custom:${u.host}${path}`, label: `${u.host}${path}`, base, rig: 'unknown', ear: 'in-ear', custom: true };
}

// ---------------------------------------------------------------- phone book

const str = (v) => (typeof v === 'string' ? v.trim() : '');

/** Parses phone_book.json into flat catalog entries. Returns { entries, skipped }. */
export function parsePhoneBook(json, site) {
  const entries = [];
  let skipped = 0;
  if (!Array.isArray(json)) return { entries, skipped: 1 };
  for (const brandObj of json) {
    const brand = str(brandObj && brandObj.name);
    if (!brand || !Array.isArray(brandObj.phones)) { skipped++; continue; }
    for (const p of brandObj.phones) {
      let model, files, suffixes;
      if (typeof p === 'string') {
        model = str(p);
        files = [`${brand} ${model}`];
        suffixes = [''];
      } else if (p && typeof p === 'object') {
        model = str(p.name);
        files = (Array.isArray(p.file) ? p.file : p.file != null ? [p.file] : [`${brand} ${model}`]).map(str);
        suffixes = Array.isArray(p.suffix) ? p.suffix.map(str) : (typeof p.suffix === 'string' ? [str(p.suffix)] : []);
      } else { skipped++; continue; }
      if (!model || files.some((f) => !f)) { skipped++; continue; }
      files.forEach((file, i) => {
        let variant = suffixes[i] || '';
        if (!variant && files.length > 1 && i > 0) variant = file;   // no suffix given: fall back to the file name
        variant = variant.replace(/^\(\s*(.*?)\s*\)$/, '$1');           // sites often write "(mode: x)" themselves; we add the brackets
        entries.push({
          provider: 'squig', siteId: site.id, source: site.label, rig: site.rig, ear: site.ear,
          brand, model, variant, file,
          name: variant ? `${brand} ${model} (${variant})` : `${brand} ${model}`
        });
      });
    }
  }
  return { entries, skipped };
}

/** Token search over name + site. Returns at most `limit` entries. */
export function searchEntries(entries, query, limit = 50, siteFilter = 'all') {
  const tokens = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  const out = [];
  for (const e of entries) {
    if (siteFilter !== 'all' && e.siteId !== siteFilter) continue;
    if (tokens.length) {
      const hay = `${e.name} ${e.source}`.toLowerCase();
      if (!tokens.every((t) => hay.includes(t))) continue;
    }
    out.push(e);
    if (out.length >= limit) break;
  }
  return out;
}

// ---------------------------------------------------------------- fetching

export class SquigFetchError extends Error {
  /** kind: 'http' | 'network' | 'timeout' | 'parse' */
  constructor(kind, message, status) { super(message); this.name = 'SquigFetchError'; this.kind = kind; this.status = status; }
}

export function buildDataUrl(site, dir, nameNoExt) {
  return `${site.base}/${dir}/${encodeURIComponent(nameNoExt)}.txt`;
}

/** Applies an optional user-supplied CORS proxy. Only https proxies are accepted. */
export function applyProxy(url, proxy) {
  const p = String(proxy || '').trim();
  if (!p || !/^https:\/\//i.test(p)) return url;
  return p.includes('{url}') ? p.replace('{url}', encodeURIComponent(url)) : p + url;
}

export async function fetchText(url, { timeoutMs = 15000, proxy = '', fetchFn = globalThis.fetch, signal } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  if (signal) signal.addEventListener('abort', () => ctl.abort(), { once: true });
  try {
    const resp = await fetchFn(applyProxy(url, proxy), { signal: ctl.signal });
    if (!resp.ok) throw new SquigFetchError('http', `HTTP ${resp.status}`, resp.status);
    return await resp.text();
  } catch (err) {
    if (err instanceof SquigFetchError) throw err;
    if (err && err.name === 'AbortError') throw new SquigFetchError('timeout', 'timed out');
    // fetch() reports CORS blocks, DNS failures and offline all as a bare TypeError.
    throw new SquigFetchError('network', 'network error or blocked by the site (CORS)');
  } finally {
    clearTimeout(timer);
  }
}

export async function loadPhoneBook(site, opts = {}) {
  const text = await fetchText(siteBookUrl(site), opts);
  let json;
  try { json = JSON.parse(text); } catch (_) { throw new SquigFetchError('parse', 'phone_book.json is not valid JSON'); }
  return parsePhoneBook(json, site);
}

// ---------------------------------------------------------------- measurement text

/** Parses REW / CrinGraph FR text into sorted [{f, db}]. Accepts comma, tab, semicolon or space
 *  separators, '*' / '#' comment lines, text headers, extra columns (phase) and decimal commas
 *  when the columns are tab- or semicolon-separated. */
export function parseFrPoints(rawText) {
  const pts = [];
  for (const line0 of String(rawText).split(/\r?\n/)) {
    const line = line0.trim();
    if (!line || line[0] === '*' || line[0] === '#') continue;
    const tokens = /[\t;]/.test(line)
      ? line.split(/[\t;]+/).map((t) => t.trim().replace(',', '.'))
      : line.split(/[,\s]+/);
    if (tokens.length < 2) continue;
    const f = Number(tokens[0]);
    const db = Number(tokens[1]);
    if (Number.isFinite(f) && Number.isFinite(db) && f >= 15 && f <= 24000) pts.push({ f, db });
  }
  pts.sort((a, b) => a.f - b.f);
  const out = [];
  for (const p of pts) if (!out.length || p.f > out[out.length - 1].f) out.push(p);
  return out;
}

/** Resamples measurement points onto a log grid. Where the data is denser than the grid, the
 *  points in each grid cell are averaged (so noise is not aliased into the grid); where it is
 *  sparser, points are interpolated linearly in log-frequency. Outside the data range the
 *  nearest value is held. Returns Float32Array(grid.length). */
export function resampleToGrid(pts, grid) {
  const n = grid.length, out = new Float32Array(n);
  const m = pts.length;
  if (m === 0) return out;
  const lf = pts.map((p) => Math.log(p.f));
  let lo = 0, j = 0;
  for (let i = 0; i < n; i++) {
    const g = grid[i];
    const edgeLo = i === 0 ? g / Math.sqrt(grid[1] / g) : Math.sqrt(grid[i - 1] * g);
    const edgeHi = i === n - 1 ? g * Math.sqrt(g / grid[n - 2]) : Math.sqrt(g * grid[i + 1]);
    while (lo < m && pts[lo].f < edgeLo) lo++;
    let k = lo, sum = 0, cnt = 0;
    while (k < m && pts[k].f < edgeHi) { sum += pts[k].db; cnt++; k++; }
    if (cnt > 0) { out[i] = sum / cnt; continue; }
    if (g <= pts[0].f) { out[i] = pts[0].db; continue; }
    if (g >= pts[m - 1].f) { out[i] = pts[m - 1].db; continue; }
    while (j < m - 2 && pts[j + 1].f < g) j++;
    const t = (Math.log(g) - lf[j]) / (lf[j + 1] - lf[j]);
    out[i] = pts[j].db + t * (pts[j + 1].db - pts[j].db);
  }
  return out;
}

/** Mean of several curves in dB. */
export function averageCurvesDb(curves) {
  const n = curves[0].length, out = new Float32Array(n);
  for (const c of curves) for (let i = 0; i < n; i++) out[i] += c[i];
  for (let i = 0; i < n; i++) out[i] /= curves.length;
  return out;
}

// ---------------------------------------------------------------- measurement loading

/** File-name groups to try for one entry, most common first. Each group is fetched together. */
export function channelNameGroups(file) {
  return [
    [`${file} L`, `${file} R`],
    [`${file} L1`, `${file} R1`, `${file} L2`, `${file} R2`, `${file} L3`, `${file} R3`],
    [file]
  ];
}

/** Fetches every channel file for `entry`. Resolves { channels: [pts, ...], urls }.
 *  Throws SquigFetchError: 'network' as soon as a request is blocked (retrying other names would
 *  only repeat the failure), 'http' with status 404 when nothing matched. */
export async function loadMeasurement(entry, site, opts = {}) {
  let lastError = null;
  let sawNon404 = false;
  let sawUnparsable = false;
  for (const dir of siteDirs(site)) {
    for (const group of channelNameGroups(entry.file)) {
      const urls = group.map((n) => buildDataUrl(site, dir, n));
      const results = await Promise.allSettled(urls.map((u) => fetchText(u, opts)));
      const blocked = results.find((r) => r.status === 'rejected' && r.reason && (r.reason.kind === 'network' || r.reason.kind === 'timeout'));
      const channels = [], okUrls = [];
      results.forEach((r, i) => {
        if (r.status !== 'fulfilled') return;
        const pts = parseFrPoints(r.value);
        if (pts.length >= 8) { channels.push(pts); okUrls.push(urls[i]); }
      });
      if (channels.length) return { channels, urls: okUrls };
      for (const r of results) {
        if (r.status === 'rejected') {
          lastError = r.reason;
          if (!(r.reason && r.reason.status === 404)) sawNon404 = true;
        } else { sawNon404 = true; sawUnparsable = true; } // fetched, but not measurement data
      }
      if (blocked) throw blocked.reason;
    }
  }
  if (sawUnparsable) throw new SquigFetchError('parse', 'the site returned a page instead of measurement data (file probably does not exist)');
  if (!sawNon404) throw new SquigFetchError('http', 'measurement file not found on that site (HTTP 404)', 404);
  throw lastError || new SquigFetchError('parse', 'measurement file had no usable data');
}

// ---------------------------------------------------------------- share-link support

/** Compact descriptor for a share link. Only built-in sites are shareable (a link must never be
 *  able to point the app at an arbitrary host). */
export function entryToShareTuple(entry) {
  return entry && entry.provider === 'squig' && findSite(entry.siteId) ? [entry.siteId, entry.file, entry.name] : null;
}

/** Rebuilds an entry from an untrusted share tuple, or returns null. */
export function entryFromShareTuple(t) {
  if (!Array.isArray(t) || t.length < 2) return null;
  const site = findSite(String(t[0]));
  const file = str(t[1]);
  if (!site || !file || file.length > 200 || /[\\/]|\.\./.test(file)) return null;
  const name = str(t[2]) || file;
  return { provider: 'squig', siteId: site.id, source: site.label, rig: site.rig, ear: site.ear, brand: '', model: name, variant: '', file, name: name.slice(0, 120) };
}
