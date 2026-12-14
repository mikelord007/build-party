/** `pnpm share` pure logic (scripts/share-lib.ts): arguments, URL rules, cloudflared parsing, server env. */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/config.js";
import { buildServerEnv, frontDoorConfigJs, parseCloudflaredUrl, parseShareArgs, resolveBinary, ShareError, tunnelCommand, validatePublicUrl, webDistIsStale } from "../../../scripts/share-lib.js";

describe("share: public URL validation", () => {
  it("accepts https origins and normalises them", () => {
    expect(validatePublicUrl("https://name.ngrok-free.app")).toBe("https://name.ngrok-free.app");
    expect(validatePublicUrl(" https://Name.Ngrok-Free.app/ ")).toBe("https://name.ngrok-free.app");
    expect(validatePublicUrl("https://play.example.test:8443")).toBe("https://play.example.test:8443");
  });
  it("refuses http, paths, queries, fragments, credentials, bare hosts and junk", () => {
    for (const bad of ["http://name.ngrok-free.app", "https://x.example/game", "https://x.example/?a=1", "https://x.example/#t", "https://u:p@x.example", "https://intranet", "name.ngrok-free.app", "ws://x.example", ""]) {
      expect(() => validatePublicUrl(bad), bad).toThrow(ShareError);
    }
  });
});

describe("share: arguments", () => {
  it("defaults: cloudflare without --url, ngrok with --url, port 2567", () => {
    expect(parseShareArgs([])).toMatchObject({ tunnel: "cloudflare", url: null, port: 2567, frontDoor: null, noBuild: false });
    expect(parseShareArgs(["--url", "https://name.ngrok-free.app"])).toMatchObject({ tunnel: "ngrok", url: "https://name.ngrok-free.app" });
    expect(parseShareArgs([], { SHARE_URL: "https://env.ngrok-free.app", PORT: "3000" })).toMatchObject({ tunnel: "ngrok", url: "https://env.ngrok-free.app", port: 3000 });
  });
  it("--tunnel none / ngrok need an https --url; cloudflare refuses one; flags with = work", () => {
    expect(parseShareArgs(["--tunnel=none", "--url=https://example.test", "--port=4000", "--no-build", "--front-door", "https://door.example.test"])).toEqual({
      tunnel: "none",
      url: "https://example.test",
      port: 4000,
      frontDoor: "https://door.example.test",
      noBuild: true,
      help: false,
    });
    expect(parseShareArgs(["--tunnel", "cloudflared"]).tunnel).toBe("cloudflare");
    expect(() => parseShareArgs(["--tunnel", "none"])).toThrow(/needs --url/);
    expect(() => parseShareArgs(["--tunnel", "ngrok", "--url", "http://x.ngrok-free.app"])).toThrow(/https/);
    expect(() => parseShareArgs(["--tunnel", "cloudflare", "--url", "https://x.example"])).toThrow(ShareError);
    expect(() => parseShareArgs(["--tunnel", "frp"])).toThrow(/ngrok, cloudflare or none/);
    expect(() => parseShareArgs(["--port", "99999", "--url", "https://x.example"])).toThrow(/port/);
    expect(() => parseShareArgs(["--url"])).toThrow(/needs a value/);
    expect(() => parseShareArgs(["--bogus"])).toThrow(/Unknown option/);
    expect(() => parseShareArgs(["--front-door", "http://door.example"])).toThrow(/front-door/);
  });
});

