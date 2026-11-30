// Guards the Tailwind build: index.html must contain an up-to-date compiled stylesheet, and every class the
// app uses must have a rule somewhere. Run `npm run build:css` after adding or changing classes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const esbuild = await import('esbuild').catch(() => null);   // dev dependency

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const html = read('../index.html');
const own = read('../css/style.css');
const compiled = /<style id="tailwind-compiled">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
const htmlBody = html.replace(/<style id="tailwind-compiled">[\s\S]*?<\/style>/, '');
const js = fs.readdirSync(new URL('../js/', import.meta.url)).filter((f) => f.endsWith('.js')).map((f) => read('../js/' + f)).join('\n');
const hasTailwind = (() => { try { return Boolean(import.meta.resolve('tailwindcss/package.json')); } catch { return false; } })();

test('index.html carries a compiled stylesheet and no Tailwind CDN script', () => {
  assert.ok(compiled.length > 5000, 'compiled CSS missing (run npm run build:css)');
  assert.ok(!/cdn\.tailwindcss\.com/.test(html));
  assert.match(compiled, /box-sizing:\s*border-box/, 'preflight present');
});

test('the compiled stylesheet is up to date with the classes in index.html and js/', { skip: !hasTailwind && 'tailwindcss not installed (npm install)' }, () => {
  const out = execFileSync(process.execPath, [new URL('../scripts/build-css.mjs', import.meta.url).pathname, '--check'], { encoding: 'utf8' });
  assert.match(out, /up to date/);
});

// Tokens used as hooks for querySelector, not for styling.
const HOOKS = /^(band-[a-z-]+|load-[a-z]+-btn|quick-prompt-btn)$/;
// Tailwind v4 names. The v3 build (and the v3 Play CDN this replaces) has no rule for them, so they render nothing.
const KNOWN_UNSTYLED = new Set(['shadow-2xs', 'shadow-xs', 'backdrop-blur-xs']);

test('every class the app uses has a CSS rule (or is a documented hook)', () => {
  const tokens = new Set();
  const add = (t) => { t = t.trim(); if (t && !/[${}()'"`]/.test(t.replace(/\[[^\]]*\]/g, ''))) tokens.add(t); };
  for (const src of [htmlBody, js]) for (const m of src.matchAll(/class(?:Name)?\s*=\s*["']([^"'<>]*)["']/g)) m[1].split(/\s+/).forEach(add);
  for (const m of js.matchAll(/classList\.(add|remove)\(([^)]*)\)/g)) for (const s of m[2].matchAll(/['"`]([^'"`$]+)['"`]/g)) s[1].split(/\s+/).forEach(add);
  for (const m of js.matchAll(/classList\.(?:toggle|contains|replace)\(\s*['"`]([^'"`$]+)['"`]/g)) m[1].split(/\s+/).forEach(add);   // first argument only
  for (const m of js.matchAll(/className\s*\+?=\s*(['"`])([^'"`$]*)\1/g)) m[2].split(/\s+/).forEach(add);
  const esc = (t) => t.replace(/[^A-Za-z0-9_-]/g, (c) => '\\' + c);
  const missing = [...tokens].filter((t) => !compiled.includes('.' + esc(t)) && !own.includes('.' + esc(t)) && !own.includes('.' + t) && !HOOKS.test(t) && !KNOWN_UNSTYLED.has(t));
  assert.deepEqual(missing, [], `classes with no CSS rule (typo, or run npm run build:css): ${missing.join(', ')}`);
  assert.ok(tokens.size > 150, `suspiciously few class tokens found (${tokens.size}); is the scan broken?`);
});

test('the Tailwind-v4-only classes are still the only ones unstyled (update the list if one gains a rule)', () => {
  const esc = (t) => t.replace(/[^A-Za-z0-9_-]/g, (c) => '\\' + c);
  for (const t of KNOWN_UNSTYLED) assert.ok(!compiled.includes('.' + esc(t)) && !own.includes('.' + t), `${t} now has a rule: remove it from KNOWN_UNSTYLED`);
});

test('dropin/app.js is a fresh bundle of js/ (run `npm run build:dropin` after changing js/)', { skip: !esbuild && 'esbuild not installed (npm install)' }, async () => {
  const fresh = (await esbuild.build({ entryPoints: [new URL('../js/app.js', import.meta.url).pathname], bundle: true, format: 'esm', write: false, logLevel: 'error' })).outputFiles[0].text;
  const shipped = fs.readFileSync(new URL('../dropin/app.js', import.meta.url), 'utf8');
  assert.equal(shipped, fresh, 'dropin/app.js is stale');
  assert.ok(!/^(import|export)\s/m.test(shipped), 'the drop-in must be self-contained');
});
