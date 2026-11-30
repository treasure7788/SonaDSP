// Runs every tests/e2e/*.e2e.mjs in turn and fails if any does. Set SONA_APP=<file> to test a different entry
// point, e.g. the single-file bundle:  SONA_APP=$PWD/dropin/app.js npm run test:e2e
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const dir = new URL('../tests/e2e/', import.meta.url);
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.e2e.mjs')).sort();
let failed = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, [new URL(f, dir).pathname], { encoding: 'utf8', timeout: 280000 });
  const line = (r.stdout.match(/\d+ passed, \d+ failed/g) || ['no result']).pop();
  const bad = r.status !== 0;
  if (bad) { failed++; console.log(r.stdout.split('\n').filter((l) => /FAIL/.test(l)).join('\n')); }
  console.log(`${bad ? 'FAIL' : 'ok  '} ${f.padEnd(34)} ${line}`);
}
process.exit(failed ? 1 : 0);
