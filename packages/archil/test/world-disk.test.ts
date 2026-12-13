import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "@buildparty/protocol";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { LocalStorageProvider, MissingDependenciesError, WorldDisk, contentHash, type DiskRecord } from "../src/index.js";
import { glb, ktx2, ogg, png, release, seedRevision, webp, worldIndex } from "./fixtures/world.js";

const text = (b: Uint8Array) => new TextDecoder().decode(b);
const hex = (h: string) => h.slice(7);

let base: string;
let storage: LocalStorageProvider;
let rec: DiskRecord;
let disk: WorldDisk;

beforeEach(async () => {
  base ??= await mkdtemp(join(tmpdir(), "bp-archil-world-"));
  storage = new LocalStorageProvider({ root: join(base, ".data", "disks") });
  rec = await storage.createDisk(`bp-test-${Math.random().toString(16).slice(2, 10)}`);
  disk = new WorldDisk(storage, { diskId: rec.diskId });
});
afterAll(async () => {
  if (base) await rm(base, { recursive: true, force: true });
});

describe("blobs", () => {
  it("lays out every kind under its directory with the right extension", async () => {
    const cases = [
      ["object", JSON.stringify({ a: 1 }), "objects", "json"],
      ["terrain", new Uint8Array([9, 9]), "terrain", "bin"],
      ["model", glb("m"), "models", "glb"],
      ["texture", ktx2("t"), "textures", "ktx2"],
      ["audio", ogg("a"), "audio", "ogg"],
      ["animation", glb("anim"), "animations", "glb"],
      ["behaviour", JSON.stringify({ b: 1 }), "behaviours", "json"],
      ["recipe", JSON.stringify({ r: 1 }), "recipes", "json"],
      ["preview", png("p"), "previews", "png"],
      ["preview", webp("w"), "previews", "webp"],
    ] as const;
    for (const [kind, data, dir, ext] of cases) {
      const r = await disk.putBlob(kind, data);
      expect(r.key).toBe(`${dir}/${hex(r.hash)}.${ext}`);
      expect(await storage.exists(disk.ref, r.key)).toBe(true);
      expect(r.hash).toBe(contentHash(typeof data === "string" ? new TextEncoder().encode(data) : data));
    }
  });

  it("is idempotent and verifies on read", async () => {
    const a = await disk.putBlob("model", glb("same"));
    const b = await disk.putBlob("model", glb("same"));
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.hash).toBe(a.hash);
    const [r1, r2] = await Promise.all([disk.putBlob("recipe", "{\"race\":1}"), disk.putBlob("recipe", "{\"race\":1}")]);
    expect(r1.hash).toBe(r2.hash);
    expect(text(await disk.getBlob(a.hash, "model")).startsWith("glTF")).toBe(true);
    expect(await disk.hasBlob(a.hash)).toBe(true);
    expect(await disk.hasBlob(a.hash, "texture")).toBe(false);
  });

  it("enforces magic bytes, JSON-ness, MIME and size limits", async () => {
    await expect(disk.putBlob("model", new Uint8Array([1, 2, 3]))).rejects.toMatchObject({ code: "Invalid" });
    await expect(disk.putBlob("texture", png("x"))).rejects.toMatchObject({ code: "Invalid" });
    await expect(disk.putBlob("object", "not json")).rejects.toMatchObject({ code: "Invalid" });
    await expect(disk.putBlob("preview", png("x"), { mime: "image/webp" })).rejects.toMatchObject({ code: "Invalid" });
    await expect(disk.putBlob("terrain", new Uint8Array())).rejects.toMatchObject({ code: "Invalid" });
    const small = new WorldDisk(storage, disk.ref, { limits: { terrain: 4 } });
    await expect(small.putBlob("terrain", new Uint8Array(5))).rejects.toMatchObject({ code: "LimitExceeded" });
  });

  it("serves hot blobs from a bounded, verified cache", async () => {
    const d = new WorldDisk(storage, disk.ref, { cache: { maxBytes: 64, maxEntryBytes: 32 } });
    const small = await d.putBlob("recipe", "{\"x\":1}");
    const big = await d.putBlob("terrain", new Uint8Array(40));
    const fresh = new WorldDisk(storage, disk.ref, { cache: { maxBytes: 64, maxEntryBytes: 32 } });
    await fresh.getBlob(small.hash);
    await fresh.getBlob(small.hash);
    await fresh.getBlob(big.hash);
    expect(fresh.cache!.hits).toBe(1);
    expect(fresh.cache!.size.bytes).toBeLessThanOrEqual(64);
  });

  it("detects a corrupted blob on read", async () => {
    const r = await disk.putBlob("recipe", "{\"good\":true}");
    await storage.write(disk.ref, r.key, "{\"evil\":true}");
    const noCache = new WorldDisk(storage, disk.ref, { cache: false });
    await expect(noCache.getBlob(r.hash)).rejects.toMatchObject({ code: "Integrity" });
  });
});

