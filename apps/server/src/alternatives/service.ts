/**
 * Alternatives ("give me three castles"): N variants generated IN PARALLEL from the same frozen,
 * validated inputs (pinned base revision handed over as immutable files, same target), each with
 * its own worker job id, output directory and seed. Results are HELD ASIDE: their blobs are
 * imported onto the world disk (content-addressed, referenced by no revision) and described by an
 * `alternative_sets` row with renderPreview thumbnails. Nothing enters the shared world until the
 * creator chooses one, which becomes a normal proposal at the frozen target; the others stay
 * retrievable until explicitly discarded.
 *
 * Fan-out:
 * - archil: ONE clean tool template sandbox (no mounts, no credentials, no user session — only the
 *   worker bundle, verified by sha256), stopped, then `sandbox.fork()` once per variant
 *   (sequentially: a failed fork leaves the source `pending`), variants run in parallel, then the
 *   forks are destroyed BEFORE the template (a sandbox with forks cannot be deleted).
 * - local: one local sandbox (allow-listed worker runner only) per variant, in parallel.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { type ArchilStorageProvider, ArchilSandboxProvider, importJobOutputs, LocalSandboxProvider, type SandboxProvider, type WorldDisk } from "@buildparty/archil";
import { applyProposal, type AlternativeSetDto, type AlternativeVariantDto, type AlternativesBody, type AttributedProposal, type Change, type EntityContent, type Role, type WorldState } from "@buildparty/protocol";
import { DEFAULT_GUEST_ENTRY, type RunToolResult, type ToolName, WorkerClient } from "@buildparty/worker";
import type { Db } from "../db/db.js";
import { getWorld, type WorldRow } from "../db/repos/worlds.js";
import { ApiError } from "../http/errors.js";
import type { Logger } from "../log/logger.js";
import type { WorldServices } from "../services.js";
import { loadWorldState } from "../world/codec.js";
import { type BranchingLimits, capExceeded, countToday, newId, withHost } from "../branching/common.js";
import { handoffMount, materializeWorldInputs } from "../branching/handoff.js";

const CASTLE_STYLES = ["gothic", "japanese", "floating-fantasy", "classic"];
const h = (s: string, n = 12) => createHash("sha256").update(s).digest("hex").slice(0, n);

export interface AlternativesOptions {
  db: Db;
  services: WorldServices;
  limits: BranchingLimits;
  logger: Logger;
  bundlePath: string;
  scratchRoot: string;
  namePrefix: string;
  /** Live server secret values: sandbox env maps carrying one are refused (by value, not only by name). */
  secretValues?: readonly string[];
  /** Test seam: hold every variant run until this resolves. */
  beforeRun?: () => Promise<void>;
}

interface SetRow {
  id: string;
  worldId: string;
  branchId: string;
  createdBy: string;
  kind: string;
  status: AlternativeSetDto["status"];
  baseRevision: number;
  baseRevisionId: string;
  baseManifestHash: string;
  target: AlternativeSetDto["target"];
  provider: "local" | "archil";
  fanout: AlternativeSetDto["fanout"];
  variants: (AlternativeVariantDto & { files?: string[]; overlaps?: string[] })[];
  chosen: AlternativeSetDto["chosen"];
  createdAt: Date;
}

const SET_COLS = `id, world_id AS "worldId", branch_id AS "branchId", created_by AS "createdBy", kind, status, base_revision AS "baseRevision",
  base_revision_id AS "baseRevisionId", base_manifest_hash AS "baseManifestHash", target, provider, fanout, variants, chosen, created_at AS "createdAt"`;

export function setDto(r: SetRow): AlternativeSetDto {
  return {
    setId: r.id,
    worldId: r.worldId,
    branchId: r.branchId,
    kind: r.kind,
    status: r.status,
    baseRevision: r.baseRevision,
    target: r.target,
    provider: r.provider,
    fanout: r.fanout,
    variants: r.variants.map(({ files: _f, overlaps: _o, ...v }) => ({ ...v, thumbnail: v.thumbnail ? { hash: v.thumbnail.hash, url: `/api/alternatives/${r.id}/variants/${v.index}/thumbnail` } : null })),
    chosen: r.chosen,
    createdAt: r.createdAt.toISOString(),
  };
}

export class AlternativesService {
  readonly mode: "local" | "archil";
  private readonly running = new Map<string, Promise<void>>();
  private bundle: { bytes: Uint8Array; sha256: string } | null = null;
  readonly stats = { sets: 0, variants: 0, forks: 0, forkFailures: 0, sandboxesDestroyed: 0 };

