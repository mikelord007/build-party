/**
 * Provider-agnostic StorageProvider contract (vitest). Called once per implementation:
 * local always (contract.local.test.ts), Archil only with ARCHIL_CONTRACT_LIVE=1 (contract.live.test.ts).
 * Capability flags decide which history checks apply; unsupported calls must throw Unsupported.
 */
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isStorageError, recordOperations, type DiskRecord, type DiskRef, type StorageProvider } from "../src/index.js";

export interface ContractTarget {
  provider: StorageProvider;
  /** Disk name prefix (live: `bp-test-`). */
  prefix: string;
  cleanup?: () => Promise<void>;
  /** Collects per-op timings for the report. */
  timings?: Map<string, number[]>;
}

const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const text = (b: Uint8Array) => new TextDecoder().decode(b);

export function defineStorageContract(label: string, make: () => Promise<ContractTarget>, opts: { timeoutMs?: number } = {}): void {
  const timeout = opts.timeoutMs ?? 30_000;

  describe(`StorageProvider contract: ${label}`, () => {
    let t: ContractTarget;
    let p: StorageProvider;
    let disk: DiskRecord;
    let root: DiskRef;
    let stopRec: (() => void) | undefined;
    const run = randomBytes(3).toString("hex");

    beforeAll(async () => {
      t = await make();
      p = t.provider;
      const rec = recordOperations(p.log, 10_000);
      stopRec = () => {
        rec.stop();
        for (const e of rec.events) {
          const arr = t.timings?.get(e.op) ?? [];
          arr.push(e.ms);
          t.timings?.set(e.op, arr);
        }
      };
      disk = await p.createDisk(`${t.prefix}contract-${run}`);
      root = { diskId: disk.diskId };
    }, timeout * 4);

    afterAll(async () => {
      stopRec?.();
      if (disk) await p.deleteDisk(disk.diskId).catch(() => undefined);
      await t?.cleanup?.();
    }, timeout * 4);

    it("declares the platform's hard limits", () => {
      expect(p.capabilities.mergeBranch).toBe(false);
      expect(p.capabilities.checkpointDelete).toBe(false);
      expect(p.capabilities.branchDelete).toBe(false);
      expect(p.capabilities.mountBranch).toBe(false);
      expect(p.capabilities.branchIsSecurityBoundary).toBe(false);
      expect(p.capabilities.provider).toBe(p.provider);
      expect(disk.provider).toBe(p.provider);
    });

    it("records the disk and reattaches by id; refuses a duplicate name", { timeout: timeout * 2 }, async () => {
      expect(disk.diskId).toBeTruthy();
      expect(disk.region).toBeTruthy();
      expect(Number.isNaN(Date.parse(disk.createdAt))).toBe(false);
      const again = await p.getDisk(disk.diskId);
      expect(again.diskId).toBe(disk.diskId);
      expect(again.name).toBe(disk.name);
      const listed = await p.listDisks(`${t.prefix}contract-${run}`);
      expect(listed.map((d) => d.diskId)).toContain(disk.diskId);
      await expect(p.createDisk(disk.name)).rejects.toMatchObject({ code: "AlreadyExists" });
    });

    it("writes, reads, stats and checks existence", { timeout }, async () => {
      const body = JSON.stringify({ scene: "lobby", v: 1 });
      const w = await p.write(root, "scenes/lobby/scene.json", body);
      expect(w.size).toBe(Buffer.byteLength(body));
      expect(w.durability).toBe(p.capabilities.durability);
      expect(text(await p.read(root, "scenes/lobby/scene.json"))).toBe(body);
      const st = await p.stat(root, "scenes/lobby/scene.json");
      expect(st?.size).toBe(Buffer.byteLength(body));
      expect(await p.exists(root, "scenes/lobby/scene.json")).toBe(true);
    });

    it("missing keys: stat null, exists false, read NotFound", { timeout }, async () => {
      expect(await p.stat(root, "nope/missing.json")).toBeNull();
      expect(await p.exists(root, "nope/missing.json")).toBe(false);
      await expect(p.read(root, "nope/missing.json")).rejects.toMatchObject({ code: "NotFound" });
    });

    it("rejects unsafe keys before touching the provider", { timeout }, async () => {
      for (const bad of ["../escape", "/abs/path", "a//b", "a/./b", "a/../b", "a\\b", "", "C:/x", "a\0b", "x/..", "a:b"]) {
        await expect(p.write(root, bad, "x"), `key ${JSON.stringify(bad)}`).rejects.toMatchObject({ code: "Invalid" });
      }
    });

    it("enforces maxBytes on read", { timeout }, async () => {
      await p.write(root, "big/blob.bin", new Uint8Array(2048));
      await expect(p.read(root, "big/blob.bin", { maxBytes: 100 })).rejects.toMatchObject({ code: "LimitExceeded" });
    });

    it("lists recursively and one level at a time (no directory markers)", { timeout }, async () => {
      await p.write(root, "models/a.glb", new Uint8Array([1, 2, 3]));
      await p.write(root, "models/sub/b.glb", new Uint8Array([4]));
      const flat = await p.list(root, "models/", { recursive: true });
      expect(flat.objects.map((o) => o.key).sort()).toEqual(["models/a.glb", "models/sub/b.glb"]);
      const level = await p.list(root, "models/");
      expect(level.objects.map((o) => o.key)).toEqual(["models/a.glb"]);
      expect(level.prefixes).toEqual(["models/sub/"]);
    });

    it("replaces atomically without leaving temp objects visible", { timeout: timeout * 2 }, async () => {
      await p.writeAtomic(root, "scenes/lobby/manifest.json", "v1");
      await p.writeAtomic(root, "scenes/lobby/manifest.json", "v2");
      expect(text(await p.read(root, "scenes/lobby/manifest.json"))).toBe("v2");
      const all = await p.list(root, "", { recursive: true });
      expect(all.objects.some((o) => o.key.startsWith(".tmp/") || o.key.endsWith(".part") || o.key.endsWith("/"))).toBe(false);
    });

    it("create-only writes refuse to overwrite", { timeout }, async () => {
      if (!p.capabilities.conditionalCreate) {
        await expect(p.write(root, "once.txt", "a", { ifAbsent: true })).rejects.toMatchObject({ code: "Unsupported" });
        return;
      }
      await p.write(root, "once.txt", "first", { ifAbsent: true });
      await expect(p.write(root, "once.txt", "second", { ifAbsent: true })).rejects.toMatchObject({ code: "AlreadyExists" });
      expect(text(await p.read(root, "once.txt"))).toBe("first");
    });

    it("deletes idempotently", { timeout }, async () => {
      await p.write(root, "trash/x.txt", "x");
      await p.delete(root, "trash/x.txt");
      await p.delete(root, "trash/x.txt");
      expect(await p.stat(root, "trash/x.txt")).toBeNull();
    });

    it("flushes and verifies sha256 (hex or sha256: form)", { timeout }, async () => {
      const f = await p.flush(root);
      expect(["committed", "noop-already-committed"]).toContain(f.kind);
      await p.write(root, "h/one.txt", "hash me");
      expect((await p.verify(root, "h/one.txt", sha("hash me"))).ok).toBe(true);
      expect((await p.verify(root, "h/one.txt", `sha256:${sha("hash me")}`)).ok).toBe(true);
      const bad = await p.verify(root, "h/one.txt", sha("other"));
      expect(bad.ok).toBe(false);
      expect(bad.actual).toBe(`sha256:${sha("hash me")}`);
      expect((await p.verify(root, "h/missing.txt", sha("x"))).missing).toBe(true);
    });

    it("emits an operation event for every call", { timeout }, async () => {
      const rec = recordOperations(p.log);
      await p.stat(root, "h/one.txt");
      await p.read(root, "nope/missing.json").catch(() => undefined);
      rec.stop();
      const stat = rec.events.find((e) => e.op === "storage.stat");
      expect(stat).toMatchObject({ ok: true, provider: p.provider });
      expect(stat!.target).toContain("h/one.txt");
      expect(stat!.target).not.toContain(disk.diskId); // sanitised id
      expect(rec.events.find((e) => e.op === "storage.read")).toMatchObject({ ok: false, error: "NotFound" });
    });

    it("honours AbortSignal", { timeout }, async () => {
      const ac = new AbortController();
      ac.abort();
      await expect(p.read(root, "h/one.txt", { signal: ac.signal })).rejects.toMatchObject({ code: "Aborted" });
    });

    describe("history", () => {
      const c1 = `c1-${run}`;
      const b1 = `b1-${run}`;

      it("listCheckpoints follows its capability flag", { timeout }, async () => {
        if (!p.capabilities.listCheckpoints) await expect(p.listCheckpoints(root)).rejects.toSatisfy((e: unknown) => isStorageError(e, "Unsupported"));
        else expect(Array.isArray(await p.listCheckpoints(root))).toBe(true);
      });

      it("keeps a checkpoint immutable while the disk moves on", { timeout: timeout * 6 }, async (ctx) => {
        if (!p.capabilities.checkpoints) return ctx.skip();
        await p.writeAtomic(root, "scenes/lobby/scene.json", '{"v":1}');
        await p.flush(root);
        const cp = await p.createCheckpoint(root, c1);
        expect(cp.name).toBe(c1);
        expect(cp.timings?.totalMs).toBeGreaterThanOrEqual(0);
        await p.writeAtomic(root, "scenes/lobby/scene.json", '{"v":2}');
        expect(text(await p.read(root, "scenes/lobby/scene.json"))).toBe('{"v":2}');
        expect(text(await p.readAtCheckpoint(root, c1, "scenes/lobby/scene.json"))).toBe('{"v":1}');
        if (p.capabilities.listCheckpoints) expect((await p.listCheckpoints(root)).map((c) => c.name)).toContain(c1);
      });

      it("branches from a checkpoint without touching the parent", { timeout: timeout * 6 }, async (ctx) => {
        if (!p.capabilities.checkpoints || !p.capabilities.branches) return ctx.skip();
        const parentHash = sha(await p.read(root, "scenes/lobby/scene.json"));
        const b = await p.createBranch(disk.diskId, b1, { fromCheckpoint: c1 });
        expect(b.ref.branch).toBe(b1);
        expect(b.fromCheckpoint).toBe(c1);
        expect(b.fromBranch).toBeUndefined();
        expect(text(await p.read(b.ref, "scenes/lobby/scene.json"))).toBe('{"v":1}');
        await p.writeAtomic(b.ref, "scenes/lobby/scene.json", '{"v":"branch"}');
        expect(text(await p.read(b.ref, "scenes/lobby/scene.json"))).toBe('{"v":"branch"}');
        expect(sha(await p.read(root, "scenes/lobby/scene.json"))).toBe(parentHash);
        expect(text(await p.readAtCheckpoint(root, c1, "scenes/lobby/scene.json"))).toBe('{"v":1}');
        await expect(p.createBranch(disk.diskId, b1, { fromCheckpoint: c1 })).rejects.toMatchObject({ code: "AlreadyExists" });
      });

      it("supports nested branches with recorded lineage", { timeout: timeout * 6 }, async (ctx) => {
        if (!p.capabilities.nestedBranches || !p.capabilities.checkpoints) return ctx.skip();
        const bref = { diskId: disk.diskId, branch: b1 };
        await p.createCheckpoint(bref, `c2-${run}`);
        const b2 = await p.createBranch(disk.diskId, `b2-${run}`, { fromCheckpoint: `c2-${run}`, fromBranch: b1 });
        expect(b2.fromBranch).toBe(b1);
        expect(text(await p.read(b2.ref, "scenes/lobby/scene.json"))).toBe('{"v":"branch"}');
        const all = await p.listBranches(disk.diskId);
        const got = all.find((x) => x.ref.branch === `b2-${run}`);
        expect(got?.fromCheckpoint).toBe(`c2-${run}`);
        expect(got?.fromBranch).toBe(b1);
      });

      it("refuses a branch from a missing checkpoint", { timeout: timeout * 2 }, async (ctx) => {
        if (!p.capabilities.branches) return ctx.skip();
        await expect(p.createBranch(disk.diskId, `b3-${run}`, { fromCheckpoint: `nope-${run}` })).rejects.toSatisfy(
          (e: unknown) => isStorageError(e, "NotFound") || isStorageError(e, "Conflict"),
        );
      });
    });
  });
}
