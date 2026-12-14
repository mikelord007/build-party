/**
 * Security / limits, item 4: invalid imports ("Bring to my world"), the asset gateway, publish / remix
 * and the upload routes, against a real local-mode server (PostgreSQL, local disks in a temp dir,
 * real rooms). Every bad input must be refused with the right status + code AND leave the target
 * unchanged: head revision (memory + DB), manifest hash, revision count, entity set, state hash, the
 * files on its disk, its import rows and its thumbnails.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { contentHash } from "@buildparty/archil";
import { builtinRef } from "@buildparty/game-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildGlb, validateGlb } from "../src/assets-provider/glb.js";
import { worldStateHash } from "../src/world/codec.js";
import type { Guest } from "./helpers.js";
import { as, box, newGuest, proposal, startWorldServer, type WorldTestServer } from "./world-helpers.js";

/** A unit cube GLB; `tag` changes the bytes (and so the hash) without changing the geometry. */
function cubeGlb(tag: string): Uint8Array {
  const p = [-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 1, -0.5, -0.5, 1, -0.5, -0.5, 0, 0.5, 0.5, 0, 0.5, 0.5, 1, 0.5, -0.5, 1, 0.5];
  const idx = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 3, 7, 6, 3, 6, 2, 1, 2, 6, 1, 6, 5, 0, 4, 7, 0, 7, 3];
  const pos = new Float32Array(p);
  const ind = new Uint16Array(idx);
  const bin = new Uint8Array(pos.byteLength + ind.byteLength);
  bin.set(new Uint8Array(pos.buffer), 0);
  bin.set(new Uint8Array(ind.buffer), pos.byteLength);
  return buildGlb(
    {
      asset: { version: "2.0", generator: `bp-security-${tag}` },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      buffers: [{ byteLength: bin.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
        { buffer: 0, byteOffset: pos.byteLength, byteLength: ind.byteLength },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 8, type: "VEC3", min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] },
        { bufferView: 1, componentType: 5123, count: 36, type: "SCALAR" },
      ],
    },
    bin,
  );
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
function png(size: number): Uint8Array {
  const b = new Uint8Array(size);
  b.set(PNG_MAGIC, 0);
  for (let i = PNG_MAGIC.length; i < size; i++) b[i] = (i * 31) & 0xff;
  return b;
}
const webp = () => new Uint8Array([...Buffer.from("RIFF"), 0x20, 0, 0, 0, ...Buffer.from("WEBPVP8 "), ...new Array(32).fill(7)]);
const jpeg = () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, ...Buffer.from("JFIF"), 0, ...new Array(40).fill(1)]);
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

