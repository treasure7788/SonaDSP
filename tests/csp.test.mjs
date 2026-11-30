// Static checks of index.html's Content-Security-Policy against what the page and the code actually do.
// jsdom does not enforce CSP, so this is what stands between a policy edit and a broken page in a real browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const html = read('../index.html');
const jsFiles = fs.readdirSync(new URL('../js/', import.meta.url)).filter((f) => f.endsWith('.js'));
const js = Object.fromEntries(jsFiles.map((f) => [f, read('../js/' + f)]));
const allJs = Object.values(js).join('\n');
const head = html.slice(0, html.indexOf('</head>'));

const cspText = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1];
const csp = Object.fromEntries((cspText || '').split(';').map((d) => d.trim()).filter(Boolean).map((d) => { const [k, ...v] = d.split(/\s+/); return [k, v]; }));
const src = (dir) => csp[dir] || csp['default-src'] || [];

test('a CSP meta tag exists, comes before any script, style or stylesheet, and sets the essentials', () => {
  assert.ok(cspText, 'no Content-Security-Policy meta tag');
  const at = head.indexOf('http-equiv="Content-Security-Policy"');
  for (const tag of ['<script', '<style', '<link']) assert.ok(head.indexOf(tag) > at, `${tag} appears before the CSP`);
  assert.deepEqual(csp['object-src'], ["'none'"]);
  assert.deepEqual(csp['base-uri'], ["'none'"]);
  assert.deepEqual(csp['form-action'], ["'none'"]);
  assert.deepEqual(csp['default-src'], ["'self'"]);
});

test('script-src allows no inline or eval code except the hashed theme snippet', () => {
  const s = src('script-src');
  assert.ok(!s.includes("'unsafe-inline'") && !s.includes("'unsafe-eval'") && !s.includes('*') && !s.includes('https:'));
  assert.ok(s.includes("'self'"));
});

test('the inline theme script matches its CSP hash (edit the script => run `npm run csp:hash`)', () => {
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(inline.length, 1, 'exactly one inline script is expected');
  const want = `'sha256-${crypto.createHash('sha256').update(inline[0], 'utf8').digest('base64')}'`;
  assert.ok(src('script-src').includes(want), `CSP hash is stale; it should contain ${want}`);
});

test('every external script, stylesheet and font the page loads is allowed', () => {
  for (const m of html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)) assert.ok(!/^https?:/.test(m[1]), `external script ${m[1]} is not allowed by script-src`);
  for (const m of html.matchAll(/<link[^>]*\shref="([^"]+)"[^>]*>/g)) {
    if (/rel="preconnect"/.test(m[0])) continue;
    if (/^https?:/.test(m[1])) { const origin = new URL(m[1]).origin; assert.ok(src('style-src').includes(origin), `${origin} not in style-src`); }
  }
  assert.ok(src('font-src').includes('https://fonts.gstatic.com'));
});

test('the page has no inline event handlers, javascript: URLs, frames or plugins', () => {
  const body = html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<script[\s\S]*?<\/script>/g, '');
  assert.equal([...body.matchAll(/\son[a-z]+\s*=\s*["']/g)].length, 0, 'inline handler found');
  assert.ok(!/javascript:/i.test(body));
  assert.ok(!/<(iframe|object|embed|applet)\b/i.test(body));
});

test('no code path needs eval, new Function, string timers, injected scripts or workers', () => {
  const strip = allJs.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const [re, what] of [[/\beval\s*\(/, 'eval()'], [/new\s+Function\s*\(/, 'new Function()'], [/setTimeout\s*\(\s*['"`]/, 'setTimeout(string)'], [/setInterval\s*\(\s*['"`]/, 'setInterval(string)'],
    [/document\.write\s*\(/, 'document.write'], [/createElement\(\s*['"]script['"]/, 'createElement("script")'], [/new\s+(Shared)?Worker\s*\(/, 'new Worker']])
    assert.ok(!re.test(strip), `${what} would be blocked by the CSP`);
});

test('what the code does with blob: URLs is covered by the policy', () => {
  if (/audioWorklet\.addModule\s*\(/.test(allJs)) assert.ok(src('script-src').includes('blob:'), 'AudioWorklet modules are loaded from a Blob URL: script-src needs blob:');
  if (/new\s+Audio\s*\(|\.src\s*=\s*URL\.createObjectURL/.test(allJs)) assert.ok(src('media-src').includes('blob:'));
});

test('network access: only https (and localhost for local model servers); no WebSocket or XHR', () => {
  const c = src('connect-src');
  assert.ok(c.includes('https:'));
  assert.ok(c.some((x) => x.startsWith('http://localhost')) && c.some((x) => x.startsWith('http://127.0.0.1')));
  assert.ok(!c.includes('*') && !c.includes('http:') && !c.includes('ws:') && !c.includes('wss:'));
  assert.ok(!/new\s+WebSocket\s*\(|new\s+XMLHttpRequest\s*\(|navigator\.sendBeacon/.test(allJs));
  for (const m of allJs.matchAll(/fetch\(\s*['"`](http:\/\/[^'"`]+)/g)) assert.match(m[1], /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])/, `fetch to plain http: ${m[1]}`);
});

test('inline styles are allowed (the page and canvas code use style attributes), but only from this origin and Google Fonts', () => {
  const s = src('style-src');
  assert.ok(s.includes("'unsafe-inline'") && s.includes("'self'") && s.includes('https://fonts.googleapis.com'));
  assert.ok(!s.includes('*') && !s.includes('https:'));
});