describe("share: tunnel binary resolution", () => {
  const files = (...ps: string[]) => (p: string) => ps.map((x) => x.toLowerCase()).includes(p.toLowerCase());
  it("Windows: PATH (PATHEXT) first, then %LOCALAPPDATA%\\Programs\\ngrok\\ngrok.exe when PATH is stale", () => {
    const env = { PATH: "C:\\Windows;C:\\Tools\\", PATHEXT: ".COM;.EXE", LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" };
    expect(resolveBinary("ngrok", { env, platform: "win32", isFile: files("C:\\Tools\\ngrok.exe", "C:\\Users\\me\\AppData\\Local\\Programs\\ngrok\\ngrok.exe") })).toBe("C:\\Tools\\ngrok.exe");
    expect(resolveBinary("ngrok", { env, platform: "win32", isFile: files("C:\\Users\\me\\AppData\\Local\\Programs\\ngrok\\ngrok.exe") })).toBe("C:\\Users\\me\\AppData\\Local\\Programs\\ngrok\\ngrok.exe");
    expect(resolveBinary("ngrok", { env, platform: "win32", isFile: files("C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links\\ngrok.exe") })).toBe("C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links\\ngrok.exe");
    expect(resolveBinary("ngrok", { env, platform: "win32", isFile: () => false })).toBeNull();
    expect(resolveBinary("cloudflared", { env: { ...env, ProgramFiles: "C:\\Program Files" }, platform: "win32", isFile: files("C:\\Program Files\\cloudflared\\cloudflared.exe") })).toBe("C:\\Program Files\\cloudflared\\cloudflared.exe");
  });
  it("POSIX: PATH only, no extension", () => {
    expect(resolveBinary("ngrok", { env: { PATH: "/usr/bin:/opt/bin" }, platform: "linux", isFile: files("/opt/bin/ngrok") })).toBe("/opt/bin/ngrok");
    expect(resolveBinary("ngrok", { env: { PATH: "/usr/bin", LOCALAPPDATA: "/x" }, platform: "linux", isFile: () => false })).toBeNull();
  });
});

describe("share: cloudflared output", () => {
  it("finds the quick-tunnel URL in cloudflared's banner and ignores the API host and other text", () => {
    const banner = [
      "2026-12-14T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...",
      "2026-12-14T10:00:01Z INF +--------------------------------------------------------------------------------------------+",
      "2026-12-14T10:00:01Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |",
      "2026-12-14T10:00:01Z INF |  https://Seven-Purple-Words-Here.trycloudflare.com                                          |",
      "2026-12-14T10:00:01Z INF +--------------------------------------------------------------------------------------------+",
    ].join("\n");
    expect(parseCloudflaredUrl(banner)).toBe("https://seven-purple-words-here.trycloudflare.com");
    expect(parseCloudflaredUrl("POST https://api.trycloudflare.com/tunnel failed")).toBeNull();
    expect(parseCloudflaredUrl("https://evil.example/?x=.trycloudflare.com")).toBeNull();
    expect(parseCloudflaredUrl("http://plain.trycloudflare.com")).toBeNull();
  });
});

describe("share: tunnel commands and the server environment", () => {
  it("ngrok uses the static domain and targets 127.0.0.1; cloudflared a quick tunnel; none runs nothing", () => {
    expect(tunnelCommand("ngrok", "https://name.ngrok-free.app", 2567)).toEqual({ bin: "ngrok", args: ["http", "--url=name.ngrok-free.app", "--log=stdout", "--log-format=logfmt", "127.0.0.1:2567"] });
    expect(tunnelCommand("cloudflare", null, 3000)).toEqual({ bin: "cloudflared", args: ["tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:3000"] });
    expect(tunnelCommand("none", "https://x.example", 1)).toBeNull();
  });

  const SECRET = "z".repeat(48);
  it("production, loopback, one proxy hop, the tunnel origin, embedded PostgreSQL (DATABASE_URL/HOSTED blanked), cap default 2", () => {
    const base = { PATH: "/bin", NODE_ENV: "development", HOSTED: "true", DATABASE_URL: "postgres://u:p@db/x", HOST: "0.0.0.0", ALLOWED_ORIGINS: "http://localhost:5173", AI_PROVIDER: "fixture" };
    const env = buildServerEnv(base, { origin: "https://name.ngrok-free.app", port: 2567, sessionSecret: SECRET });
    expect(env).toMatchObject({ PATH: "/bin", NODE_ENV: "production", HOSTED: "false", DATABASE_URL: "", HOST: "127.0.0.1", PORT: "2567", TRUST_PROXY: "1", APP_ORIGIN: "https://name.ngrok-free.app", ALLOWED_ORIGINS: "", DAILY_SPEND_CAP_GLOBAL_USD: "2", BP_STOP_ON_STDIN_END: "1" });
    expect(env.SESSION_SECRET).toBe(SECRET);
    // The real config loader agrees: not hosted, embedded DB, Secure __Host- cookie, only the tunnel origin allowed.
    const { config } = loadConfig(env, { persistDevSecret: false });
    expect(config).toMatchObject({ hosted: false, production: true, host: "127.0.0.1", trustProxy: 1, appOrigin: "https://name.ngrok-free.app", allowedOrigins: ["https://name.ngrok-free.app"] });
    expect(config.database.url).toBeNull();
    expect(config.session).toMatchObject({ cookieSecure: true, cookieName: "__Host-bp_session" });
    expect(config.quotas.dailySpendCapGlobalUsd).toBe(2);
  });
  it("keeps an explicit global spend cap", () => {
    const env = buildServerEnv({ DAILY_SPEND_CAP_GLOBAL_USD: "7.5" }, { origin: "https://x.example", port: 1, sessionSecret: SECRET });
    expect(env.DAILY_SPEND_CAP_GLOBAL_USD).toBe("7.5");
    expect(loadConfig(env, { persistDevSecret: false }).config.quotas.dailySpendCapGlobalUsd).toBe(7.5);
  });
  it("web build staleness", () => {
    expect(webDistIsStale(null, 0)).toBe(true);
    expect(webDistIsStale(1000, 2000)).toBe(true);
    expect(webDistIsStale(2000, 1000)).toBe(false);
  });
  it("front-door config.js: https origin only, JSON-encoded", () => {
    expect(frontDoorConfigJs("https://name.ngrok-free.app/")).toContain('window.BP_GAME_URL = "https://name.ngrok-free.app";');
    expect(() => frontDoorConfigJs("http://x.example")).toThrow(ShareError);
    expect(() => frontDoorConfigJs('https://x.example/";alert(1)//')).toThrow(ShareError);
  });
});
