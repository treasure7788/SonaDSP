// Prints the CSP hash source for index.html's inline <script> (the theme flash-prevention snippet).
import fs from 'node:fs'; import crypto from 'node:crypto';
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const m = /<script>([\s\S]*?)<\/script>/.exec(html);
if (!m) { console.error('No inline <script> found.'); process.exit(1); }
console.log(`'sha256-${crypto.createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
