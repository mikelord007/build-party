import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { assertNoSecrets, quoteArg, quoteArgv, validateEnv } from "../src/index.js";

const HOSTILE = [
  "plain",
  "",
  "with space",
  "it's",
  "'",
  "''",
  "'\\''",
  "$(touch /tmp/pwned)",
  "`id`",
  "${HOME}",
  "$HOME",
  "a;rm -rf /",
  "a && echo hi",
  "a | cat",
  "a > /tmp/x",
  "*",
  "~",
  "{a,b}",
  "!!",
  "line1\nline2",
  "tab\there",
  "back\\slash",
  '"double"',
  "-n",
  "--",
  "é中😀",
  "$'\\x41'",
];

/** `sh` is available on Linux/macOS and with Git for Windows; skip otherwise. */
const sh = spawnSync("sh", ["-c", "printf ok"], { encoding: "utf8", windowsHide: true });
const hasSh = sh.status === 0 && sh.stdout === "ok";

describe("POSIX quoting (the one audited function)", () => {
  it("wraps every argument in single quotes and escapes embedded quotes", () => {
    expect(quoteArg("it's")).toBe(`'it'\\''s'`);
    expect(quoteArg("")).toBe("''");
    expect(quoteArgv(["echo", "$(id)", "a b"])).toBe(`'echo' '$(id)' 'a b'`);
  });

  it("rejects NUL, empty argv, non-strings and suspicious argv[0]", () => {
    expect(() => quoteArg("a\0b")).toThrow(/NUL/);
    expect(() => quoteArgv([])).toThrow();
    expect(() => quoteArgv([1 as unknown as string])).toThrow();
    for (const prog of ["eval", "exec", ".", "source", "echo;id", "$(id)", "a b", ""]) expect(() => quoteArgv([prog, "x"]), prog).toThrow();
  });

  it.skipIf(!hasSh)("round-trips hostile arguments byte-for-byte through a real sh", () => {
    // printf '%s\0' prints each received argument followed by NUL: argv as the program saw it.
    const cmd = quoteArgv(["printf", "%s\\0", ...HOSTILE]);
    const r = spawnSync("sh", ["-c", cmd], { encoding: "utf8", windowsHide: true });
    expect(r.status).toBe(0);
    const got = r.stdout.split("\0").slice(0, -1);
    expect(got).toEqual(HOSTILE);
  });

  it.skipIf(!hasSh)("no injected command runs", () => {
    const marker = `bp_injected_${Date.now()}`;
    const cmd = quoteArgv(["echo", `$(echo ${marker})`, `;echo ${marker}`, `\`echo ${marker}\``]);
    const r = spawnSync("sh", ["-c", cmd], { encoding: "utf8", windowsHide: true });
    // The marker appears only inside the literal (unexpanded) arguments, never on its own.
    expect(r.stdout.trim()).toBe(`$(echo ${marker}) ;echo ${marker} \`echo ${marker}\``);
  });
});

describe("env guards", () => {
  it("validates names and values", () => {
    expect(validateEnv({ OK_NAME: "v" })).toEqual({ OK_NAME: "v" });
    expect(() => validateEnv({ "BAD-NAME": "v" })).toThrow();
    expect(() => validateEnv({ "A;B": "v" })).toThrow();
    expect(() => validateEnv({ A: "x\0y" })).toThrow();
  });

  it("refuses server secrets by name and by value", () => {
    expect(() => assertNoSecrets({ ARCHIL_API_KEY: "x" })).toThrow();
    expect(() => assertNoSecrets({ ANTHROPIC_API_KEY: "x" })).toThrow();
    expect(() => assertNoSecrets({ SOME_SECRET: "x" })).toThrow();
    expect(() => assertNoSecrets({ HARMLESS: "prefix-key-abcdefgh1234-suffix" }, ["key-abcdefgh1234"])).toThrow();
    expect(() => assertNoSecrets({ HARMLESS: "fine" }, ["key-abcdefgh1234"])).not.toThrow();
    expect(() => assertNoSecrets({ ARCHIL_MOUNT_TOKEN: "t" }, [], ["ARCHIL_MOUNT_TOKEN"])).not.toThrow();
  });
});
