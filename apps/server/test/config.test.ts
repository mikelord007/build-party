import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, formatFeatureTable, loadConfig } from "../src/config/config.js";
import { EnvSchema } from "../src/config/env.js";
import { createMemoryLogger } from "../src/log/logger.js";
import { createRedactor, REDACTED } from "../src/log/redact.js";

const SECRET = "s".repeat(40);
const HOSTED_OK = {
  HOSTED: "true",
  APP_ORIGIN: "https://play.example.com",
  DATABASE_URL: "postgres://u:dbpass@db.internal:5432/bp",
  SESSION_SECRET: SECRET,
  STORAGE_PROVIDER: "archil",
  ARCHIL_API_KEY: "archil-key-123456",
  ARCHIL_REGION: "aws-us-east-1",
  AI_PROVIDER: "anthropic",
  AI_MODEL: "claude-test",
  ANTHROPIC_API_KEY: "sk-ant-abcdefghijklmnop",
  ASSET_PROVIDER: "meshy",
  MESHY_API_KEY: "msy_abcdefghijklmnop",
};

function problemsOf(env: Record<string, string>): string[] {
  try {
    loadConfig(env, { persistDevSecret: false });
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
}

describe("config", () => {
  it("accepts a complete hosted configuration", () => {
    const { config } = loadConfig(HOSTED_OK);
    expect(config.hosted).toBe(true);
    expect(config.storage.provider).toBe("archil");
    expect(config.session.cookieSecure).toBe(true);
    expect(config.session.cookieName).toBe("__Host-bp_session");
    // Secrets are not enumerable: they can never be JSON-serialised by accident.
    const json = JSON.stringify(config);
    for (const v of [SECRET, "dbpass", "archil-key-123456", "sk-ant-abcdefghijklmnop", "msy_abcdefghijklmnop"]) expect(json).not.toContain(v);
  });

  it("HOST defaults to loopback in development/production; wider only when explicit or hosted", () => {
    const load = (env: Record<string, string>) => loadConfig(env, { persistDevSecret: false }).config.host;
    expect(load({})).toBe("127.0.0.1");
    expect(load({ NODE_ENV: "development" })).toBe("127.0.0.1");
    expect(load({ NODE_ENV: "test" })).toBe("127.0.0.1");
    expect(load({ NODE_ENV: "production", SESSION_SECRET: SECRET })).toBe("127.0.0.1");
    expect(load({ HOST: "   " })).toBe("127.0.0.1"); // blank = unset
    expect(load({ HOST: "0.0.0.0" })).toBe("0.0.0.0");
    expect(load({ HOST: "192.168.1.20" })).toBe("192.168.1.20");
    expect(load(HOSTED_OK)).toBe("0.0.0.0");
    expect(load({ ...HOSTED_OK, HOST: "127.0.0.1" })).toBe("127.0.0.1");
  });

  it.each([
    ["DATABASE_URL", "embedded local PostgreSQL"],
    ["SESSION_SECRET", "hosted mode"],
    ["ARCHIL_API_KEY", "STORAGE_PROVIDER=archil"],
    ["ARCHIL_REGION", "STORAGE_PROVIDER=archil"],
    ["ANTHROPIC_API_KEY", "AI_PROVIDER=anthropic"],
    ["MESHY_API_KEY", "ASSET_PROVIDER=meshy"],
    ["APP_ORIGIN", "hosted mode"],
  ])("hosted mode refuses a missing %s with a precise message", (name, why) => {
    const env: Record<string, string> = { ...HOSTED_OK };
    delete env[name];
    const problems = problemsOf(env);
    const p = problems.find((x) => x.includes(name));
    expect(p, problems.join("\n")).toBeDefined();
    expect(p).toContain(why);
  });

  it.each(["STORAGE_PROVIDER", "AI_PROVIDER", "ASSET_PROVIDER"])("hosted mode never silently falls back when %s is unset", (name) => {
    const env: Record<string, string> = { ...HOSTED_OK };
    delete env[name];
    const problems = problemsOf(env);
    expect(problems.some((p) => p.includes(`Missing ${name}`) && p.includes("never silently falls back"))).toBe(true);
  });

  it("names the feature each missing credential unlocks", () => {
    const env: Record<string, string> = { ...HOSTED_OK };
    delete env.ANTHROPIC_API_KEY;
    expect(problemsOf(env).join("\n")).toMatch(/Unlocks: Personal agents planning with Claude/);
  });

  it("requires https APP_ORIGIN in hosted mode and a long secret", () => {
    expect(problemsOf({ ...HOSTED_OK, APP_ORIGIN: "http://play.example.com" }).join()).toMatch(/https/);
    expect(problemsOf({ ...HOSTED_OK, SESSION_SECRET: "short" }).join()).toMatch(/too short/);
  });

  it("error messages never echo values", () => {
    const problems = problemsOf({ ...HOSTED_OK, SESSION_SECRET: "tiny-secret-value", PORT: "not-a-port-zzz" });
    const text = problems.join("\n");
    expect(text).not.toContain("tiny-secret-value");
    expect(text).not.toContain("not-a-port-zzz");
  });

  it("development defaults to local, fixture, procedural, embedded and persists a generated secret", () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "bp-cfg-"));
    const first = loadConfig({}, { dataDir });
    expect(first.config.storage.provider).toBe("local");
    expect(first.config.ai.provider).toBe("fixture");
    expect(first.config.assets.provider).toBe("procedural");
    expect(first.config.database.url).toBeNull();
    expect(first.config.session.secretSource).toBe("generated");
    expect(first.diagnostics.warnings.join()).toMatch(/SESSION_SECRET is not set/);
    expect(readFileSync(path.join(dataDir, "session-secret"), "utf8").trim()).toBe(first.config.session.secret);
    const second = loadConfig({}, { dataDir });
    expect(second.config.session.secretSource).toBe("persisted");
    expect(second.config.session.secret).toBe(first.config.session.secret);
  });

  it("NODE_ENV=production requires SESSION_SECRET even when not hosted", () => {
    expect(problemsOf({ NODE_ENV: "production" }).join()).toMatch(/Missing SESSION_SECRET/);
  });

  it("a selected provider without its key fails in development too", () => {
    expect(problemsOf({ AI_PROVIDER: "openai" }).join()).toMatch(/Missing OPENAI_API_KEY/);
  });

  it("feature table shows presence and what each unlocks, never values", () => {
    const { config, diagnostics } = loadConfig({ ANTHROPIC_API_KEY: "sk-ant-zzzzzzzzzzzzzzzz", SESSION_SECRET: SECRET }, { persistDevSecret: false });
    const table = formatFeatureTable(config, diagnostics);
    expect(table).toMatch(/ANTHROPIC_API_KEY\s+set/);
    expect(table).toMatch(/MESHY_API_KEY\s+missing/);
    expect(table).toContain("ai: fixture");
    expect(table).not.toContain("sk-ant-zzzz");
    expect(table).not.toContain(SECRET);
    expect(diagnostics.warnings.join()).toMatch(/ANTHROPIC_API_KEY is set but unused/);
  });
});