  constructor(private readonly o: AlternativesOptions) {
    this.mode = o.services.storage.provider === "archil" ? "archil" : "local";
  }

  private loadBundle(): { bytes: Uint8Array; sha256: string } {
    if (this.bundle) return this.bundle;
    if (!existsSync(this.o.bundlePath)) throw new ApiError(503, "agentUnavailable", "The worker is not available on this server (bundle missing).");
    const bytes = new Uint8Array(readFileSync(this.o.bundlePath));
    this.bundle = { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
    return this.bundle;
  }

  async get(setId: string): Promise<SetRow | null> {
    const r = await this.o.db.query<SetRow>(`SELECT ${SET_COLS} FROM alternative_sets WHERE id = $1`, [setId]);
    return r.rows[0] ?? null;
  }

  async list(worldId: string, branchId: string, userId: string): Promise<SetRow[]> {
    const r = await this.o.db.query<SetRow>(`SELECT ${SET_COLS} FROM alternative_sets WHERE world_id = $1 AND branch_id = $2 AND created_by = $3 ORDER BY created_at DESC LIMIT 50`, [worldId, branchId, userId]);
    return r.rows;
  }

  /** Did the creator confirm high cost when submitting this agent job? */
  async jobConfirmedHighCost(jobId: string): Promise<boolean> {
    const r = await this.o.db.query<{ c: boolean | null }>(`SELECT (options->>'highCostConfirmed')::boolean AS c FROM agent_job_state WHERE job_id = $1`, [jobId]).catch(() => ({ rows: [] as { c: boolean | null }[] }));
    return r.rows[0]?.c === true;
  }

  /** Validate, pin the base, record the set, start the fan-out (returns before it finishes). */
  async start(input: { world: WorldRow; branchId: string; userId: string; body: AlternativesBody; jobId?: string }): Promise<SetRow> {
    const { db, limits } = this.o;
    if (input.body.confirmHighCost !== true) throw new ApiError(402, "highCostConfirmationRequired", "Alternatives run several generations at once; confirm the high cost first.", { estimate: { costCategory: "expensive", generations: input.body.count, estimatedUsd: 0, thresholdUsd: 0, thresholdGenerations: 1 } });
    const count = Math.min(input.body.count, limits.maxFanout);
    if (input.body.count > limits.maxFanout) throw new ApiError(400, "invalidRequest", `At most ${limits.maxFanout} alternatives at once.`);
    const today = await countToday(db, `SELECT count(*)::int AS n FROM alternative_sets WHERE created_by = $1 AND created_at > now() - interval '1 day'`, [input.userId]);
    if (today >= limits.alternativesPerDay) throw capExceeded("alternative sets", limits.alternativesPerDay);
    this.loadBundle();
    const base = await withHost(this.o.services, input.world.id, input.branchId, async (host) => {
      const head = host.service.head;
      if (!head.revisionId || !head.manifestHash) throw new ApiError(409, "conflict", "This world has no committed revision yet.");
      return { revision: head.revision, revisionId: head.revisionId, manifestHash: head.manifestHash };
    });
    const setId = newId("alt");
    const styles = input.body.styles?.length ? input.body.styles : input.body.kind === "castle" ? CASTLE_STYLES : [];
    const target = { position: input.body.target.position, yawDeg: input.body.target.yawDeg ?? 0 };
    const variants: SetRow["variants"] = Array.from({ length: count }, (_, i) => {
      const style = styles.length ? styles[i % styles.length]! : null;
      const workerJobId = `${setId}-v${i}`;
      const seed = Number.parseInt(h(`${setId}:${i}`, 7), 16);
      return {
        index: i,
        label: style ? `${style.replace(/-/g, " ")} ${input.body.kind}` : `${input.body.kind} #${i + 1}`,
        style,
        status: "pending",
        workerJobId,
        outputDir: `/work/jobs/${workerJobId}/out`,
        seed,
        rootId: null,
        recipe: { kind: input.body.kind, params: { ...(input.body.params ?? {}), ...(style ? { style } : {}) }, hash: null },
        modelHash: null,
        entitiesHash: null,
        thumbnail: null,
        stats: null,
        sandbox: null,
        ms: null,
        error: null,
      };
    });
    const fanout: SetRow["fanout"] = { mode: this.mode === "archil" ? "archil-fork" : "local-parallel", templateId: null, sandboxes: 0, totalMs: null, timings: {} };
    await db.tx(async (c) => {
      // Re-check the daily cap atomically with the insert (per-user lock): concurrent starts all pass
      // the early check above while the base is pinned, so only this one is authoritative.
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('bp-alternatives:' || $1))`, [input.userId]);
      const n = await countToday(c, `SELECT count(*)::int AS n FROM alternative_sets WHERE created_by = $1 AND created_at > now() - interval '1 day'`, [input.userId]);
      if (n >= limits.alternativesPerDay) throw capExceeded("alternative sets", limits.alternativesPerDay);
      await c.query(
        `INSERT INTO alternative_sets (id, world_id, branch_id, created_by, kind, status, base_revision, base_revision_id, base_manifest_hash, target, provider, fanout, variants)
         VALUES ($1, $2, $3, $4, $5, 'running', $6, $7, $8, $9, $10, $11, $12)`,
        [setId, input.world.id, input.branchId, input.userId, input.body.kind, base.revision, base.revisionId, base.manifestHash, JSON.stringify(target), this.mode, JSON.stringify(fanout), JSON.stringify(variants)],
      );
      // Quota ledger (one row per set; idempotent per set id).
      await c.query(
        `INSERT INTO usage_ledger (job_id, category, user_id, world_id, day, provider, jobs, estimated_cost_micros) VALUES ($1, 'alternatives', $2, $3, current_date, $4, $5, 0) ON CONFLICT DO NOTHING`,
        [input.jobId ?? setId, input.userId, input.world.id, this.mode, count],
      );
    });
    this.o.logger.info("alternatives started", { setId, worldId: input.world.id, count, mode: this.mode });
    this.stats.sets += 1;
    const row = (await this.get(setId))!;
    const p = this.run(row, input.world).catch((err) => this.o.logger.error("alternatives run failed", { err, setId }));
    this.running.set(setId, p.finally(() => this.running.delete(setId)));
    return row;
  }

  /** From the agent tool: the job must carry the explicit high-cost confirmation. */
  async startForJob(i: { jobId: string; userId: string; worldId: string; branchId: string; kind: string; count: number; target: { position: [number, number, number]; yawDeg?: number } }): Promise<SetRow> {
    if (!(await this.jobConfirmedHighCost(i.jobId))) {
      throw new ApiError(402, "highCostConfirmationRequired", "Alternatives need the high-cost confirmation on the request.");
    }
    const world = await getWorld(this.o.db, i.worldId);
    if (!world) throw new ApiError(404, "worldNotFound", "World not found.");
    return this.start({ world, branchId: i.branchId, userId: i.userId, jobId: i.jobId, body: { kind: i.kind, count: i.count, target: { position: i.target.position, ...(i.target.yawDeg !== undefined ? { yawDeg: i.target.yawDeg } : {}) }, confirmHighCost: true } });
  }

  /** Wait for a set's fan-out to finish (tests, shutdown). */
  async settle(setId?: string): Promise<void> {
    if (setId) await this.running.get(setId);
    else await Promise.all([...this.running.values()]);
  }

  private async save(row: SetRow, patch: Partial<Pick<SetRow, "status" | "fanout" | "variants" | "chosen">>): Promise<void> {
    Object.assign(row, patch);
    await this.o.db.query(`UPDATE alternative_sets SET status = $2, fanout = $3, variants = $4, chosen = $5, updated_at = now() WHERE id = $1`, [row.id, row.status, JSON.stringify(row.fanout), JSON.stringify(row.variants), row.chosen ? JSON.stringify(row.chosen) : null]);
  }

  private async run(row: SetRow, world: WorldRow): Promise<void> {
    const t0 = performance.now();
    const timings: Record<string, number> = {};
    const disk = this.o.services.storage.open(world.storageDiskId);
    let world_: Awaited<ReturnType<typeof materializeWorldInputs>>;
    try {
      const tm = performance.now();
      world_ = await materializeWorldInputs(disk, row.baseRevisionId, row.baseManifestHash);
      timings.handoffMs = Math.round(performance.now() - tm);
      timings.handoffFiles = world_.files;
      timings.handoffBytes = world_.bytes;
    } catch (err) {
      await this.save(row, { status: "failed", variants: row.variants.map((v) => ({ ...v, status: "failed", error: `world handoff failed: ${String(err).slice(0, 160)}` })) });
      return;
    }
    await this.o.beforeRun?.();
    let chain = Promise.resolve();
    const update = (i: number, patch: Partial<SetRow["variants"][number]>) => {
      chain = chain.then(() => {
        const variants = row.variants.map((v) => (v.index === i ? { ...v, ...patch } : v));
        return this.save(row, { variants });
      });
      return chain;
    };
    const runOne = async (provider: SandboxProvider, sandboxId: string, i: number, forkMs: number | null) => {
      const v = row.variants[i]!;
      const tv = performance.now();
      await update(i, { status: "running", sandbox: { provider: this.mode, id: sandboxId, forkMs } });
      try {
        const res = await this.generate(provider, sandboxId, row, v, world_.inputs, disk);
        await update(i, { ...res, status: "ready", ms: Math.round(performance.now() - tv) });
      } catch (err) {
        await update(i, { status: "failed", error: (err instanceof Error ? err.message : String(err)).slice(0, 300), ms: Math.round(performance.now() - tv) });
      }
    };
    const n = row.variants.length;
    if (this.mode === "archil") {
      const provider = new ArchilSandboxProvider({ client: (this.o.services.storage.storage as ArchilStorageProvider).client, secretValues: [...(this.o.secretValues ?? [])] });
      let template: string | null = null;
      const forks: string[] = [];
      try {
        const tt = performance.now();
        const tpl = await provider.create({ name: `${this.o.namePrefix}alt-tpl-${randomBytes(4).toString("hex")}`, mounts: [], timeoutMs: 30 * 60_000, onTimeout: "delete", labels: { app: "build-party", role: "alternatives-template" }, vcpu: 1, memoryMiB: 1024 });
        template = tpl.id;
        const b = this.loadBundle();
        await provider.upload(template, DEFAULT_GUEST_ENTRY, b.bytes, { maxBytes: 64 * 1024 * 1024 });
        const check = await provider.exec(template, ["node", "-e", `const c=require("crypto"),f=require("fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync(${JSON.stringify(DEFAULT_GUEST_ENTRY)})).digest("hex"))`], { timeoutMs: 60_000, maxOutputBytes: 1000, idempotent: true });
        if (check.stdout.trim() !== b.sha256) throw new Error("worker bundle hash mismatch in the template sandbox");
        await provider.stop(template);
        timings.templateMs = Math.round(performance.now() - tt);
        row.fanout = { ...row.fanout, templateId: template };
        // Forks one at a time (a failed fork leaves the source pending; fork waits for it).
        const forkMs: number[] = [];
        for (let i = 0; i < n; i++) {
          const tf = performance.now();
          try {
            const f = await provider.fork(template, { name: `${this.o.namePrefix}alt-f${i}-${randomBytes(3).toString("hex")}`, labels: { app: "build-party", role: "alternatives-fork" } });
            forks.push(f.id);
            this.stats.forks += 1;
          } catch (err) {
            this.stats.forkFailures += 1;
            forks.push("");
            await update(i, { status: "failed", error: `sandbox fork failed: ${String(err).slice(0, 160)}` });
          }
          forkMs.push(Math.round(performance.now() - tf));
        }
        timings.forksMs = forkMs.reduce((a, x) => a + x, 0);
        row.fanout = { ...row.fanout, sandboxes: forks.filter(Boolean).length };
        const tr = performance.now();
        await Promise.all(
          forks.map(async (id, i) => {
            if (!id) return;
            const st = await provider.status(id).catch(() => "unknown");
            if (st !== "running") await provider.start(id).catch(() => undefined);
            await runOne(provider, id, i, forkMs[i] ?? null);
          }),
        );
        timings.parallelRunMs = Math.round(performance.now() - tr);
      } catch (err) {
        for (const v of row.variants) if (v.status === "pending") await update(v.index, { status: "failed", error: `fan-out failed: ${String(err).slice(0, 160)}` });
      } finally {
        const tc = performance.now();
        for (const id of forks) if (id) await provider.destroy(id).then(() => void (this.stats.sandboxesDestroyed += 1)).catch((err: unknown) => this.o.logger.warn("fork cleanup failed", { err }));
        if (template) await provider.destroy(template).then(() => void (this.stats.sandboxesDestroyed += 1)).catch((err: unknown) => this.o.logger.warn("template cleanup failed", { err }));
        timings.cleanupMs = Math.round(performance.now() - tc);
      }
    } else {
      const provider = new LocalSandboxProvider({ scratchRoot: this.o.scratchRoot, runners: { worker: this.o.bundlePath }, secretValues: this.o.secretValues ?? [] });
      const ids: string[] = [];
      try {
        const tt = performance.now();
        for (let i = 0; i < n; i++) ids.push((await provider.create({ image: "worker", name: `${this.o.namePrefix}alt-${row.id.slice(-6)}-${i}`, timeoutMs: 30 * 60_000 })).id);
        timings.sandboxesMs = Math.round(performance.now() - tt);
        row.fanout = { ...row.fanout, sandboxes: ids.length };
        const tr = performance.now();
        await Promise.all(ids.map((id, i) => runOne(provider, id, i, null)));
        timings.parallelRunMs = Math.round(performance.now() - tr);
      } finally {
        for (const id of ids) await provider.destroy(id).then(() => void (this.stats.sandboxesDestroyed += 1)).catch(() => undefined);
      }
    }
    await chain;
    const ok = row.variants.filter((v) => v.status === "ready").length;
    this.stats.variants += ok;
    await this.save(row, { status: ok > 0 ? "ready" : "failed", fanout: { ...row.fanout, totalMs: Math.round(performance.now() - t0), timings } });
  }

  private async generate(provider: SandboxProvider, sandboxId: string, row: SetRow, v: SetRow["variants"][number], world: Record<string, Uint8Array>, disk: WorldDisk): Promise<Partial<SetRow["variants"][number]>> {
    const client = new WorkerClient({ sandboxProvider: provider, sandboxId });
    const worldRef = (jobId: string) => ({ mount: handoffMount(this.mode, jobId), revisionId: row.baseRevisionId, manifestHash: row.baseManifestHash });
    const rootId = `alt${h(`${row.id}:${v.index}`, 16)}`;
    const placement = { position: [row.target.position[0], row.target.position[2]] as [number, number], yawDeg: row.target.yawDeg, snap: "ground" as const };
    const gen = await client.runTool({
      jobId: v.workerJobId,
      tool: "generateStructure",
      args: { recipe: { kind: row.kind, seed: v.seed, params: v.recipe.params as Record<string, string | number | boolean> }, rootId, placement, lods: true, preview: false },
      seed: v.seed,
      inputs: world,
      worldRef: worldRef(v.workerJobId),
      timeoutMs: 300_000,
    });
    if (gen.exitCode !== 0 || !gen.result || !gen.manifest) throw new Error(gen.error ? `${gen.error.code}: ${gen.error.message}` : `worker ${gen.outcome}`);
    const imp = await importJobOutputs(gen.source, gen.manifest, disk);
    const res = gen.result;
    const modelBytes = await disk.getBlob(res.files.model.sha256);
    const files = imp.files.map((f) => f.hash);
    // Thumbnail: renderPreview of the variant on the frozen terrain.
    let thumbnail: { hash: string; url: string } | null = null;
    try {
      const pj = `${v.workerJobId}-p`;
      const prev = await client.runTool({
        jobId: pj,
        tool: "renderPreview",
        args: {
          items: [{ glb: "in/model.glb", position: res.transform.position as [number, number, number], yawDeg: res.placement?.yawDeg ?? row.target.yawDeg }],
          // Frame the variant itself (the renderer fits the camera to model + terrain patch).
          terrain: { include: true, region: thumbnailRegion(res.bounds.world), resolution: 48 },
          views: [{ name: "iso", kind: "iso", yawDeg: 35, pitchDeg: 30 }],
          size: 192,
        },
        seed: v.seed,
        inputs: { ...world, "in/model.glb": modelBytes },
        worldRef: worldRef(pj),
        timeoutMs: 180_000,
      } as Parameters<WorkerClient["runTool"]>[0]);
      if (prev.exitCode === 0 && prev.result && prev.manifest) {
        const pimp = await importJobOutputs(prev.source, prev.manifest, disk);
        const img = (prev as RunToolResult<"renderPreview">).result!.images[0];
        if (img) thumbnail = { hash: img.file.sha256, url: "" };
        files.push(...pimp.files.map((f) => f.hash));
      }
    } catch (err) {
      this.o.logger.warn("alternative thumbnail failed", { err, setId: row.id, index: v.index });
    }
    return {
      rootId: res.rootId,
      recipe: { ...v.recipe, hash: res.recipeHash },
      modelHash: res.files.model.sha256,
      entitiesHash: res.files.entities.sha256,
      thumbnail,
      stats: { entities: res.entityCount, triangles: res.stats.triangles, glbBytes: res.stats.glbBytes },
      files,
      overlaps: (res.placement?.overlaps ?? []).map((o: { id: string }) => o.id),
    };
  }

  async entitiesOf(disk: WorldDisk, v: SetRow["variants"][number]): Promise<EntityContent[]> {
    if (!v.entitiesHash) throw new ApiError(409, "conflict", "That alternative is not ready.");
    const doc = JSON.parse(Buffer.from(await disk.getBlob(v.entitiesHash)).toString("utf8")) as { entities: EntityContent[] };
    return doc.entities;
  }

  /** Ephemeral, per-user preview: the frozen base state with the variant applied IN MEMORY only. */
  async preview(row: SetRow, index: number, world: WorldRow): Promise<{ state: WorldState; assets: string[] }> {
    const v = row.variants[index];
    if (!v || v.status !== "ready") throw new ApiError(409, "conflict", "That alternative is not ready.");
    const disk = this.o.services.storage.open(world.storageDiskId);
    const { manifest } = await disk.readRevision(row.baseRevisionId);
    const { state } = await loadWorldState(disk, manifest);
    const adds = await this.entitiesOf(disk, v);
    const p = { schemaVersion: 1, operationId: `op_preview_${h(`${row.id}:${index}`, 16)}`, worldId: world.id, branchId: row.branchId, baseRevision: state.revision, reads: [], changes: adds.map((entity) => ({ op: "add", entity }) as Change), actor: { userId: row.createdBy, role: "builder", via: "agent" } } as unknown as AttributedProposal;
    const r = applyProposal(state, p, { prefabs: this.o.services.prefabs.resolve });
    if (!r.ok) throw new ApiError(409, "conflict", "That alternative no longer fits its frozen base.");
    return { state: r.state, assets: v.files ?? [] };
  }

  async choose(row: SetRow, index: number, world: WorldRow, actor: { userId: string; role: Role }): Promise<SetRow> {
    if (row.status !== "ready") throw new ApiError(409, "conflict", `This set is ${row.status}.`);
    const v = row.variants[index];
    if (!v || v.status !== "ready") throw new ApiError(409, "conflict", "That alternative is not ready.");
    const disk = this.o.services.storage.open(world.storageDiskId);
    const adds = await this.entitiesOf(disk, v);
    const operationId = `op_${row.id.replace(/-/g, "_")}_c${index}`.slice(0, 64);
    const result = await withHost(this.o.services, world.id, row.branchId, async (host) => {
      const proposal = {
        schemaVersion: 1,
        operationId,
        worldId: world.id,
        branchId: row.branchId,
        baseRevision: host.service.head.revision,
        label: `Chose the ${v.label}`.slice(0, 140),
        reads: [],
        changes: adds.map((entity) => ({ op: "add", entity }) as Change),
        actor: { userId: actor.userId, role: actor.role, via: "manual" },
      } as unknown as AttributedProposal;
      const [r] = await host.commit([proposal]);
      if (!r || (r.status !== "committed" && r.status !== "duplicate")) throw new ApiError(409, "conflict", "The alternative could not be placed.", { status: r?.status, ...(r && "errors" in r ? { errors: r.errors.slice(0, 10) } : {}), ...(r && "report" in r ? { report: r.report } : {}) });
      return r;
    });
    await this.save(row, { status: "chosen", chosen: { index, revision: result.revision, operationId } });
    return row;
  }

  async discard(row: SetRow): Promise<SetRow> {
    if (row.status === "running") throw new ApiError(409, "conflict", "This set is still generating.");
    if (row.status === "chosen" || row.status === "discarded") return row;
    await this.save(row, { status: "discarded" });
    return row;
  }

  async stop(): Promise<void> {
    await this.settle().catch(() => undefined);
  }
}

export type { SetRow as AlternativeSetRow };
export type { ToolName };

/**
 * Terrain patch for an alternative's thumbnail: centred on the variant, radius 1.6 x its bounding
 * radius (XZ half-diagonal), at least 6 m. The preview camera fits model + patch, so this frames the
 * candidate instead of a fixed 40 m area (three near-identical whole-island shots before).
 */
export function thumbnailRegion(b: { min: readonly number[]; max: readonly number[] }): { centre: [number, number]; radius: number } {
  const r = Math.hypot(b.max[0]! - b.min[0]!, b.max[2]! - b.min[2]!) / 2;
  return { centre: [(b.min[0]! + b.max[0]!) / 2, (b.min[2]! + b.max[2]!) / 2], radius: Math.min(2000, Math.max(6, Math.round(r * 1.6 * 100) / 100)) };
}
