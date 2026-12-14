/**
 * Link previews served by the production entry (scripts/serve.ts) over a temp `dist`, and the
 * front-door liveness route `GET /api/health/public` (the only wildcard-CORS route).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { escapeHtml, previewFor, releaseIdFromPath, renderIndex } from "../../../scripts/link-preview.js";
import { as, call, createTestDatabase, newGuest, startTestServer } from "./helpers.js";

const ORIGIN = "https://share.example.test";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const INDEX = `<!doctype html><html lang="en"><head>
    <meta charset="UTF-8" />
    <title>Build Party</title>
    <meta name="description" content="old" />
    <meta property="og:title" content="Build Party" />
    <meta property="og:image" content="/brand/og-image.png" />
    <meta name="twitter:image" content="/brand/og-image.png" />
    <meta name="theme-color" content="#1E1430" />
    <script type="module" src="/assets/app-abc123.js"></script>
  </head><body><div id="root"></div></body></html>`;

/** All og:/twitter:/description meta tags of a page: name -> content (raw, still HTML-escaped). */
function metas(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of html.matchAll(/<meta\s+(?:property|name)="([^"]+)"\s+content="([^"]*)"\s*\/?>/g)) out[m[1]!] = m[2]!;
  return out;
}

describe("link previews: pure helpers", () => {
  it("escapes, recognises play / invite paths and replaces every old tag exactly once", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    expect(releaseIdFromPath("/play/rel_abc-1")).toBe("rel_abc-1");
    expect(releaseIdFromPath("/play/rel_abc/")).toBe("rel_abc");
    for (const p of ["/play/", "/play/a/b", "/play/%3Cx%3E", "/play/%E0%A4%A", "/w/rel_x"]) expect(releaseIdFromPath(p), p).toBeNull();
    const html = renderIndex(INDEX, previewFor("/", ORIGIN, null));
    expect(html.match(/<title>/g)).toHaveLength(1);
    expect(html.match(/property="og:image"/g)).toHaveLength(1);
    expect(html.match(/name="description"/g)).toHaveLength(1);
    expect(html).toContain('<meta name="theme-color" content="#1E1430" />');
    expect(html).toContain('<script type="module" src="/assets/app-abc123.js"></script>');
  });
});

describe("link previews: scripts/serve.ts index.html", () => {
  let dir: string;
  let running: { port: number; close(): Promise<void> };
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let base: string;
  const ids: Record<string, string> = {};
  const WORLD = "Zorblax Secret Lagoon";
  const EVIL_TITLE = `<script>alert("t")</script> & 'Quotes'`;
  const EVIL_DESC = `Jump "high" <img src=x onerror=alert(1)> & win`;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "bp-og-"));
    const dist = path.join(dir, "dist");
    mkdirSync(path.join(dist, "assets"), { recursive: true });
    writeFileSync(path.join(dist, "index.html"), INDEX);
    writeFileSync(path.join(dist, "assets", "app-abc123.js"), "console.log('app');\n");
    database = await createTestDatabase();
    const servePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../scripts/serve.ts");
    const mod: { serve: (env: NodeJS.ProcessEnv, o: { distDir: string; quiet: boolean }) => Promise<{ port: number; close(): Promise<void> }> } = await import(/* @vite-ignore */ servePath);
    running = await mod.serve(
      { NODE_ENV: "production", APP_ORIGIN: ORIGIN, SESSION_SECRET: "s".repeat(48), DATABASE_URL: database.url, PORT: "0", HOST: "127.0.0.1", DATA_DIR: path.join(dir, "data"), LOG_LEVEL: "error", AI_PROVIDER: "fixture" },
      { distDir: dist, quiet: true },
    );
    base = `http://127.0.0.1:${running.port}`;
    // A private world with a recognisable name and three releases (public with cover, link, private).
    const owner = await newGuest(base, "Maker");
    const w = await as(base, owner).post("/api/worlds", { title: WORLD });
    expect(w.status).toBe(201);
    const worldId: string = w.body.worldId;
    const thumb = await as(base, owner).post(`/api/worlds/${worldId}/branches/main/revisions/1/thumbnail`, { mime: "image/png", data: PNG.toString("base64") });
    expect(thumb.status).toBe(201);
    const publish = async (body: Record<string, unknown>) => {
      const r = await as(base, owner).post(`/api/worlds/${worldId}/releases`, body);
      expect([r.status, r.body?.error]).toEqual([201, undefined]);
      return r.body.release.releaseId as string;
    };
    ids.pub = await publish({ title: EVIL_TITLE, description: EVIL_DESC, visibility: "public", thumbnail: thumb.body.hash });
    ids.link = await publish({ title: "Link Only Run", description: "", visibility: "link" });
    ids.priv = await publish({ title: "Hidden Private Game", description: "do not leak", visibility: "private" });
  }, 180_000);
  afterAll(async () => {
    await running?.close().catch(() => undefined);
    await database?.drop().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 120_000);

  const page = async (p: string) => {
    const r = await fetch(base + p);
    expect([p, r.status]).toEqual([p, 200]);
    expect(r.headers.get("cache-control")).toBe("no-cache");
    expect(r.headers.get("content-type")).toBe("text/html; charset=utf-8");
    return r.text();
  };

  it("every page gets absolute og:image / twitter:image / og:url from APP_ORIGIN", async () => {
    for (const p of ["/", "/index.html", "/w/some-world", "/sandbox"]) {
      const m = metas(await page(p));
      expect(m["og:image"], p).toBe(`${ORIGIN}/brand/og-image.png`);
      expect(m["twitter:image"], p).toBe(`${ORIGIN}/brand/og-image.png`);
      expect(m["og:url"], p).toBe(`${ORIGIN}/`);
      expect(m["og:title"], p).toBe("Build Party");
    }
  });

  it("a public release: its title, description and cover, HTML-escaped (no injected markup)", async () => {
    const html = await page(`/play/${ids.pub}`);
    const m = metas(html);
    expect(m["og:title"]).toBe(escapeHtml(EVIL_TITLE));
    expect(m["og:title"]).toBe("&lt;script&gt;alert(&quot;t&quot;)&lt;/script&gt; &amp; &#39;Quotes&#39;");
    expect(m["twitter:title"]).toBe(m["og:title"]);
    expect(m["og:description"]).toBe(escapeHtml(EVIL_DESC));
    expect(m["og:image"]).toBe(`${ORIGIN}/api/releases/${ids.pub}/thumbnail`);
    expect(m["og:url"]).toBe(`${ORIGIN}/play/${ids.pub}`);
    expect(html).toContain(`<title>${escapeHtml(EVIL_TITLE)} · Build Party</title>`);
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html.match(/<script/g)).toHaveLength(1); // only the app bundle
    // A signed-out crawler can fetch the cover it was pointed at.
    const cover = await fetch(`${base}/api/releases/${ids.pub}/thumbnail`);
    expect([cover.status, cover.headers.get("content-type")]).toEqual([200, "image/png"]);
  });

  it("a link release gets its card (cover = the version's thumbnail); a private release and unknown ids get the generic tags", async () => {
    const link = metas(await page(`/play/${ids.link}`));
    expect(link["og:title"]).toBe("Link Only Run");
    expect(link["og:description"]).toMatch(/A game by Maker/);
    expect(link["og:image"]).toBe(`${ORIGIN}/api/releases/${ids.link}/thumbnail`);
    expect((await fetch(`${base}/api/releases/${ids.link}/thumbnail`)).status).toBe(200);
    for (const p of [`/play/${ids.priv}`, "/play/rel_doesnotexist000", "/play/%3Cscript%3E"]) {
      const html = await page(p);
      const m = metas(html);
      expect(m["og:title"], p).toBe("Build Party");
      expect(m["og:image"], p).toBe(`${ORIGIN}/brand/og-image.png`);
      expect(m["og:url"], p).toBe(`${ORIGIN}/`);
      expect(html).not.toContain("Hidden Private Game");
      expect(html).not.toContain("do not leak");
    }
    // The private release's cover stays unavailable to signed-out callers.
    expect((await fetch(`${base}/api/releases/${ids.priv}/thumbnail`)).status).toBe(404);
  });

  it("invite links get the generic 'Join me in Build Party' card and never the world name", async () => {
    for (const p of ["/join", "/join/", "/join/LEGACYCODE"]) {
      const html = await page(p);
      const m = metas(html);
      expect(m["og:title"], p).toBe("Join me in Build Party");
      expect(m["twitter:title"], p).toBe("Join me in Build Party");
      expect(m["og:url"], p).toBe(`${ORIGIN}/join`);
      expect(m["og:image"], p).toBe(`${ORIGIN}/brand/og-image.png`);
      expect(html).not.toContain(WORLD);
      expect(html).not.toContain("LEGACYCODE");
    }
  });
});

