/**
 * Provider-agnostic StorageProvider contract suite (node:test).
 *
 * `defineStorageContract` is called once per implementation: LOCAL always
 * (contract/local.test.ts), Archil only when credentials are present
 * (contract/archil.test.ts). The assertions are identical; capability flags
 * decide which history tests apply.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { StorageProvider, WorldRef } from "./types.ts";

export interface ContractTarget {
  provider: StorageProvider;
  /** Called once after the suite (delete sandboxes, temp dirs, ...). */
  cleanup?: () => Promise<void>;
}

const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const text = (b: Uint8Array) => new TextDecoder().decode(b);

export function defineStorageContract(label: string, make: () => Promise<ContractTarget>, opts?: { timeoutMs?: number }): void {
  const timeout = opts?.timeoutMs ?? 30_000;

  describe(`StorageProvider contract: ${label}`, { timeout: timeout * 20 }, () => {
    let target: ContractTarget;
    let p: StorageProvider;
    let world: WorldRef;
    const run = randomBytes(3).toString("hex");

    before(async () => {
      target = await make();
      p = target.provider;
      world = await p.createWorld(`bp-contract-${run}`);
    });

    after(async () => {
      if (world) await p.deleteWorld(world).catch(() => undefined);
      await target?.cleanup?.();
    });

    it("declares that branches never merge and history cannot be deleted", () => {
      assert.equal(p.capabilities.mergeBranch, false);
      assert.equal(p.capabilities.deleteCheckpointOrBranch, false);
    });

    it("reattaches to a world by id", { timeout }, async () => {
      const again = await p.getWorld(world.diskId);
      assert.equal(again.diskId, world.diskId);
      assert.equal(again.name, world.name);
    });

    it("writes, reads and stats an object", { timeout }, async () => {
      const body = JSON.stringify({ scene: "lobby", v: 1 });
      const st = await p.write(world, "scenes/lobby/scene.json", body);
      assert.equal(st.size, Buffer.byteLength(body));
      assert.equal(text(await p.read(world, "scenes/lobby/scene.json")), body);
      const st2 = await p.stat(world, "scenes/lobby/scene.json");
      assert.ok(st2);
      assert.equal(st2.size, Buffer.byteLength(body));
    });

    it("returns null from stat and rejects read for a missing key", { timeout }, async () => {
      assert.equal(await p.stat(world, "nope/missing.json"), null);
      await assert.rejects(p.read(world, "nope/missing.json"));
    });

    it("rejects unsafe keys", { timeout }, async () => {
      for (const bad of ["../escape", "/abs/path", "a//b", "a/./b", "a\\b", ""]) {
        await assert.rejects(p.write(world, bad, "x"), Error, `key ${JSON.stringify(bad)} must be rejected`);
      }
    });

    it("lists recursively and one level at a time", { timeout }, async () => {
      await p.write(world, "models/a.glb", new Uint8Array([1, 2, 3]));
      await p.write(world, "models/sub/b.glb", new Uint8Array([4]));
      const flat = await p.list(world, "models/", { recursive: true });
      assert.deepEqual(flat.objects.map((o) => o.key).sort(), ["models/a.glb", "models/sub/b.glb"]);
      const level = await p.list(world, "models/");
      assert.deepEqual(level.objects.map((o) => o.key), ["models/a.glb"]);
      assert.deepEqual(level.prefixes, ["models/sub/"]);
    });

    it("replaces atomically without leaving temp objects visible", { timeout }, async () => {
      await p.writeAtomic(world, "scenes/lobby/manifest.json", "v1");
      await p.writeAtomic(world, "scenes/lobby/manifest.json", "v2");
      assert.equal(text(await p.read(world, "scenes/lobby/manifest.json")), "v2");
      const all = await p.list(world, "", { recursive: true });
      assert.ok(!all.objects.some((o) => o.key.startsWith(".tmp/") || o.key.endsWith(".part")), "temp objects leaked");
    });

    it("removes idempotently", { timeout }, async () => {
      await p.write(world, "trash/x.txt", "x");
      await p.remove(world, "trash/x.txt");
      await p.remove(world, "trash/x.txt");
      assert.equal(await p.stat(world, "trash/x.txt"), null);
    });

    it("flushes", { timeout }, async () => {
      const r = await p.flush(world);
      assert.ok(r.kind === "committed" || r.kind === "noop-already-committed");
    });

    it("verifies sha256", { timeout }, async () => {
      const body = "hash me";
      await p.write(world, "h/one.txt", body);
      assert.equal(await p.hash(world, "h/one.txt"), sha(body));
      assert.equal(await p.verifyHash(world, "h/one.txt", sha(body)), true);
      assert.equal(await p.verifyHash(world, "h/one.txt", sha("other")), false);
    });

    describe("history", () => {
      it("keeps a checkpoint immutable while the world moves on", { timeout: timeout * 4 }, async (t) => {
        if (!p.capabilities.checkpoints) return t.skip("provider has no checkpoint support configured");
        await p.writeAtomic(world, "scenes/lobby/scene.json", "{\"v\":1}");
        await p.flush(world);
        await p.checkpoint(world, `c1-${run}`);
        await p.writeAtomic(world, "scenes/lobby/scene.json", "{\"v\":2}");
        assert.equal(text(await p.read(world, "scenes/lobby/scene.json")), "{\"v\":2}");
        assert.equal(text(await p.readAtCheckpoint(world, `c1-${run}`, "scenes/lobby/scene.json")), "{\"v\":1}");
      });

      it("branches from a checkpoint without touching the parent", { timeout: timeout * 4 }, async (t) => {
        if (!p.capabilities.checkpoints || !p.capabilities.branches) return t.skip("no checkpoint/branch support configured");
        const parentHashBefore = await p.hash(world, "scenes/lobby/scene.json");
        const b = await p.branch(world, { name: `b1-${run}`, fromCheckpoint: `c1-${run}` });
        assert.equal(b.fromCheckpoint, `c1-${run}`);
        assert.equal(b.fromBranch, undefined);
        assert.equal(text(await p.read(b.ref, "scenes/lobby/scene.json")), "{\"v\":1}");
        await p.writeAtomic(b.ref, "scenes/lobby/scene.json", "{\"v\":\"branch\"}");
        assert.equal(text(await p.read(b.ref, "scenes/lobby/scene.json")), "{\"v\":\"branch\"}");
        assert.equal(await p.hash(world, "scenes/lobby/scene.json"), parentHashBefore, "parent changed");
        assert.equal(text(await p.readAtCheckpoint(world, `c1-${run}`, "scenes/lobby/scene.json")), "{\"v\":1}", "checkpoint changed");
        await assert.rejects(p.branch(world, { name: `b1-${run}`, fromCheckpoint: `c1-${run}` }), Error, "duplicate branch name must conflict");
      });

      it("supports nested branches with recorded lineage", { timeout: timeout * 4 }, async (t) => {
        if (!p.capabilities.nestedBranches || !p.capabilities.checkpoints) return t.skip("no nested-branch support configured");
        const b1: WorldRef = { ...world, branch: `b1-${run}` };
        await p.checkpoint(b1, `c2-${run}`);
        const b2 = await p.branch(b1, { name: `b2-${run}`, fromCheckpoint: `c2-${run}` });
        assert.equal(b2.fromBranch, `b1-${run}`);
        assert.equal(text(await p.read(b2.ref, "scenes/lobby/scene.json")), "{\"v\":\"branch\"}");
        const lineage = await p.listBranches(world);
        const got = lineage.find((x) => x.ref.branch === `b2-${run}`);
        assert.ok(got, "nested branch not listed");
        assert.equal(got.fromCheckpoint, `c2-${run}`);
        assert.equal(got.fromBranch, `b1-${run}`);
      });
    });
  });
}
