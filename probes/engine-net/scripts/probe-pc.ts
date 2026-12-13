// Probe A driver: generate GLB -> start Vite (with gated asset route) -> headless Chromium ->
// collect checks + screenshot -> out/pc.results.json. Run: npm run probe:pc
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { makeGlb } from './make-glb';
import { OUT, runBrowser, startVite, summarize } from './lib';

const PORT = Number(process.env.PC_PORT ?? 5181);
const glb = await makeGlb();
console.log(`GLB ${glb.bytes} bytes, validator errors=${glb.validator.errors} warnings=${glb.validator.warnings}`);
const vite = await startVite(PORT);
const url = `http://127.0.0.1:${PORT}/pc.html${process.env.PC_QUERY ?? ''}`;
const extraArgs = process.env.PC_GL_FLAGS ? process.env.PC_GL_FLAGS.split(' ') : [];
let br;
try {
  br = await runBrowser(url, 'pc', { screenshot: true, timeout: 180, args: extraArgs });
} finally {
  await vite.close();
}
const checks = [
  { name: 'A2 generated GLB passes Khronos glTF-Validator', pass: glb.validator.errors === 0 && glb.validator.warnings === 0, detail: glb.validator },
  ...(br.result?.checks ?? []),
];
if (br.result?.error) checks.push({ name: 'page error', pass: false, detail: br.result.error });
for (const e of br.pageErrors) checks.push({ name: 'pageerror', pass: false, detail: e });
const s = summarize(checks);
writeFileSync(resolve(OUT, 'pc.results.json'), JSON.stringify({
  browser: br.browser, launchArgs: br.launchArgs, engine: br.result?.engine, glb, checks, metrics: br.result?.metrics,
  screenshot: 'out/pc.png', consoleTail: br.console.slice(-30), ...s,
}, null, 2));
console.log(`metrics: ${JSON.stringify(br.result?.metrics, null, 1)}`);
process.exit(s.failed ? 1 : 0);