describe("revisions", () => {
  it("writes manifest + operations under revisions/<id>/ and returns the manifest hash", async () => {
    await disk.writeWorldIndex(worldIndex());
    const { manifest, operations } = await seedRevision(disk, "rev_1", 1, null);
    const r = await disk.writeRevision(manifest, operations);
    expect(r.manifestKey).toBe("revisions/rev_1/manifest.json");
    expect(r.created).toBe(true);
    expect(r.indexUpdated).toBe(true);
    expect(contentHash(await storage.read(disk.ref, r.manifestKey))).toBe(r.manifestHash);
    expect(await storage.exists(disk.ref, "revisions/rev_1/operations.json")).toBe(true);
    const back = await disk.readRevision("rev_1");
    expect(back.manifestHash).toBe(r.manifestHash);
    expect(back.manifest.checksums["operations.json"]).toBe(r.operationsHash);
    expect(await disk.listRevisions()).toEqual(["rev_1"]);
    expect((await disk.readWorldIndex()).branches[0]!.head).toEqual({ revision: 1, revisionId: "rev_1" });
  });

  it("is idempotent for identical content and refuses different content", async () => {
    const { manifest, operations } = await seedRevision(disk, "rev_1", 1, null);
    const a = await disk.writeRevision(manifest, operations);
    const b = await disk.writeRevision(manifest, operations);
    expect(b.created).toBe(false);
    expect(b.manifestHash).toBe(a.manifestHash);
    await expect(disk.writeRevision({ ...manifest, generatorSeeds: { terrain: 7 } }, operations)).rejects.toMatchObject({ code: "Conflict" });
  });

  it("refuses a manifest whose dependency is missing, writing nothing", async () => {
    const { manifest, operations, blobs } = await seedRevision(disk, "rev_1", 1, null);
    await storage.delete(disk.ref, blobs.texture.key);
    const err = await disk.writeRevision(manifest, operations).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MissingDependenciesError);
    expect((err as MissingDependenciesError).missing).toEqual([blobs.texture.hash]);
    expect(await storage.exists(disk.ref, "revisions/rev_1/manifest.json")).toBe(false);
    expect(await storage.exists(disk.ref, "revisions/rev_1/operations.json")).toBe(false);
  });

  it("refuses schema-invalid input", async () => {
    const { manifest, operations } = await seedRevision(disk, "rev_1", 1, null);
    await expect(disk.writeRevision({ ...manifest, secretPrompt: "x" }, operations)).rejects.toMatchObject({ code: "Invalid" });
    await expect(disk.writeRevision(manifest, { ...operations, toRevision: 9 })).rejects.toMatchObject({ code: "Invalid" });
    await expect(disk.writeRevision({ ...manifest, revisionId: "../evil" }, operations)).rejects.toMatchObject({ code: "Invalid" });
  });

  it("crash between blob write and manifest write leaves a consistent disk; findOrphans reports the stray blob", async () => {
    await disk.writeWorldIndex(worldIndex());
    const r1 = await seedRevision(disk, "rev_1", 1, null);
    await disk.writeRevision(r1.manifest, r1.operations);
    // Revision 2: blobs land, operations.json lands, then the process dies before manifest.json.
    const r2 = await seedRevision(disk, "rev_2", 2, "rev_1");
    await storage.writeAtomic(disk.ref, "revisions/rev_2/operations.json", canonicalJson(r2.operations));
    expect(await disk.listRevisions()).toEqual(["rev_1"]);
    expect((await disk.readWorldIndex()).branches[0]!.head.revisionId).toBe("rev_1");
    expect((await disk.verifyRevision("rev_1")).ok).toBe(true);
    const orphans = await disk.findOrphans();
    const orphanHashes = orphans.map((o) => o.hash).sort();
    const stray = [r2.blobs.entities.hash, r2.blobs.heights.hash, r2.blobs.texture.hash, r2.blobs.model.hash].sort();
    expect(orphanHashes).toEqual(stray);
    expect(await storage.exists(disk.ref, r2.blobs.model.key)).toBe(true); // report only: nothing deleted
    // Retrying the commit after restart is idempotent over the half-written revision directory.
    const retry = await disk.writeRevision(r2.manifest, r2.operations);
    expect(retry.created).toBe(true);
    expect((await disk.readWorldIndex()).branches[0]!.head.revisionId).toBe("rev_2");
    expect(await disk.findOrphans()).toEqual([]);
  });

  it("rebuildIndex recovers heads after a crash between manifest and world.json", async () => {
    await disk.writeWorldIndex(worldIndex());
    for (const [id, n, parent] of [["rev_1", 1, null], ["rev_2", 2, "rev_1"], ["rev_3", 3, "rev_2"]] as const) {
      const r = await seedRevision(disk, id, n, parent);
      await disk.writeRevision(r.manifest, r.operations, { updateIndex: false });
    }
    expect((await disk.readWorldIndex()).branches[0]!.head.revision).toBe(0);
    // A corrupt revision directory must be skipped, not trusted.
    await storage.write(disk.ref, "revisions/rev_9/manifest.json", "{broken");
    const rebuilt = await disk.rebuildIndex();
    expect(rebuilt.index.branches.find((b) => b.branchId === "main")!.head).toEqual({ revision: 3, revisionId: "rev_3" });
    expect(rebuilt.skipped.map((s) => s.revisionId)).toEqual(["rev_9"]);
    // world.json lost entirely: rebuild from base fields.
    await storage.delete(disk.ref, "world.json");
    const { branches: _b, ...baseFields } = worldIndex() as Record<string, unknown>;
    const again = await disk.rebuildIndex(baseFields as never);
    expect(again.index.branches[0]!.head.revisionId).toBe("rev_3");
  });

  it("verifyRevision detects corruption of the manifest's dependencies and sibling files", async () => {
    const r = await seedRevision(disk, "rev_1", 1, null);
    await disk.writeRevision(r.manifest, r.operations);
    expect((await disk.verifyRevision("rev_1")).ok).toBe(true);
    // (Corrupt the terrain blob: on Windows, shell handlers may hold fresh .glb files open for seconds.)
    await storage.write(disk.ref, r.blobs.heights.key, new Uint8Array([6, 6, 6]));
    await storage.write(disk.ref, "revisions/rev_1/operations.json", "{}");
    const rep = await disk.verifyRevision("rev_1");
    expect(rep.ok).toBe(false);
    const bad = rep.files.filter((f) => !f.ok).map((f) => f.key).sort();
    expect(bad).toEqual([r.blobs.heights.key, "revisions/rev_1/operations.json"].sort());
    await storage.delete(disk.ref, r.blobs.texture.key);
    expect((await disk.verifyRevision("rev_1")).files.some((f) => f.missing)).toBe(true);
  });
});