describe("GET /api/health/public (front door liveness)", () => {
  it("fixed body, wildcard CORS + no-store, preflight for the ngrok header, rate-limited; no other route gets a wildcard", async () => {
    const s = await startTestServer({ rateLimits: { publicRead: { capacity: 2, refillPerSec: 0.001 } } });
    const DOOR = "https://door.example.test";
    try {
      const pre = await call(s.baseUrl, "OPTIONS", "/api/health/public", undefined, { origin: DOOR, headers: { "access-control-request-method": "GET", "access-control-request-headers": "ngrok-skip-browser-warning" } });
      expect(pre.status).toBe(204);
      expect(pre.headers.get("access-control-allow-origin")).toBe("*");
      expect(pre.headers.get("access-control-allow-headers")).toBe("ngrok-skip-browser-warning");
      expect(pre.headers.get("access-control-allow-methods")).toMatch(/GET/);
      expect(pre.headers.get("access-control-allow-credentials")).toBeNull();

      for (const headers of [{}, { "ngrok-skip-browser-warning": "1" }] as Record<string, string>[]) {
        const r = await call(s.baseUrl, "GET", "/api/health/public", undefined, { origin: DOOR, headers });
        expect(r.status).toBe(200);
        expect(r.body).toEqual({ ok: true, name: "Build Party" });
        expect(r.headers.get("access-control-allow-origin")).toBe("*");
        expect(r.headers.get("cache-control")).toBe("no-store");
        expect(r.headers.get("access-control-allow-credentials")).toBeNull();
        expect(r.headers.get("set-cookie")).toBeNull();
      }
      const limited = await call(s.baseUrl, "GET", "/api/health/public", undefined, { origin: DOOR });
      expect([limited.status, limited.body.error.code]).toEqual([429, "rateLimited"]);
      expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);

      // Neighbours keep the strict allow-list: no wildcard, and the door origin is not allowed.
      for (const p of ["/api/health", "/api/worlds", "/api/config/public", "/api/health/public/x"]) {
        const r = await call(s.baseUrl, "GET", p, undefined, { origin: DOOR });
        expect([p, r.headers.get("access-control-allow-origin")]).toEqual([p, null]);
      }
      const prePrivate = await call(s.baseUrl, "OPTIONS", "/api/health", undefined, { origin: DOOR, headers: { "access-control-request-method": "GET" } });
      expect([prePrivate.status, prePrivate.headers.get("access-control-allow-origin")]).toEqual([403, null]);
      const post = await call(s.baseUrl, "POST", "/api/health/public", {}, { origin: DOOR });
      expect(post.status).not.toBe(200);
      expect(post.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      await s.close();
    }
  });
});