/** GET with the path sent byte-for-byte (fetch would normalise `..` / `%2e%2e` segments). */
function rawGet(base: string, rawPath: string, token?: string): Promise<{ status: number; body: string; type: string | undefined }> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path: rawPath, method: "GET", headers: token ? { authorization: `Bearer ${token}` } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("latin1"), type: res.headers["content-type"] }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("security: invalid imports, asset gateway, publish/remix and uploads (local provider)", () => {
  let s: WorldTestServer;
  let owner: Guest;
  let stranger: Guest;
  let srcId: string;
  let modelHash: string;
  let modelBytes: Uint8Array;
  let srcRevision: number;


  async function withHost<T>(worldId: string, fn: (host: any) => Promise<T>): Promise<T> {
    const host = await s.world.services.registry.acquire(worldId, "main");
    try {
      await host.service.drain();
      return await fn(host);
    } finally {
      await s.world.services.registry.release(host);
    }
  }

  async function commitAs(worldId: string, userId: string, changes: unknown[], assets: unknown[] = []) {
    return withHost(worldId, async (host) => {
      const p = { ...proposal(worldId, host.service.head.revision, changes), actor: { userId, role: "owner", via: "manual" } };
      const [r] = await host.commit([p as never], assets as never);
      return r as any;
    });
  }

  async function newWorld(g: Guest, title: string): Promise<string> {
    const r = await as(s.baseUrl, g).post("/api/worlds", { title });
    expect(r.status).toBe(201);
    return r.body.worldId as string;
  }

  async function diskIdOf(worldId: string): Promise<string> {
    const r = await s.db.query<{ d: string }>(`SELECT storage_disk_id AS d FROM worlds WHERE id = $1`, [worldId]);
    return r.rows[0]!.d;
  }

  function listFiles(dir: string): string[] {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d).sort()) {
        const p = path.join(d, name);
        const st = statSync(p);
        if (st.isDirectory()) walk(p);
        else out.push(`${path.relative(dir, p)}:${st.size}`);
      }
    };
    walk(dir);
    return out;
  }

  /** Everything about a target world that a refused request must not change. */
  async function fingerprint(worldId: string) {
    return withHost(worldId, async (host) => {
      const db = await s.db.query(`SELECT head_revision AS r, head_manifest_hash AS h FROM world_branches WHERE world_id = $1 AND id = 'main'`, [worldId]);
      const revs = await s.db.query(`SELECT count(*)::int AS n, count(thumbnail_hash)::int AS t FROM revisions WHERE world_id = $1`, [worldId]);
      const imps = await s.db.query(`SELECT count(*)::int AS n FROM imports WHERE world_id = $1 AND status = 'applied'`, [worldId]);
      const ent = await s.db.query(`SELECT count(*)::int AS n FROM entity_imports WHERE world_id = $1`, [worldId]);
      return {
        revision: host.service.head.revision,
        manifestHash: host.service.head.manifestHash,
        dbHead: db.rows[0],
        revisions: revs.rows[0],
        appliedImports: imps.rows[0]!.n,
        entityImports: ent.rows[0]!.n,
        entities: Object.keys(host.service.state.entities).sort(),
        stateHash: worldStateHash(host.service.state),
        files: listFiles(path.join(s.diskRoot, await diskIdOf(worldId))),
      };
    });
  }

  async function publish(worldId: string, body: Record<string, unknown>): Promise<string> {
    const r = await as(s.baseUrl, owner).post(`/api/worlds/${worldId}/releases`, { title: "Source Game", ...body });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.release.releaseId as string;
  }

  /** Corrupt every stored copy of a blob (same size, one byte flipped) and drop the verified-read caches. */
  async function tamper(hash: string, worldIds: string[]): Promise<number> {
    const hex = hash.replace(/^sha256:/, "");
    let n = 0;
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const p = path.join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (name.startsWith(hex)) {
          const b = readFileSync(p);
          b[b.length >> 1] = b[b.length >> 1]! ^ 0xff;
          writeFileSync(p, b);
          n++;
        }
      }
    };
    walk(s.diskRoot);
    // The blob cache only ever holds hash-verified bytes; drop it so the next read hits the disk
    // (as after a restart).
    for (const w of worldIds) (s.world.services.storage.open(await diskIdOf(w)) as any).cache?.delete(hex);
    return n;
  }

  beforeAll(async () => {
    s = await startWorldServer();
    owner = await newGuest(s.baseUrl, "Ana");
    stranger = await newGuest(s.baseUrl, "Sam");
    srcId = await newWorld(owner, "Source World");
    modelBytes = cubeGlb("statue");
    modelHash = contentHash(modelBytes);
    const statue = { ...box("statue", [10, 10, 10], "#C0C0C0"), assets: { model: modelHash } };
    const tower = { ...box("tower", [20, 10, 10], "#AA0000"), behaviours: [{ key: "spin", ref: builtinRef("spin"), params: {}, enabled: true }] };
    const r = await commitAs(srcId, owner.userId, [{ op: "add", entity: statue }, { op: "add", entity: tower }], [{ kind: "model", bytes: modelBytes, expectedHash: modelHash, mime: "model/gltf-binary" }]);
    expect(r.status, JSON.stringify(r)).toBe("committed");
    srcRevision = r.revision;
  }, 120_000);
  afterAll(async () => {
    await s?.stop();
  });

  const importBody = (source: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ source, entityIds: ["statue"], target: { position: [-150, 0, -150] }, ...extra });
  const srcRev = () => srcRevision;

  // ------------------------------------------------------------------------------------------ 4.a
  it("4.a import from a world the caller cannot read: 404 notFound (no existence leak); target unchanged", async () => {
    const target = await newWorld(stranger, "Sam's world");
    const before = await fingerprint(target);
    for (const mode of ["apply", "preview"]) {
      const r = await as(s.baseUrl, stranger).post(`/api/worlds/${target}/import`, importBody({ worldId: srcId, revision: srcRev() }, { mode }));
      expect([r.status, r.body.error?.code], mode).toEqual([404, "notFound"]);
    }
    // A world that does not exist answers exactly the same.
    const ghost = await as(s.baseUrl, stranger).post(`/api/worlds/${target}/import`, importBody({ worldId: "wld_doesnotexist", revision: 1 }));
    expect([ghost.status, ghost.body.error?.code]).toEqual([404, "notFound"]);
    // A non-member cannot even address the owner's world as a TARGET.
    const into = await as(s.baseUrl, stranger).post(`/api/worlds/${srcId}/import`, importBody({ worldId: target, revision: 1 }));
    expect(into.status).toBe(404);
    expect(await fingerprint(target)).toEqual(before);
    // Positive control: the owner (a member of the source) can import into their own world.
    const own = await newWorld(owner, "Ana's other world");
    const ok = await as(s.baseUrl, owner).post(`/api/worlds/${own}/import`, importBody({ worldId: srcId, revision: srcRev() }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect((await fingerprint(own)).entities).toEqual(expect.arrayContaining(ok.body.import.entityIds));
  });

  // ------------------------------------------------------------------------------------------ 4.b
  it("4.b releases: remix off -> 403 forbidden (import and remix); private / unpublished -> 404; apply re-checks access", async () => {
    const noRemix = await publish(srcId, { visibility: "public", remixAllowed: false });
    const privateRel = await publish(srcId, { visibility: "private", remixAllowed: true });
    const open = await publish(srcId, { visibility: "public", remixAllowed: true });
    const target = await newWorld(stranger, "Sam's import target");
    const before = await fingerprint(target);
    const worldsBefore = (await s.db.query(`SELECT count(*)::int AS n FROM worlds WHERE owner_id = $1`, [stranger.userId])).rows[0]!.n;

    const r1 = await as(s.baseUrl, stranger).post(`/api/worlds/${target}/import`, importBody({ releaseId: noRemix }));
    expect([r1.status, r1.body.error?.code]).toEqual([403, "forbidden"]);
    const rm = await as(s.baseUrl, stranger).post(`/api/releases/${noRemix}/remix`, { title: "Mine now" });
    expect([rm.status, rm.body.error?.code]).toEqual([403, "forbidden"]);
    const r2 = await as(s.baseUrl, stranger).post(`/api/worlds/${target}/import`, importBody({ releaseId: privateRel }));
    expect([r2.status, r2.body.error?.code]).toEqual([404, "notFound"]);
    const r3 = await as(s.baseUrl, stranger).post(`/api/worlds/${target}/import`, importBody({ releaseId: "rel_doesnotexist" }));
    expect([r3.status, r3.body.error?.code]).toEqual([404, "notFound"]);
    // Gateway: the private release's assets are not served to the stranger either.
    const asset = await fetch(`${s.baseUrl}/api/assets/releases/${privateRel}/model/${modelHash}`, { headers: { authorization: `Bearer ${stranger.token}` } });
    expect(asset.status).toBe(404);

    // Preview from the remixable release is fine; the owner then unpublishes; APPLY re-checks -> 404.
    const prev = await as(s.baseUrl, stranger).post(`/api/worlds/${target}/import`, importBody({ releaseId: open }, { mode: "preview" }));
    expect(prev.status, JSON.stringify(prev.body)).toBe(200);
    expect(prev.body.import.status).toBe("preview");
    const un = await as(s.baseUrl, owner).post(`/api/releases/${open}/unpublish`, {});
    expect(un.status).toBe(200);
    const apply = await as(s.baseUrl, stranger).post(`/api/worlds/${target}/imports/${prev.body.import.importId}/apply`, {});
    expect([apply.status, apply.body.error?.code]).toEqual([404, "notFound"]);
    const after = await as(s.baseUrl, stranger).post(`/api/worlds/${target}/import`, importBody({ releaseId: open }));
    expect([after.status, after.body.error?.code]).toEqual([404, "notFound"]);
    expect(await fingerprint(target)).toEqual(before);
    expect((await s.db.query(`SELECT count(*)::int AS n FROM worlds WHERE owner_id = $1`, [stranger.userId])).rows[0]!.n).toBe(worldsBefore);

    // Positive control: a live remixable release imports for the stranger.
    const open2 = await publish(srcId, { visibility: "link", remixAllowed: true });
    const ok = await as(s.baseUrl, stranger).post(`/api/worlds/${target}/import`, importBody({ releaseId: open2 }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  });

  // ------------------------------------------------------------------------------------------ 4.c
  it("4.c hashes / objects / versions outside the source manifest are refused (import 404, gateway 404)", async () => {
    const target = await newWorld(owner, "Ana's target");
    const before = await fingerprint(target);
    const missing = await as(s.baseUrl, owner).post(`/api/worlds/${target}/import`, importBody({ worldId: srcId, revision: srcRev() }, { entityIds: ["statue", "noSuchThing"] }));
    expect([missing.status, missing.body.error?.code]).toEqual([404, "notFound"]);
    const futureRev = await as(s.baseUrl, owner).post(`/api/worlds/${target}/import`, importBody({ worldId: srcId, revision: 9999 }));
    expect([futureRev.status, futureRev.body.error?.code]).toEqual([404, "revisionNotFound"]);
    const child = await as(s.baseUrl, owner).post(`/api/worlds/${target}/import`, importBody({ worldId: srcId, revision: srcRev() }, { entityIds: [] }));
    expect([child.status, child.body.error?.code]).toEqual([400, "invalidRequest"]);
    expect(await fingerprint(target)).toEqual(before);

    // Gateway: the model is served for its own world (control) ...
    const ok = await fetch(`${s.baseUrl}/api/assets/${srcId}/main/model/${modelHash}`, { headers: { authorization: `Bearer ${owner.token}` } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("model/gltf-binary");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect(contentHash(new Uint8Array(await ok.arrayBuffer()))).toBe(modelHash);
    // ... but not through a world whose manifest does not list it, even for the same user,
    const other = await fetch(`${s.baseUrl}/api/assets/${target}/main/model/${modelHash}`, { headers: { authorization: `Bearer ${owner.token}` } });
    expect(other.status).toBe(404);
    // ... not a blob stored on the disk but listed by no manifest (an uploaded thumbnail),
    const up = await as(s.baseUrl, owner).post(`/api/worlds/${srcId}/branches/main/revisions/1/thumbnail`, { mime: "image/png", data: b64(png(256)) });
    expect(up.status).toBe(201);
    for (const kind of ["thumbnail", "other", "model"]) {
      const r = await fetch(`${s.baseUrl}/api/assets/${srcId}/main/${kind}/${up.body.hash}`, { headers: { authorization: `Bearer ${owner.token}` } });
      expect(r.status, kind).toBe(404);
    }
    // ... not under the wrong kind, and never to a stranger (404, not 403).
    for (const kind of ["thumbnail", "snapshot", "other", "behaviour"]) {
      expect((await fetch(`${s.baseUrl}/api/assets/${srcId}/main/${kind}/${modelHash}`, { headers: { authorization: `Bearer ${owner.token}` } })).status, kind).toBe(404);
    }
    expect((await fetch(`${s.baseUrl}/api/assets/${srcId}/main/model/${modelHash}`, { headers: { authorization: `Bearer ${stranger.token}` } })).status).toBe(404);
    expect((await fetch(`${s.baseUrl}/api/assets/${srcId}/main/model/${modelHash}`)).status).toBe(404);
  });

  // ------------------------------------------------------------------------------------------ 4.d
  it("4.d tampered blob on disk (content hash mismatch): gateway refuses to serve it, import refuses with integrityError, nothing is copied", async () => {
    // Own source world + its own GLB so the corruption cannot leak into the other tests.
    const src = await newWorld(owner, "Tamper source");
    const bytes = cubeGlb("tamper");
    const hash = contentHash(bytes);
    const r = await commitAs(src, owner.userId, [{ op: "add", entity: { ...box("idol", [12, 10, 12]), assets: { model: hash } } }], [{ kind: "model", bytes, expectedHash: hash, mime: "model/gltf-binary" }]);
    expect(r.status).toBe("committed");
    const tamperRev: number = r.revision;
    const rel = await publish(src, { visibility: "public", remixAllowed: true });
    const url = `${s.baseUrl}/api/assets/${src}/main/model/${hash}`;
    expect((await fetch(url, { headers: { authorization: `Bearer ${owner.token}` } })).status).toBe(200);

    expect(await tamper(hash, [src])).toBeGreaterThan(0);
    // Gateway: never serves bytes that do not match their name.
    const g1 = await fetch(url, { headers: { authorization: `Bearer ${owner.token}` } });
    expect(g1.status).toBe(404);
    const g2 = await fetch(`${s.baseUrl}/api/assets/releases/${rel}/model/${hash}`, { headers: { authorization: `Bearer ${stranger.token}` } });
    expect(g2.status).toBe(404);

    // Import (world source, then release source): typed refusal; the target gets nothing.
    const target = await newWorld(owner, "Clean target");
    const before = await fingerprint(target);
    const i1 = await as(s.baseUrl, owner).post(`/api/worlds/${target}/import`, { source: { worldId: src, revision: tamperRev }, entityIds: ["idol"], target: { position: [-120, 0, -120] } });
    expect([i1.status, i1.body.error?.code], JSON.stringify(i1.body)).toEqual([500, "integrityError"]);
    expect(i1.body.error.details).toEqual({ hash });
    const sTarget = await newWorld(stranger, "Sam's clean target");
    const sBefore = await fingerprint(sTarget);
    const i2 = await as(s.baseUrl, stranger).post(`/api/worlds/${sTarget}/import`, { source: { releaseId: rel }, entityIds: ["idol"], target: { position: [-120, 0, -120] } });
    expect([i2.status, i2.body.error?.code]).toEqual([500, "integrityError"]);
    expect(await fingerprint(target)).toEqual(before);
    expect(await fingerprint(sTarget)).toEqual(sBefore);
    expect(listFiles(path.join(s.diskRoot, await diskIdOf(target))).some((f) => f.includes(hash.slice(7)))).toBe(false);
    // The commit seam itself refuses bytes that do not hash to what they claim.
    const forged = await commitAs(target, owner.userId, [{ op: "add", entity: { ...box("forged", [-100, 10, -100]), assets: { model: hash } } }], [{ kind: "model", bytes: cubeGlb("other"), expectedHash: hash }]);
    expect(forged.status).toBe("invalid");
    expect(forged.errors[0]).toMatchObject({ code: "typeMismatch", field: "assets" });
    expect(await fingerprint(target)).toEqual(before);
  });

  // ------------------------------------------------------------------------------------------ 4.e
  it("4.e path traversal (../, %2e%2e, backslashes, absolute paths) on the gateway, import and upload routes: 404/400, nothing read or written", async () => {
    const t = owner.token;
    const h = modelHash.slice(7);
    const gateway = [
      `/api/assets/${srcId}/main/model/..%2F..%2F..%2Fetc%2Fpasswd`,
      `/api/assets/${srcId}/main/model/%2e%2e%2f%2e%2e%2fworld.json`,
      `/api/assets/${srcId}/main/model/..%5C..%5C..%5Cwindows%5Cwin.ini`,
      `/api/assets/${srcId}/main/model/%2Fetc%2Fpasswd`,
      `/api/assets/${srcId}/main/model/C:%5CWindows%5Cwin.ini`,
      `/api/assets/${srcId}/main/model/sha256:..%2F${h.slice(3)}`,
      `/api/assets/${srcId}/main/model/${h.toUpperCase()}`,
      `/api/assets/${srcId}/main/model/${h}%00.glb`,
      `/api/assets/${srcId}/main/..%2F..%2Fmodel/${h}`,
      `/api/assets/${srcId}/main/%2e%2e/${h}`,
      `/api/assets/${srcId}/main/model%5C..%5C/${h}`,
      `/api/assets/${srcId}/main/__proto__/${h}`,
      `/api/assets/${srcId}/main/constructor/${h}`,
      `/api/assets/${srcId}/%2e%2e/model/${h}`,
      `/api/assets/${srcId}/..%5Cmain/model/${h}`,
      `/api/assets/%2e%2e/main/model/${h}`,
      `/api/assets/..%2F${srcId}/main/model/${h}`,
      `/api/assets/${srcId}/main/model/${h}?revision=..%2F1`,
      `/api/assets/${srcId}/main/model/${h}?revision=-1`,
      `/api/assets/releases/..%2F..%2Fetc/model/${h}`,
      `/api/assets/releases/%2e%2e/model/${h}`,
    ];
    for (const p of gateway) {
      const r = await rawGet(s.baseUrl, p, t);
      expect(r.status, p).toBe(404);
      expect(r.body, p).not.toMatch(/root:|\[fonts\]|glTF|"schemaVersion"/);
    }
    // Control: the honest URL works (so the 404s above are refusals, not a broken route).
    expect((await rawGet(s.baseUrl, `/api/assets/${srcId}/main/model/${h}`, t)).status).toBe(200);

    // Import: every id / branch / entity is grammar-checked before anything touches storage.
    const target = await newWorld(owner, "Traversal target");
    const before = await fingerprint(target);
    const bodies = [
      { source: { worldId: "../../etc", revision: 1 }, entityIds: ["statue"], target: { position: [0, 0, 0] } },
      { source: { worldId: srcId, branchId: "..\\..\\main", revision: 1 }, entityIds: ["statue"], target: { position: [0, 0, 0] } },
      { source: { worldId: srcId, branchId: "/abs/main", revision: 1 }, entityIds: ["statue"], target: { position: [0, 0, 0] } },
      { source: { worldId: srcId, revision: srcRev() }, entityIds: ["../statue"], target: { position: [0, 0, 0] } },
      { source: { worldId: srcId, revision: srcRev() }, entityIds: ["%2e%2e"], target: { position: [0, 0, 0] } },
      { source: { releaseId: "C:\\releases\\x" }, entityIds: ["statue"], target: { position: [0, 0, 0] } },
      { source: { worldId: srcId, revision: srcRev() }, entityIds: ["statue"], branchId: "../main", target: { position: [0, 0, 0] } },
    ];
    for (const b of bodies) {
      const r = await as(s.baseUrl, owner).post(`/api/worlds/${target}/import`, b);
      expect([r.status, r.body.error?.code], JSON.stringify(b)).toEqual([400, "invalidRequest"]);
    }
    for (const p of [`/api/worlds/${target}/imports/..%2F..%2Fworlds`, `/api/worlds/${target}/imports/%2e%2e`, `/api/worlds/${target}/imports/..%5Cx`]) {
      expect((await rawGet(s.baseUrl, p, t)).status, p).toBe(404);
    }
    // Upload + thumbnail routes with traversal in branch / revision segments.
    const pngBody = { mime: "image/png", data: b64(png(64)) };
    for (const p of [`/api/worlds/${target}/branches/..%2F..%2Fmain/revisions/1/thumbnail`, `/api/worlds/${target}/branches/main/revisions/..%2F1/thumbnail`, `/api/worlds/${target}/branches/%5Cmain/revisions/1/thumbnail`]) {
      const r = await fetch(`${s.baseUrl}${p}`, { method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json" }, body: JSON.stringify(pngBody) });
      expect([404, 400], p).toContain(r.status);
      expect((await rawGet(s.baseUrl, p, t)).status, `GET ${p}`).toBe(404);
    }
    expect(await fingerprint(target)).toEqual(before);
  });

  // ------------------------------------------------------------------------------------------ 4.f
  it("4.f wrong content types: uploads must be JSON carrying PNG/WebP bytes that match the declared mime", async () => {
    const target = await newWorld(owner, "Upload target");
    const before = await fingerprint(target);
    const url = `${s.baseUrl}/api/worlds/${target}/branches/main/revisions/1/thumbnail`;
    const post = (body: string, type: string) => fetch(url, { method: "POST", headers: { authorization: `Bearer ${owner.token}`, "content-type": type }, body });
    const r415 = [
      await post(b64(png(64)), "image/png"),
      await post(JSON.stringify({ mime: "image/png", data: b64(png(64)) }), "text/plain"),
      await post("--x\r\nContent-Disposition: form-data; name=\"f\"\r\n\r\nabc\r\n--x--", "multipart/form-data; boundary=x"),
    ];
    for (const r of r415) {
      expect(r.status).toBe(415);
      expect(((await r.json()) as any).error.code).toBe("unsupportedMediaType");
    }
    const cases: Array<[string, Record<string, unknown>]> = [
      ["png declared, jpeg bytes", { mime: "image/png", data: b64(jpeg()) }],
      ["png declared, webp bytes", { mime: "image/png", data: b64(webp()) }],
      ["webp declared, png bytes", { mime: "image/webp", data: b64(png(64)) }],
      ["png declared, GLB bytes", { mime: "image/png", data: b64(modelBytes) }],
      ["png declared, html bytes", { mime: "image/png", data: b64(new TextEncoder().encode("<html><script>alert(1)</script></html>")) }],
      ["svg mime", { mime: "image/svg+xml", data: b64(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>")) }],
      ["gif mime", { mime: "image/gif", data: b64(new Uint8Array([...Buffer.from("GIF89a"), ...new Array(20).fill(0)])) }],
      ["not base64", { mime: "image/png", data: "!!!!not-base64!!!!" }],
      ["extra key", { mime: "image/png", data: b64(png(64)), path: "../../x.png" }],
    ];
    for (const [label, body] of cases) {
      const r = await as(s.baseUrl, owner).post(`/api/worlds/${target}/branches/main/revisions/1/thumbnail`, body);
      expect([r.status, r.body.error?.code], label).toEqual([400, "invalidRequest"]);
    }
    expect(await fingerprint(target)).toEqual(before);
    // Controls: real PNG and WebP are accepted, and served back with a sniffed type + nosniff.
    for (const [mime, bytes] of [["image/png", png(64)], ["image/webp", webp()]] as const) {
      const ok = await as(s.baseUrl, owner).post(`/api/worlds/${target}/branches/main/revisions/1/thumbnail`, { mime, data: b64(bytes) });
      expect(ok.status, mime).toBe(201);
      const got = await fetch(`${s.baseUrl}/api/worlds/${target}/branches/main/revisions/1/thumbnail`, { headers: { authorization: `Bearer ${owner.token}` } });
      expect(got.headers.get("content-type")).toBe(mime);
      expect(got.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  // ------------------------------------------------------------------------------------------ 4.g
  it("4.g a GLB that fails validation is rejected (validator + storage magic check); nothing is committed or written", async () => {
    const good = cubeGlb("valid");
    expect(validateGlb(good).ok).toBe(true);
    const truncated = good.subarray(0, good.byteLength - 16);
    const badMagic = new Uint8Array(good);
    badMagic[0] = 0x58;
    const junkJson = new Uint8Array(good);
    junkJson[22] = 0x00; // inside the JSON chunk
    const external = buildGlb({ asset: { version: "2.0" }, buffers: [{ byteLength: 4, uri: "https://evil.test/payload.bin" }], images: [{ uri: "file:///etc/passwd" }] });
    const lies = new Uint8Array(good);
    new DataView(lies.buffer).setUint32(8, good.byteLength * 4, true); // header length lies
    for (const [label, b] of [["truncated", truncated], ["bad magic", badMagic], ["junk JSON chunk", junkJson], ["external uris", external], ["length lies", lies], ["tiny", new Uint8Array([1, 2, 3])]] as const) {
      const rep = validateGlb(b);
      expect(rep.ok, label).toBe(false);
      expect(rep.errors.length, label).toBeGreaterThan(0);
    }
    // Storage: bytes that are not glTF cannot be stored as a model, even by the trusted commit seam.
    const target = await newWorld(owner, "GLB target");
    const before = await fingerprint(target);
    for (const [label, bytes] of [["html as model", new TextEncoder().encode("<html>not a model</html>")], ["bad magic as model", badMagic]] as const) {
      const hash = contentHash(bytes);
      const r = await commitAs(target, owner.userId, [{ op: "add", entity: { ...box("bad", [-80, 10, -80]), assets: { model: hash } } }], [{ kind: "model", bytes, expectedHash: hash }]);
      expect(r.status, `${label}: ${JSON.stringify(r)}`).toBe("invalid");
      expect(r.errors[0], label).toMatchObject({ code: "typeMismatch", field: "assets" });
      expect(listFiles(path.join(s.diskRoot, await diskIdOf(target))).some((f) => f.includes(hash.slice(7))), label).toBe(false);
    }
    // And a model hash that is not stored anywhere is a missing reference.
    const ghost = await commitAs(target, owner.userId, [{ op: "add", entity: { ...box("ghost", [-80, 10, -80]), assets: { model: `sha256:${"d".repeat(64)}` } } }]);
    expect(ghost.status).toBe("invalid");
    expect(ghost.errors[0]).toMatchObject({ code: "missingReference" });
    expect(await fingerprint(target)).toEqual(before);
  });

  // ------------------------------------------------------------------------------------------ 4.h
  it("4.h oversized uploads (thumbnail bytes, request bodies) and cover references are refused; nothing stored", async () => {
    const target = await newWorld(owner, "Size target");
    const before = await fingerprint(target);
    const url = `/api/worlds/${target}/branches/main/revisions/1/thumbnail`;
    // 256 KiB + 1 decoded (fits the 400 kB route body): 413 from the route's own check.
    const over = await as(s.baseUrl, owner).post(url, { mime: "image/png", data: b64(png(256 * 1024 + 1)) });
    expect([over.status, over.body.error?.code]).toEqual([413, "payloadTooLarge"]);
    // Base64 longer than the schema allows but under the body limit: 400.
    const longStr = await as(s.baseUrl, owner).post(url, { mime: "image/png", data: "A".repeat(360_004) });
    expect([longStr.status, longStr.body.error?.code]).toEqual([400, "invalidRequest"]);
    // Body over the route's 400 kB limit: 413 before parsing.
    const huge = await as(s.baseUrl, owner).post(url, { mime: "image/png", data: "A".repeat(450_000) });
    expect([huge.status, huge.body.error?.code]).toEqual([413, "payloadTooLarge"]);
    // Every other JSON route keeps the 32 kB API body limit (e.g. an import or publish body).
    const bigImport = await as(s.baseUrl, owner).post(`/api/worlds/${target}/import`, { ...importBody({ worldId: srcId, revision: srcRev() }), pad: "x".repeat(40_000) });
    expect([bigImport.status, bigImport.body.error?.code]).toEqual([413, "payloadTooLarge"]);
    const bigPublish = await as(s.baseUrl, owner).post(`/api/worlds/${target}/releases`, { title: "x", visibility: "public", description: "y".repeat(40_000) });
    expect([bigPublish.status, bigPublish.body.error?.code]).toEqual([413, "payloadTooLarge"]);
    expect(await fingerprint(target)).toEqual(before);

    // Covers / save thumbnails must be preview blobs of THIS world: unknown hash, another world's
    // preview and this world's own non-preview blob (a model) are all refused.
    const otherThumb = await as(s.baseUrl, owner).post(`/api/worlds/${srcId}/branches/main/revisions/1/thumbnail`, { mime: "image/png", data: b64(png(300)) });
    expect(otherThumb.status).toBe(201);
    const releasesBefore = (await s.db.query(`SELECT count(*)::int AS n FROM releases WHERE world_id = $1`, [target])).rows[0]!.n;
    for (const [label, thumb] of [["unknown", `sha256:${"c".repeat(64)}`], ["another world's preview", otherThumb.body.hash]] as const) {
      const pub = await as(s.baseUrl, owner).post(`/api/worlds/${target}/releases`, { title: "Cover test", visibility: "public", thumbnail: thumb });
      expect([pub.status, pub.body.error?.code], label).toEqual([400, "invalidRequest"]);
      const save = await as(s.baseUrl, owner).post(`/api/worlds/${target}/saves`, { label: "s", thumbnail: thumb });
      expect([save.status, save.body.error?.code], label).toEqual([400, "invalidRequest"]);
    }
    const modelAsCover = await as(s.baseUrl, owner).post(`/api/worlds/${srcId}/releases`, { title: "Cover test", visibility: "public", thumbnail: modelHash });
    expect([modelAsCover.status, modelAsCover.body.error?.code]).toEqual([400, "invalidRequest"]);
    expect((await s.db.query(`SELECT count(*)::int AS n FROM releases WHERE world_id = $1`, [target])).rows[0]!.n).toBe(releasesBefore);
    expect(await fingerprint(target)).toEqual(before);
  });
});
