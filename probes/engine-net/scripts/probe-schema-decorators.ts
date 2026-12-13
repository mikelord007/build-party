// Runs schema-decorators-check.ts under three tsconfigs to show which flags @type() needs.
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { OUT, ROOT } from './lib';

const variants = [
  { label: 'experimentalDecorators:true, useDefineForClassFields:false', tsconfig: 'tsconfig.decorators.json' },
  { label: 'experimentalDecorators:true, useDefineForClassFields:true', tsconfig: 'tsconfig.decorators-define.json' },
  { label: 'no experimentalDecorators (TC39 decorators)', tsconfig: 'tsconfig.json' },
];
const results = variants.map((v) => {
  const r = spawnSync(process.execPath, [resolve(ROOT, 'node_modules/tsx/dist/cli.mjs'), '--tsconfig', v.tsconfig, 'scripts/schema-decorators-check.ts'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, TSX_TSCONFIG_PATH: v.tsconfig } });
  const line = r.stdout.split('\n').find((l) => l.startsWith('{'));
  const err = (r.stderr.match(/(TypeError|Error)[^\n]*/) ?? [''])[0];
  return { ...v, result: line ? JSON.parse(line) : { ok: false, error: err.slice(0, 200) } };
});
for (const r of results) console.log(`${r.result.ok ? 'WORKS ' : 'BROKEN'}  ${r.label}  ${r.result.ok ? '' : r.result.error}`);
writeFileSync(resolve(OUT, 'schema-decorators.results.json'), JSON.stringify(results, null, 2));
