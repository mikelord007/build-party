/**
 * THE audited POSIX quoting function. Archil's `sandbox.run(command)` and `disk.exec(command)` take a
 * single command string that the guest runs through a POSIX shell. Build Party never builds shell
 * strings from user or prompt text: callers pass an argv array and this module turns it into a
 * string in which every argument is exactly one shell word with no expansion of any kind.
 *
 * Rule: every argument is wrapped in single quotes; an embedded single quote becomes `'\''`
 * (close quote, escaped quote, reopen). Inside single quotes POSIX sh performs NO expansion
 * (no `$`, backtick, `\`, glob, `~`, brace, history). NUL cannot be represented in a C argv
 * and is rejected. Newlines are preserved literally inside the quotes.
 *
 * Tests: test/shell.test.ts runs the output through a real `sh` where available and asserts the
 * argv round-trips byte-for-byte for hostile inputs.
 */
import { InvalidError } from "./errors.js";

export const MAX_ARG_BYTES = 128 * 1024;
export const MAX_ARGV_BYTES = 1024 * 1024;

export function quoteArg(arg: string): string {
  if (typeof arg !== "string") throw new InvalidError("argv items must be strings");
  if (arg.includes("\0")) throw new InvalidError("argv item contains NUL");
  if (Buffer.byteLength(arg) > MAX_ARG_BYTES) throw new InvalidError(`argv item longer than ${MAX_ARG_BYTES} bytes`);
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Quote an argv array into one POSIX command string. `argv[0]` must be a plain program name or
 * absolute path (no shell metacharacters even before quoting), so it can never be a shell builtin
 * trick like `eval`.
 */
export function quoteArgv(argv: readonly string[]): string {
  if (!Array.isArray(argv) || argv.length === 0) throw new InvalidError("argv must be a non-empty array");
  const prog = argv[0]!;
  if (!/^[A-Za-z0-9_./+-]+$/.test(prog)) throw new InvalidError(`argv[0] must be a program name or path: ${JSON.stringify(prog)}`);
  if (FORBIDDEN_PROGRAMS.has(prog)) throw new InvalidError(`argv[0] may not be the shell builtin ${prog}`);
  const out = argv.map(quoteArg).join(" ");
  if (Buffer.byteLength(out) > MAX_ARGV_BYTES) throw new InvalidError(`argv longer than ${MAX_ARGV_BYTES} bytes`);
  return out;
}

/** Builtins that re-parse their arguments as shell code. */
const FORBIDDEN_PROGRAMS = new Set(["eval", "source", ".", "exec", "trap", "alias", "command", "builtin"]);

export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** Validate an env map (names, NUL-free values, size). Returns a fresh copy. */
export function validateEnv(env: Record<string, string> | undefined, maxBytes = 64 * 1024): Record<string, string> {
  const out: Record<string, string> = {};
  if (!env) return out;
  let total = 0;
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_NAME_RE.test(k)) throw new InvalidError(`invalid env name ${JSON.stringify(k)}`);
    if (typeof v !== "string" || v.includes("\0")) throw new InvalidError(`invalid env value for ${k}`);
    total += k.length + Buffer.byteLength(v);
    out[k] = v;
  }
  if (total > maxBytes) throw new InvalidError(`env larger than ${maxBytes} bytes`);
  return out;
}

/** Env names that must never reach a sandbox or child process. */
export const SECRET_ENV_RE = /(^ARCHIL_API_KEY$|^ANTHROPIC_|^MESHY_|API_KEY|SECRET|PASSWORD|PRIVATE_KEY|^AWS_|DATABASE_URL|SESSION_KEY)/i;

/**
 * Refuse env maps that would leak server credentials into a sandbox: by name, and by value when
 * the caller passes the live secret values it holds.
 */
export function assertNoSecrets(env: Record<string, string>, secretValues: readonly string[] = [], allow: readonly string[] = []): void {
  for (const [k, v] of Object.entries(env)) {
    if (SECRET_ENV_RE.test(k) && !allow.includes(k)) throw new InvalidError(`env ${k} looks like a server secret and may not be passed into a sandbox`);
    for (const s of secretValues) {
      if (s && s.length >= 8 && v.includes(s)) throw new InvalidError(`env ${k} contains a server secret value`);
    }
  }
}
