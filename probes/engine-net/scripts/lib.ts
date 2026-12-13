import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const OUT = resolve(ROOT, 'out');
mkdirSync(OUT, { recursive: true });

export async function startVite(port: number, extra: Parameters<typeof createServer>[0] = {}): Promise<ViteDevServer> {
  const server = await createServer({
    configFile: resolve(ROOT, 'vite.config.ts'),
    logLevel: 'warn',
    server: { port, strictPort: true, host: '127.0.0.1' },
    ...extra,
  });
  await server.listen();
  return server;
}

export interface BrowserResult {
  exitCode: number;
  result: any;
  console: string[];
  pageErrors: string[];
  browser: string;
  launchArgs: string[];
  wallSeconds: number;
}

/** Runs scripts/browser_check.py (Python Playwright) against a URL. */
export function runBrowser(url: string, name: string, opts: { screenshot?: boolean; timeout?: number; args?: string[] } = {}): Promise<BrowserResult> {
  const out = resolve(OUT, `${name}.browser.json`);
  const argv = [resolve(ROOT, 'scripts/browser_check.py'), url, out, '--timeout', String(opts.timeout ?? 120)];
  if (opts.screenshot) argv.push('--screenshot', resolve(OUT, `${name}.png`));
  for (const a of opts.args ?? []) argv.push(`--arg=${a}`);
  return new Promise((resolveP, reject) => {
    const py = process.env.PYTHON ?? 'python';
    const child = spawn(py, argv, { stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', reject);
    child.on('exit', (code) => {
      try {
        const data = JSON.parse(readFileSync(out, 'utf8'));
        resolveP({ exitCode: code ?? -1, ...data });
      } catch (e) {
        reject(new Error(`browser_check produced no output (exit ${code}): ${e}`));
      }
    });
  });
}

export function summarize(checks: { name: string; pass: boolean; detail?: unknown }[]): { passed: number; failed: number } {
  let passed = 0, failed = 0;
  for (const c of checks) {
    console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}${c.detail === undefined ? '' : '  ' + JSON.stringify(c.detail)}`);
    c.pass ? passed++ : failed++;
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  return { passed, failed };
}