describe("releases", () => {
  it("exports only files reachable from the manifest and copies them to a new disk", async () => {
    const r = await seedRevision(disk, "rev_1", 1, null);
    await disk.writeRevision(r.manifest, r.operations);
    const thumb = await disk.putBlob("preview", png("thumb"));
    await disk.writeRelease(release("rev_1", 1, thumb.hash));
    // Private material living on the same disk.
    await storage.write(disk.ref, "chat/log.json", "{\"prompt\":\"secret\"}");
    await storage.write(disk.ref, "notes/private.md", "private");
    await storage.write(disk.ref, "drafts/d1.json", "{}");
    await storage.write(disk.ref, "logs/worker.log", "log");
    await disk.putBlob("recipe", "{\"draft\":true}"); // unreferenced blob

    const files = await disk.exportRelease("rev_1", { releaseId: "rel_1" });
    const keys = files.map((f) => f.key);
    expect(keys).toContain("revisions/rev_1/manifest.json");
    expect(keys).toContain("releases/rel_1/manifest.json");
    expect(keys).toContain(thumb.key);
    expect(keys).toContain(r.blobs.model.key);
    expect(keys).toContain(r.blobs.texture.key);
    for (const k of keys) expect(k).not.toMatch(/^(chat|notes|drafts|logs|saves)\/|operations\.json$|^recipes\//);
    expect(new Set(keys).size).toBe(keys.length);

    const other = await storage.createDisk(`bp-test-remix-${Math.random().toString(16).slice(2, 8)}`);
    const target = new WorldDisk(storage, { diskId: other.diskId });
    const copy = await disk.copyReleaseTo(target, "rev_1", { releaseId: "rel_1" });
    expect(copy.copied.sort()).toEqual(keys.sort());
    expect((await target.verifyRevision("rev_1")).files.filter((f) => !f.ok).map((f) => f.key)).toEqual(["revisions/rev_1/operations.json"]);
    const all = (await storage.list(target.ref, "", { recursive: true })).objects.map((o) => o.key);
    expect(all.sort()).toEqual(keys.sort());
    const again = await disk.copyReleaseTo(target, "rev_1", { releaseId: "rel_1" });
    expect(again.copied).toEqual([]);
    await expect(disk.copyReleaseTo(disk, "rev_1")).rejects.toMatchObject({ code: "Invalid" });
  });
});

describe("saves and branches", () => {
  it("branch from a save's checkpoint has lineage, is verified, and leaves the parent unchanged", async () => {
    await disk.writeWorldIndex(worldIndex());
    const r = await seedRevision(disk, "rev_1", 1, null);
    await disk.writeRevision(r.manifest, r.operations);
    const save = await disk.createSave({ checkpointId: "cp_1", name: "Before the castle", revisionId: "rev_1", createdBy: "usr_owner", createdVia: "manual" });
    expect(save.checkpoint.revisionId).toBe("rev_1");
    expect(save.provider).toMatchObject({ provider: "local", checkpointName: "cp_1", branch: null });
    expect((await disk.listSaves()).map((s) => s.checkpoint.checkpointId)).toEqual(["cp_1"]);
    await expect(disk.createSave({ checkpointId: "cp_1", name: "dup", revisionId: "rev_1", createdBy: "usr_owner", createdVia: "manual" })).rejects.toMatchObject({ code: "AlreadyExists" });

    // Parent moves on after the save.
    const r2 = await seedRevision(disk, "rev_2", 2, "rev_1");
    await disk.writeRevision(r2.manifest, r2.operations);
    const parentWorld = await storage.read(disk.ref, "world.json");
    const parentManifest = await storage.read(disk.ref, "revisions/rev_1/manifest.json");

    const { branch, disk: b, marker } = await disk.branchFromSave("cp_1", "try-castle");
    expect(branch).toMatchObject({ fromCheckpoint: "cp_1", ref: { branch: "try-castle" } });
    expect(marker).toMatchObject({ branch: "try-castle", revisionId: "rev_1", manifestHash: save.manifestHash });
    expect(await b.listRevisions()).toEqual(["rev_1"]); // the exact saved state, not the parent's head
    await b.putBlob("model", glb("branch-only"));
    await storage.write(b.ref, "world.json", "{}");

    expect(Buffer.compare(Buffer.from(await storage.read(disk.ref, "world.json")), Buffer.from(parentWorld))).toBe(0);
    expect(Buffer.compare(Buffer.from(await storage.read(disk.ref, "revisions/rev_1/manifest.json")), Buffer.from(parentManifest))).toBe(0);
    expect(await disk.readBranchMarker()).toBeNull();
    expect((await b.readBranchMarker())?.branch).toBe("try-castle");
    expect(await disk.hasBlob(contentHash(glb("branch-only")))).toBe(false);
    await expect(disk.branchFromSave("cp_1", "try-castle")).rejects.toMatchObject({ code: "AlreadyExists" });
  });
});

describe("local storage confinement", () => {
  it("rejects traversal keys and symlink escapes", async (ctx) => {
    for (const bad of ["../x", "a/../../x", "/etc/passwd", "C:/Windows/x", "a\\..\\b", "a\0"]) {
      await expect(storage.read(disk.ref, bad), bad).rejects.toMatchObject({ code: "Invalid" });
    }
    await expect(storage.read({ diskId: "../../etc" }, "x")).rejects.toMatchObject({ code: "Invalid" });
    await expect(storage.read({ diskId: rec.diskId, branch: "../x" }, "x")).rejects.toMatchObject({ code: "Invalid" });
    const outside = join(base, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "secret.txt"), "secret");
    const filesDir = join(storage.root, rec.diskId, "@root", "files");
    try {
      await symlink(outside, join(filesDir, "escape"), "junction");
    } catch {
      return ctx.skip();
    }
    await expect(storage.read(disk.ref, "escape/secret.txt")).rejects.toMatchObject({ code: "Forbidden" });
    await expect(storage.write(disk.ref, "escape/new.txt", "x")).rejects.toMatchObject({ code: "Forbidden" });
  });
});