describe(".env.example", () => {
  it("documents every variable the server reads", () => {
    const example = readFileSync(path.resolve(import.meta.dirname, "..", "..", "..", ".env.example"), "utf8");
    const documented = new Set([...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]));
    const missing = Object.keys(EnvSchema.shape).filter((k) => !documented.has(k));
    expect(missing).toEqual([]);
  });
});

describe("redaction", () => {
  const redactor = createRedactor({ secrets: ["my-very-secret-value"] });

  it("drops sensitive keys and secret-shaped values", () => {
    const out = redactor.redact({
      token: "anything",
      headers: { authorization: "Bearer abcdefghijkl", cookie: "bp_session=bps_xxx" },
      inviteUrl: "http://app/join#bpi_abc",
      nested: { msg: "joined with bpi_ABCDEFGHIJKLMNOPQRSTUV and bps_ABCDEFGHIJKLMNOPQRSTUV" },
      ticketish: "v1.eyJzdWIiOiJ1c3IifQ.c2lnbmF0dXJlLXNpZw",
      key: "sk-ant-api03-abcdefghijkl",
      dsn: "postgres://user:pw@host/db",
      launch: "https://app.example.com/play?ticket=abc#frag",
      configured: "prefix my-very-secret-value suffix",
      fencingToken: 7,
      count: 3,
    }) as Record<string, any>;
    const text = JSON.stringify(out);
    for (const leaked of ["anything", "abcdefghijkl", "bps_xxx", "bpi_abc", "bpi_ABCDEFGH", "bps_ABCDEFGH", "eyJzdWIi", "sk-ant-api03", "user:pw", "ticket=abc", "my-very-secret-value"]) {
      expect(text, leaked).not.toContain(leaked);
    }
    expect(out.token).toBe(REDACTED);
    expect(out.fencingToken).toBe(7);
    expect(out.count).toBe(3);
    expect(out.launch).toBe(`https://app.example.com/play?${REDACTED}`);
  });

  it("the logger runs every line through the redactor", () => {
    const logger = createMemoryLogger({ redactor });
    const err = new Error("failed for bpr_ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    logger.error("redeem bpi_ABCDEFGHIJKLMNOPQRSTUV failed", { err, apiKey: "zzz", url: "http://x/join#bpi_q" });
    const line = logger.lines.join("\n");
    expect(line).not.toContain("ABCDEFGHIJKLMNOP");
    expect(line).not.toContain("zzz");
    expect(line).not.toContain("bpi_q");
    expect(JSON.parse(logger.lines[0]!)).toMatchObject({ level: "error" });
  });
});
