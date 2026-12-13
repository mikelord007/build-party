/**
 * The agent tool surface: ONE definition per tool, used by every provider (Anthropic, OpenAI and
 * the fixture planner).
 *
 * - Read tools (`read` permission) are AgentProvider ToolSpecs executed in-process against the
 *   pinned world state; the model may call them while planning.
 * - Act tools (`generate` / `propose` permission) are plan steps executed by the orchestrator:
 *   worker tools run in the builder's workspace via WorkerClient; protocol tools produce typed
 *   changes. Failures are ToolErrors with machine-readable codes (worker error codes such as
 *   `gapViolation`, or orchestrator codes such as `anchorNotFound`) that drive the repair loop.
 */
import { createHash } from "node:crypto";
import type { BlobKind, WorldDisk } from "@buildparty/archil";
import { getPrefab, searchAssets as searchCatalogue, listRecipes } from "@buildparty/procgen";
import {
  type AddPrefabChange,
  Change,
  type EntityContent,
  type JobRecord,
  type Read,
  type WorldState,
  descendantsOf,
  prefabChildId,
  getEntity,
  resolveDocPath,
  worldBounds,
  worldTransform,
} from "@buildparty/protocol";
import type { EntitiesDoc, RunToolResult, ToolArgs, ToolName } from "@buildparty/worker";
import { z } from "zod";
import type { AnyToolSpec } from "../ai/provider.js";
import { ToolError } from "../ai/provider.js";
import type { AssetProvider } from "../assets-provider/provider.js";
import type { ServerPrefabs } from "../world/prefabs.js";
import type { BehaviourCompiler } from "./behaviour.js";
import { type ActArgsOf, ActArgs, type ActTool } from "./plan.js";
import { type StepAnchorInfo, WorldView, aabbUnion } from "./world-view.js";
import type { Workspaces } from "./workspace.js";

type V3 = [number, number, number];
type Box = { min: V3; max: V3 };

// ---------------------------------------------------------------------------------------------
// Step outputs (JSON; checkpointed so a replacement worker resumes from the last verified step)
// ---------------------------------------------------------------------------------------------

export interface StepOutput {
  tool: ActTool;
  /** Public, prompt-free summary (also used as the proposal label). */
  publicLabel: string;
  summary: string;
  adds: EntityContent[];
  prefabAdds: AddPrefabChange[];
  changes: Change[];
  reads: Read[];
  assets: Array<{ hash: string; kind: BlobKind }>;
  rootIds: string[];
  anchor: StepAnchorInfo | null;
  /** Logical file name -> content hash on the world disk (inputs for later simulate steps). */
  files: Record<string, string>;
  check: { test: string; pass: boolean; reason: string; metrics: Record<string, unknown> } | null;
  flags: { destructive?: boolean; largeTerrain?: boolean; expensive?: boolean; needsConfirmation?: boolean };
  /** Revision the step read the world at (base revision of its proposal). */
  baseRevision: number;
  note?: string;
  /** For undo: entity ids this step created (roots) and inverse changes of edits. */
  inverse: Change[];
  /** Ids of every entity a prefab add expands to (root first), for ghost previews. */
  prefabIds?: Record<string, string[]>;
  preview?: { images: Array<{ name: string; hash: string }> };
  worker?: { jobId: string; ms: number; outcome: string } | null;
}

export function emptyOutput(tool: ActTool, publicLabel: string, baseRevision: number): StepOutput {
  return { tool, publicLabel, summary: "", adds: [], prefabAdds: [], changes: [], reads: [], assets: [], rootIds: [], anchor: null, files: {}, check: null, flags: {}, baseRevision, inverse: [] };
}

export interface ExecCtx {
  job: JobRecord;
  stepId: string;
  attempt: number;
  view: WorldView;
  head: { revision: number; revisionId: string | null; manifestHash: string | null };
  disk: WorldDisk;
  workspaces: Workspaces;
  prefabs: ServerPrefabs;
  assets: AssetProvider;
  behaviours: BehaviourCompiler;
  outputs: ReadonlyMap<string, StepOutput>;
  signal: AbortSignal;
  deadlineAt: number;
  lastJob: { jobId: string; roots: string[]; inverse: Change[] } | null;
  progress(fraction: number, label: string | null): void;
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const h = (s: string, n = 10) => createHash("sha256").update(s).digest("hex").slice(0, n);

/** Deterministic entity id from job + step (+ suffix): retries and rebases reuse the same ids. */
export function idFor(jobId: string, stepId: string, suffix = ""): string {
  const base = `${stepId}-${h(jobId)}${suffix ? `-${suffix}` : ""}`;
  return base.length <= 64 ? base : `${base.slice(0, 50)}-${h(base, 8)}`;
}

export function workerJobId(jobId: string, stepId: string, attempt: number): string {
  const id = `${jobId}-${stepId}-a${attempt}`;
  return id.length <= 64 ? id : `w${h(id, 24)}-a${attempt}`;
}

function yawQuat(yawDeg: number): [number, number, number, number] {
  const r = (yawDeg * Math.PI) / 360;
  return [0, Math.sin(r), 0, Math.cos(r)];
}

function workerFailure(r: RunToolResult<ToolName>): ToolError {
  if (r.error) {
    return new ToolError(r.error.code, r.error.message.slice(0, 400), {
      retryable: r.error.retryable,
      ...(r.error.hint ? { hint: r.error.hint } : {}),
      ...(r.error.details !== undefined ? { details: r.error.details } : {}),
    });
  }
  if (r.outcome === "cancelled") return new ToolError("cancelled", "the step was cancelled");
  if (r.outcome === "timeout") return new ToolError("workerTimeout", "the worker ran out of time", { retryable: true });
  return new ToolError("workerFailed", `worker ${r.outcome} (exit ${r.exitCode ?? "none"})${r.stderrTail ? `: ${r.stderrTail.slice(-200)}` : ""}`, { retryable: true });
}

async function runWorker<T extends ToolName>(ctx: ExecCtx, tool: T, args: ToolArgs<T>, inputs?: Record<string, Uint8Array>, o: { inlineWorld?: boolean } = {}): Promise<{ r: RunToolResult<T>; files: Array<{ path: string; hash: string; kind: BlobKind }> }> {
  if (!ctx.head.revisionId || !ctx.head.manifestHash) throw new ToolError("worldUnavailable", "the world has no committed revision yet");
  const wid = workerJobId(ctx.job.jobId, ctx.stepId, ctx.attempt);
  const r = await ctx.workspaces.runTool(
    { userId: ctx.job.creatorId, worldId: ctx.job.worldId, branchId: ctx.job.branchId },
    {
      workerJobId: wid,
      tool,
      args,
      seed: Number.parseInt(h(`${ctx.job.jobId}:${ctx.stepId}`, 7), 16),
      ...(inputs ? { inputs } : {}),
      signal: ctx.signal,
      timeoutMs: Math.max(5_000, Math.min(300_000, ctx.deadlineAt - Date.now())),
      // Inline mode: the scene carries its own terrain (with this job's uncommitted edits) and entities.
      world: o.inlineWorld ? null : { revisionId: ctx.head.revisionId, manifestHash: ctx.head.manifestHash },
      onProgress: (f, label) => ctx.progress(f, label),
    },
  );
  if (ctx.signal.aborted) throw new ToolError("cancelled", "the step was cancelled");
  if (r.exitCode !== 0 || !r.result) throw workerFailure(r as RunToolResult<ToolName>);
  // Hand-off: verified import of every output file onto the world disk (idempotent).
  const imp = await ctx.workspaces.importOutputs(r as RunToolResult<ToolName>, ctx.disk);
  return { r, files: imp.files.map((f) => ({ path: f.path, hash: f.hash, kind: f.kind })) };
}

async function readEntities(disk: WorldDisk, hash: string): Promise<EntitiesDoc & { instances?: Record<string, string> }> {
  const bytes = await disk.getBlob(hash);
  return JSON.parse(new TextDecoder().decode(bytes)) as EntitiesDoc & { instances?: Record<string, string> };
}

function boxOf(b: { min: readonly number[]; max: readonly number[] }): Box {
  return { min: [b.min[0]!, b.min[1]!, b.min[2]!], max: [b.max[0]!, b.max[1]!, b.max[2]!] };
}

function spatialRead(b: Box, margin = 0.5): Read {
  return { region: { min: [b.min[0] - margin, b.min[1] - margin, b.min[2] - margin], max: [b.max[0] + margin, b.max[1] + margin, b.max[2] + margin] }, terrain: true };
}

/** Obstacle boxes produced by earlier steps of this job (not committed yet, so invisible to the worker's world view). */
function stepObstacles(ctx: ExecCtx, exclude: string): Box[] {
  const out: Box[] = [];
  for (const [id, o] of ctx.outputs) if (id !== exclude && o.anchor?.bounds) out.push(o.anchor.bounds);
  return out;
}

function anchorInfo(position: V3, yawDeg: number | null, rootIds: string[], anchors: Record<string, V3>, bounds: Box | null): StepAnchorInfo {
  return { position, yawDeg, rootIds, anchors, bounds };
}

function placementArgs(ctx: ExecCtx, place: ActArgsOf<"generateStructure">["place"]) {
  const pl = ctx.view.resolvePlacement(place);
  return {
    pl,
    worker: {
      position: [pl.position[0], pl.position[2]] as [number, number],
      ...(pl.faceToward ? { faceToward: pl.faceToward } : {}),
      ...(pl.yawDeg !== null && !pl.faceToward ? { yawDeg: pl.yawDeg } : {}),
      snap: "ground" as const,
    },
  };
}

function terrainEditArea(c: Change): number {
  if (c.op !== "terrain.edit") return 0;
  const r = c.edit.region as unknown as { kind?: string; radius?: number; min?: number[]; max?: number[]; halfExtents?: number[] };
  if (typeof r.radius === "number") return Math.PI * r.radius * r.radius;
  if (r.min && r.max) return Math.abs((r.max[0]! - r.min[0]!) * (r.max[1]! - r.min[1]!));
  const pts = (r as { points?: number[][] }).points;
  if (pts?.length) {
    const xs = pts.map((p) => p[0]!), zs = pts.map((p) => p[1]!);
    return (Math.max(...xs) - Math.min(...xs)) * (Math.max(...zs) - Math.min(...zs));
  }
  if (r.halfExtents) return 4 * r.halfExtents[0]! * (r.halfExtents[1] ?? r.halfExtents[0]!);
  return 0;
}

const LARGE_TERRAIN_M2 = 2_500;

function prettyKind(kind: string): string {
  return kind.replace(/[-_]/g, " ");
}

// ---------------------------------------------------------------------------------------------
// Act tool executors
// ---------------------------------------------------------------------------------------------

type Exec<T extends ActTool> = (args: ActArgsOf<T>, ctx: ExecCtx) => Promise<StepOutput>;

export interface ActToolDef<T extends ActTool = ActTool> {
  name: T;
  permission: "generate" | "propose";
  /** Needs the `costlyOperation` capability (role builder/owner) and counts as expensive. */
  costly: boolean;
  args: (typeof ActArgs)[T];
  publicLabel(args: ActArgsOf<T>): string;
  execute: Exec<T>;
}

const generateStructure: Exec<"generateStructure"> = async (a, ctx) => {
  const { pl, worker } = placementArgs(ctx, a.place);
  const rootId = idFor(ctx.job.jobId, ctx.stepId);
  const { r, files } = await runWorker(ctx, "generateStructure", {
    recipe: { kind: a.kind, ...(a.seed !== undefined ? { seed: a.seed } : {}), params: a.params },
    rootId,
    placement: worker,
    lods: true,
    preview: false,
  });
  const res = r.result!;
  const doc = await readEntities(ctx.disk, res.files.entities.sha256);
  const out = emptyOutput("generateStructure", `Building a ${prettyKind(a.kind)}`, ctx.head.revision);
  out.adds = doc.entities.map((e, i) => (i === 0 && a.name ? { ...e, name: a.name } : e));
  if (!out.adds[0]?.tags.includes(a.kind) && out.adds[0] && out.adds[0].tags.length < 16) out.adds[0] = { ...out.adds[0], tags: [...out.adds[0].tags, a.kind.slice(0, 32)] };
  out.rootIds = [res.rootId];
  out.assets = files.map((f) => ({ hash: f.hash, kind: f.kind }));
  out.files = { entities: res.files.entities.sha256, model: res.files.model.sha256 };
  const bounds = boxOf(res.bounds.world);
  const anchors: Record<string, V3> = {};
  for (const [k, v] of Object.entries(res.anchors)) anchors[k] = [v.position[0], v.position[1], v.position[2]];
  out.anchor = anchorInfo([res.transform.position[0], res.transform.position[1], res.transform.position[2]], res.placement?.yawDeg ?? null, out.rootIds, anchors, bounds);
  out.reads = [spatialRead(bounds)];
  const flatten = a.levelGround && res.placement?.foundation?.needsLevelling ? res.placement.foundation.flatten : null;
  if (flatten) {
    out.changes.push(flatten as Change);
    if (terrainEditArea(flatten as Change) > LARGE_TERRAIN_M2) out.flags.largeTerrain = true;
  }
  const overlaps = res.placement?.overlaps ?? [];
  out.summary = `${prettyKind(a.kind)} with ${res.entityCount} parts at ${pl.label} (${res.stats.triangles} triangles)${flatten ? ", ground levelled" : ""}${overlaps.length ? `; overlaps ${overlaps.map((o) => o.name).join(", ")}` : ""}`;
  if (overlaps.length) throw new ToolError("placementOverlap", `the ${a.kind} would overlap ${overlaps.map((o) => `${o.name} (${o.id})`).join(", ")}`, { hint: "move it (relation/distance) or pick a clear spot", details: { overlaps, position: pl.position } });
  out.worker = { jobId: r.jobId, ms: r.ms, outcome: r.outcome };
  return out;
};

const scatterInstances: Exec<"scatterInstances"> = async (a, ctx) => {
  const centre = ctx.view.resolvePlace(a.around).position;
  const batchId = idFor(ctx.job.jobId, ctx.stepId);
  const area = a.innerRadius > 0 ? { kind: "ring" as const, centre: [centre[0], centre[2]] as [number, number], inner: a.innerRadius, outer: a.radius } : { kind: "circle" as const, centre: [centre[0], centre[2]] as [number, number], radius: a.radius };
  const anchorCorridors: Array<{ entityId: string; anchor: string; length: number; halfWidth: number }> = [];
  const corridors: Array<{ from: [number, number]; to: [number, number]; halfWidth: number }> = [];
  if (a.keepEntrancesClear) {
    for (const e of ctx.view.entities()) {
      if (e.parent !== null || !e.anchors["entrance"]) continue;
      const c = ctx.view.entityCentre(e.id);
      if (Math.hypot(c[0] - centre[0], c[2] - centre[2]) > a.radius + 40) continue;
      anchorCorridors.push({ entityId: e.id, anchor: "entrance", length: 24, halfWidth: a.corridorWidth });
    }
    for (const o of ctx.outputs.values()) {
      const ent = o.anchor?.anchors["entrance"];
      if (!ent || !o.anchor) continue;
      const yaw = ((o.anchor.yawDeg ?? 0) * Math.PI) / 180;
      corridors.push({ from: [ent[0], ent[2]], to: [ent[0] + Math.sin(yaw) * 24, ent[2] + Math.cos(yaw) * 24], halfWidth: a.corridorWidth });
    }
  }
  const { r, files } = await runWorker(ctx, "scatterInstances", {
    prototypes: a.prototypes.map((p) => ({ recipe: { kind: p.kind, params: p.params }, weight: p.weight })),
    area,
    count: a.count,
    minSpacing: a.minSpacing,
    anchorCorridors,
    corridors,
    obstacles: stepObstacles(ctx, ctx.stepId).map((b) => ({ min: b.min, max: b.max })),
    batchId,
    groupName: a.name,
  });
  const res = r.result!;
  const doc = await readEntities(ctx.disk, res.entities.sha256);
  const variant = String(a.prototypes[0]?.params["variant"] ?? a.prototypes[0]?.kind ?? "item");
  const out = emptyOutput("scatterInstances", a.prototypes[0]?.kind === "plant" ? `Planting ${res.placed} ${variant} trees` : `Scattering ${res.placed} ${prettyKind(variant)}s`, ctx.head.revision);
  out.adds = doc.entities;
  out.rootIds = [doc.rootId];
  out.assets = files.map((f) => ({ hash: f.hash, kind: f.kind }));
  out.files = { entities: res.entities.sha256, ...Object.fromEntries(res.batches.map((b, i) => [`instances${i}`, b.instances.sha256])) };
  const bounds = res.bounds ? boxOf(res.bounds) : null;
  out.anchor = anchorInfo(centre, null, out.rootIds, {}, bounds);
  if (bounds) out.reads = [spatialRead(bounds, 0)];
  out.summary = `${res.placed}/${res.requested} placed. ${res.explanation}`.slice(0, 400);
  if (res.placed === 0) throw new ToolError("placementFailed", `no ${variant} could be placed: ${res.explanation}`.slice(0, 300), { details: res.rejected, hint: "move the area, lower minSpacing or count" });
  out.worker = { jobId: r.jobId, ms: r.ms, outcome: r.outcome };
  return out;
};

const composePrefab: Exec<"composePrefab"> = async (a, ctx) => {
  const { pl, worker } = placementArgs(ctx, a.place);
  const rootId = idFor(ctx.job.jobId, ctx.stepId);
  const { r, files } = await runWorker(ctx, "composePrefab", {
    name: a.name,
    rootId,
    parts: a.parts.map((p) => ({
      key: p.key,
      ...(p.prefab ? { prefab: p.prefab, overrides: p.params } : { recipe: { kind: p.kind ?? "tower", params: p.params } }),
      position: [p.offset.x, p.offset.y, p.offset.z] as V3,
      yawDeg: p.yawDeg,
    })),
    gaps: a.gaps.map((g) => ({ a: g.a, b: g.b, minGap: g.minGap })),
    enforceGaps: true,
    placement: worker,
    preview: false,
  });
  const res = r.result!;
  const doc = await readEntities(ctx.disk, res.files.entities.sha256);
  const out = emptyOutput("composePrefab", `Placing ${a.parts.length} new structures`, ctx.head.revision);
  out.adds = doc.entities;
  out.rootIds = [res.rootId];
  out.assets = files.map((f) => ({ hash: f.hash, kind: f.kind }));
  out.files = { entities: res.files.entities.sha256 };
  const t = res.transform.position;
  const bounds = boxOf({ min: [res.bounds.min[0], res.bounds.min[1], res.bounds.min[2]], max: [res.bounds.max[0], res.bounds.max[1], res.bounds.max[2]] });
  out.anchor = anchorInfo([t[0], t[1], t[2]], res.placement?.yawDeg ?? null, out.rootIds, {}, bounds);
  out.reads = [spatialRead(bounds)];
  out.summary = `${a.parts.length} parts at ${pl.label}; gaps ${res.gaps.map((g) => `${g.a}-${g.b} ${g.gap.toFixed(1)} m`).join(", ") || "none checked"}`;
  out.worker = { jobId: r.jobId, ms: r.ms, outcome: r.outcome };
  return out;
};

const placePrefab: Exec<"placePrefab"> = async (a, ctx) => {
  const info = getPrefab(a.prefab);
  if (!info) {
    const hits = searchCatalogue(a.prefab, { limit: 5 }).map((x) => x.id);
    throw new ToolError("prefabNotFound", `no library prefab '${a.prefab}'`, { hint: hits.length ? `closest: ${hits.join(", ")}` : "use searchAssets" });
  }
  const pl = ctx.view.resolvePlacement(a.place);
  const out = emptyOutput("placePrefab", `Placing ${a.count > 1 ? `${a.count} ` : "a "}${info.name.toLowerCase()}${a.count > 1 ? "s" : ""}`, ctx.head.revision);
  const boxes: Box[] = [];
  const yaw = pl.faceToward ? (Math.atan2(pl.faceToward[0] - pl.position[0], pl.faceToward[1] - pl.position[2]) * 180) / Math.PI : (pl.yawDeg ?? 0);
  const cols = Math.ceil(Math.sqrt(a.count));
  for (let i = 0; i < a.count; i++) {
    const gx = (i % cols) - (cols - 1) / 2;
    const gz = Math.floor(i / cols) - (Math.ceil(a.count / cols) - 1) / 2;
    const x = pl.position[0] + gx * a.spacing;
    const z = pl.position[2] + gz * a.spacing;
    const y = ctx.view.groundY(x, z);
    const id = idFor(ctx.job.jobId, ctx.stepId, a.count > 1 ? String(i + 1) : "");
    const tpl = ctx.prefabs.resolve(a.prefab, a.params as never, { rootId: id });
    if (!tpl) throw new ToolError("prefabInvalid", `prefab ${a.prefab} rejected the parameters ${JSON.stringify(a.params).slice(0, 120)}`);
    out.prefabAdds.push({
      op: "add",
      id,
      parent: null,
      prefab: a.prefab,
      ...(Object.keys(a.params).length ? { params: a.params as never } : {}),
      ...(a.name ? { name: a.count > 1 ? `${a.name} ${i + 1}`.slice(0, 80) : a.name } : {}),
      offset: { position: [x, y, z], rotation: yawQuat(yaw), scale: [1, 1, 1] },
    });
    out.rootIds.push(id);
    (out.prefabIds ??= {})[id] = [id, ...(tpl.children ?? []).map((c) => prefabChildId(id, c.key))];
    const s = info.size;
    boxes.push({ min: [x - s[0] / 2, y, z - s[2] / 2], max: [x + s[0] / 2, y + s[1], z + s[2] / 2] });
  }
  const bounds = aabbUnion(boxes);
  out.anchor = anchorInfo(pl.position, yaw, out.rootIds, {}, bounds);
  if (bounds) out.reads = [spatialRead(bounds, 0.25)];
  out.summary = `${a.count} x ${info.name} at ${pl.label}`;
  return out;
};

const generateModel: Exec<"generateModel"> = async (a, ctx) => {
  if (a.rideable) {
    // A generated static mesh is never rideable: use a rigged library creature/vehicle instead.
    const hit = searchCatalogue(a.prompt, { tags: ["rideable"], limit: 1 })[0] ?? searchCatalogue("rideable mount", { limit: 1 })[0];
    if (!hit) throw new ToolError("noRideablePrefab", "no rigged rideable prefab matches", { hint: "use placePrefab with dragon, horse or whale" });
    const out = await placePrefab({ prefab: hit.id, params: {}, place: a.place, count: 1, spacing: 4 }, ctx);
    out.tool = "generateModel";
    out.note = `Generated 3D models can't be ridden, so I used the rigged ${hit.name.toLowerCase()} from the library instead.`;
    return out;
  }
  const pl = ctx.view.resolvePlacement(a.place);
  const model = await ctx.assets.generateModel({ jobId: ctx.job.jobId, stepId: ctx.stepId, prompt: a.prompt, signal: ctx.signal, deadlineAt: ctx.deadlineAt, onProgress: (f, l) => ctx.progress(f * 0.7, l) });
  const { r, files } = await runWorker(ctx, "optimiseModel", { input: "in/model.glb", targetHeight: a.targetHeight, triangleBudget: 8000, collision: "box", name: "Generated model", type: "prop", preview: false, useBlender: "never" }, { "in/model.glb": model.bytes });
  const res = r.result!;
  const doc = await readEntities(ctx.disk, res.files.entities.sha256);
  const id = idFor(ctx.job.jobId, ctx.stepId);
  const yaw = pl.faceToward ? (Math.atan2(pl.faceToward[0] - pl.position[0], pl.faceToward[1] - pl.position[2]) * 180) / Math.PI : (pl.yawDeg ?? 0);
  const out = emptyOutput("generateModel", "Generating a custom 3D model", ctx.head.revision);
  const idMap = new Map(doc.entities.map((e, i) => [e.id, i === 0 ? id : idFor(ctx.job.jobId, ctx.stepId, String(i))]));
  out.adds = doc.entities.map((e, i) => ({
    ...e,
    id: idMap.get(e.id)!,
    parent: e.parent ? (idMap.get(e.parent) ?? null) : null,
    ...(i === 0 ? { transform: { position: pl.position, rotation: yawQuat(yaw), scale: [1, 1, 1] as V3 } } : {}),
  }));
  out.rootIds = [id];
  out.assets = files.map((f) => ({ hash: f.hash, kind: f.kind }));
  out.files = { entities: res.files.entities.sha256, model: res.files.model.sha256 };
  const b = res.after.bounds;
  const bounds = b ? { min: [pl.position[0] + b.min[0], pl.position[1] + b.min[1], pl.position[2] + b.min[2]] as V3, max: [pl.position[0] + b.max[0], pl.position[1] + b.max[1], pl.position[2] + b.max[2]] as V3 } : null;
  out.anchor = anchorInfo(pl.position, yaw, out.rootIds, {}, bounds);
  if (bounds) out.reads = [spatialRead(bounds)];
  out.flags.expensive = true;
  out.summary = `generated model (${model.provider} task ${model.taskId}), ${res.after.triangles} triangles after optimisation`;
  return out;
};

const optimiseModel: Exec<"optimiseModel"> = async (a, ctx) => {
  const src = ctx.outputs.get(a.fromStep);
  const hash = src?.files["model"];
  if (!src || !hash) throw new ToolError("stepNotReady", `step ${a.fromStep} produced no model`);
  const bytes = await ctx.disk.getBlob(hash);
  const { r, files } = await runWorker(ctx, "optimiseModel", { input: "in/model.glb", ...(a.targetHeight ? { targetHeight: a.targetHeight } : {}), triangleBudget: a.triangleBudget, collision: "box", preview: false, useBlender: "never" }, { "in/model.glb": bytes });
  const res = r.result!;
  const out = emptyOutput("optimiseModel", "Optimising a model", ctx.head.revision);
  out.assets = files.map((f) => ({ hash: f.hash, kind: f.kind }));
  out.files = { model: res.files.model.sha256, entities: res.files.entities.sha256 };
  // Swap the model of the source step's root entity.
  out.changes = src.rootIds.map((id) => ({ op: "set", id, field: "assets.model", value: res.files.model.sha256 }) as Change);
  out.summary = `${res.before.triangles} -> ${res.after.triangles} triangles`;
  return out;
};

function entityTree(state: WorldState, id: string): string[] {
  return [id, ...descendantsOf(state, id)];
}

const editEntities: Exec<"editEntities"> = async (a, ctx) => {
  const st = ctx.view.state;
  const out = emptyOutput("editEntities", "Editing objects", ctx.head.revision);
  const touched = new Set<string>();
  const parts: string[] = [];
  for (const e of a.edits) {
    const ids = ctx.view.resolveTargets(e.target, ctx.lastJob?.roots ?? []);
    for (const id of ids) {
      const ent = getEntity(st, id)!;
      touched.add(id);
      const readGroup = (g: "material" | "transform" | "meta") => out.reads.push({ id, field: g, version: ent.fieldVersions[g] });
      if (e.delete) {
        out.changes.push({ op: "delete", id, cascade: true });
        out.flags.destructive = true;
        readGroup("meta");
        parts.push(`removed ${ent.name}`);
        continue;
      }
      if (e.colour) {
        for (const tid of entityTree(st, id)) {
          const t = getEntity(st, tid)!;
          out.changes.push({ op: "set", id: tid, field: "material.baseColour", before: t.material.baseColour, value: e.colour.toUpperCase() });
          out.inverse.push({ op: "set", id: tid, field: "material.baseColour", value: t.material.baseColour });
          out.reads.push({ id: tid, field: "material", version: t.fieldVersions.material });
        }
        parts.push(`painted ${ent.name} ${e.colour}`);
      }
      if (e.scale || e.move || e.moveTo || e.rotateYawDeg) {
        const t = ent.transform;
        let position: V3 = [t.position[0], t.position[1], t.position[2]];
        let rotation = t.rotation;
        let scale: V3 = [t.scale[0], t.scale[1], t.scale[2]];
        if (e.scale) scale = [scale[0] * e.scale, scale[1] * e.scale, scale[2] * e.scale];
        if (e.move) position = [position[0] + e.move.x, position[1] + e.move.y, position[2] + e.move.z];
        if (e.moveTo) {
          if (ent.parent !== null) throw new ToolError("cannotMoveChild", `${ent.name} is part of another object; move its root instead`);
          const p = ctx.view.resolvePlace(e.moveTo).position;
          position = [p[0], ctx.view.groundY(p[0], p[2]), p[2]];
        }
        if (e.rotateYawDeg) {
          const q = yawQuat(e.rotateYawDeg);
          const [ax, ay, az, aw] = q;
          const [bx, by, bz, bw] = rotation;
          rotation = [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz];
        }
        out.changes.push({ op: "move", id, transform: { position, rotation, scale }, before: { parent: ent.parent, transform: t } });
        out.inverse.push({ op: "move", id, transform: t });
        readGroup("transform");
        if (e.scale) parts.push(`scaled ${ent.name} x${e.scale}`);
        if (e.move || e.moveTo) parts.push(`moved ${ent.name}`);
        if (e.rotateYawDeg) parts.push(`turned ${ent.name}`);
      }
      if (e.rename) {
        out.changes.push({ op: "set", id, field: "name", before: ent.name, value: e.rename });
        out.inverse.push({ op: "set", id, field: "name", value: ent.name });
        readGroup("meta");
        parts.push(`renamed ${ent.name}`);
      }
    }
  }
  if (out.changes.length === 0) throw new ToolError("noEdit", "the edit list changes nothing");
  out.rootIds = [...touched];
  out.publicLabel = out.flags.destructive ? `Removing ${touched.size} object${touched.size > 1 ? "s" : ""}` : `Editing ${touched.size} object${touched.size > 1 ? "s" : ""}`;
  const boxes = [...touched].filter((id) => st.entities[id]).map((id) => boxOf(worldBounds(st, id)));
  const b = aabbUnion(boxes);
  const first = [...touched][0]!;
  const wt = worldTransform(st, first);
  out.anchor = anchorInfo([wt.position[0], wt.position[1], wt.position[2]], null, out.rootIds, {}, b);
  out.summary = parts.join("; ").slice(0, 400);
  return out;
};

const attachBehaviour: Exec<"attachBehaviour"> = async (a, ctx) => {
  const ids = ctx.view.resolveTargets(a.target, ctx.lastJob?.roots ?? []);
  const compiled = await ctx.behaviours.compile({ kind: a.behaviour.kind, params: a.behaviour.params, ...(a.behaviour.document !== undefined ? { document: a.behaviour.document } : {}) });
  await ctx.disk.putBlob("behaviour", compiled.bytes, { mime: "application/json" });
  const out = emptyOutput("attachBehaviour", `Adding a ${prettyKind(a.behaviour.kind)} behaviour`, ctx.head.revision);
  const key = a.key ?? a.behaviour.kind.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) ?? "behaviour";
  for (const id of ids) {
    const ent = getEntity(ctx.view.state, id)!;
    if (ent.behaviours.some((b) => b.key === key)) {
      out.changes.push({ op: "behaviour.detach", id, key });
    }
    out.changes.push({ op: "behaviour.attach", id, behaviour: { key, ref: compiled.ref as `sha256:${string}`, params: a.behaviour.params, enabled: true } });
    out.inverse.push({ op: "behaviour.detach", id, key });
    out.reads.push({ id, field: "behaviours", version: ent.fieldVersions.behaviours });
  }
  out.assets = [{ hash: compiled.ref, kind: "behaviour" }];
  out.rootIds = ids;
  out.summary = `${a.behaviour.kind} on ${ids.length} object(s)${compiled.builtin ? "" : " (opaque document; compiled by the pass-through stub)"}`;
  return out;
};

function docValue(doc: unknown, path: string): unknown {
  let cur: unknown = doc;
  for (const k of path.split(".")) {
    if (cur === null || typeof cur !== "object") return null;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur === undefined ? null : cur;
}

function docSetter(which: "environment" | "rules"): Exec<"setRules"> {
  return async (a, ctx) => {
    const doc = which === "environment" ? ctx.view.state.environment : ctx.view.state.rules;
    const out = emptyOutput(which === "rules" ? "setRules" : "setEnvironment", which === "rules" ? "Changing the game rules" : "Changing the sky and weather", ctx.head.revision);
    for (const c of a.changes) {
      if (!resolveDocPath(which, c.field)) throw new ToolError("invalidField", `${which} has no settable field '${c.field}'`);
      const before = docValue(doc, c.field);
      const change = Change.safeParse({ op: which === "rules" ? "rules.set" : "env.set", field: c.field, before, value: c.value });
      if (!change.success) throw new ToolError("invalidValue", `${c.field}: ${change.error.issues[0]?.message ?? "invalid"}`);
      out.changes.push(change.data);
      out.inverse.push({ op: which === "rules" ? "rules.set" : "env.set", field: c.field, value: before } as Change);
    }
    out.summary = a.changes.map((c) => `${c.field} = ${JSON.stringify(c.value).slice(0, 40)}`).join(", ");
    return out;
  };
}

const undoLastJob: Exec<"undoLastJob"> = async (_a, ctx) => {
  const last = ctx.lastJob;
  if (!last) throw new ToolError("nothingToUndo", "you have no applied agent change in this world to undo");
  const st = ctx.view.state;
  const out = emptyOutput("undoLastJob", "Undoing an earlier agent change", ctx.head.revision);
  for (const id of last.roots) {
    const e = st.entities[id];
    if (!e) continue;
    if (e.author.jobId === last.jobId && e.createdAt > 0) {
      out.changes.push({ op: "delete", id, cascade: true });
      out.reads.push({ id, field: "meta", version: e.fieldVersions.meta });
    }
  }
  for (const c of last.inverse) {
    if ("id" in c && typeof c.id === "string" && !st.entities[c.id]) continue;
    out.changes.push(c);
  }
  if (out.changes.length === 0) throw new ToolError("nothingToUndo", "what your previous agent job made no longer exists");
  out.summary = `reverted ${out.changes.length} change(s) of job ${last.jobId}`;
  out.flags.destructive = out.changes.some((c) => c.op === "delete");
  return out;
};

const simulate: Exec<"simulate"> = async (a, ctx) => {
  const inputs: Record<string, Uint8Array> = {};
  const entityFiles: string[] = [];
  const instanceFiles: Array<{ path: string; radius: number; height: number }> = [];
  const stepIds = [...(a.subject && !a.subject.startsWith("entity:") && !a.subject.startsWith("tag:") ? [a.subject] : []), ...a.include];
  let structureId: string | undefined = a.subject?.startsWith("entity:") ? a.subject.slice(7) : undefined;
  if (a.subject?.startsWith("tag:")) {
    structureId = ctx.view.findTagged(a.subject.slice(4)) ?? undefined;
    if (!structureId) throw new ToolError("tagNotFound", `nothing tagged ${a.subject.slice(4)} exists yet`, { retryable: true });
  }
  for (const sid of stepIds) {
    const o = ctx.outputs.get(sid);
    if (!o) throw new ToolError("stepNotReady", `simulate needs step ${sid}; add it to dependsOn`);
    if (sid === a.subject) structureId = o.rootIds[0];
    if (o.files["entities"]) {
      const p = `in/${sid}-entities.json`;
      inputs[p] = await ctx.disk.getBlob(o.files["entities"]);
      entityFiles.push(p);
    }
    for (const [k, hash] of Object.entries(o.files)) {
      if (!k.startsWith("instances")) continue;
      const p = `in/${sid}-${k}.json`;
      inputs[p] = await ctx.disk.getBlob(hash);
      instanceFiles.push({ path: p, radius: 0.6, height: 4 });
    }
  }
  let scene: ToolArgs<"simulate">["scene"] = { entityFiles, instanceFiles, includeWorld: true };
  // This job's terrain edits (e.g. a levelled castle foundation) are not committed yet, so the world
  // revision would test the un-levelled ground. Simulate inline: pinned terrain + pending edits, and
  // the committed objects around the subject as an entity file.
  const pendingTerrain = stepIds.flatMap((sid) => (ctx.outputs.get(sid)?.changes ?? []).filter((c): c is Extract<Change, { op: "terrain.edit" }> => c.op === "terrain.edit"));
  let inline = false;
  if (pendingTerrain.length) {
    inline = true;
    const st = ctx.view.state;
    const maxSeq = st.terrain.edits.reduce((m, e) => Math.max(m, e.seq), -1);
    const edits = [
      ...st.terrain.edits,
      ...pendingTerrain.map((c, i) => ({ editId: `pending${i}`, seq: maxSeq + 1 + i, revision: Math.max(1, st.revision), operationId: "op_pending", author: { userId: ctx.job.creatorId, via: "agent" as const, jobId: ctx.job.jobId }, edit: c.edit })),
    ];
    const focus = stepIds.map((sid) => ctx.outputs.get(sid)?.anchor?.position).find((p) => p) ?? (structureId ? ctx.view.entityCentre(structureId) : null);
    const nearIds = new Set<string>();
    for (const e of Object.values(st.entities)) {
      if (e.parent !== null || e.pending) continue;
      const c = ctx.view.entityCentre(e.id);
      if (focus && Math.hypot(c[0] - focus[0], c[2] - focus[2]) > 160) continue;
      for (const id of entityTree(st, e.id)) nearIds.add(id);
      if (nearIds.size > 3000) break;
    }
    if (nearIds.size) {
      const contents = [...nearIds].map((id) => {
        const { author: _a, createdAt: _c, updatedAt: _u, version: _v, fieldVersions: _f, lastEdits: _l, ...content } = st.entities[id]!;
        return content;
      });
      inputs["in/world-entities.json"] = new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, kind: "entity-tree", rootId: contents[0]!.id, entities: contents, models: {} }));
      entityFiles.push("in/world-entities.json");
    }
    scene = { entityFiles, instanceFiles, includeWorld: false, terrain: { descriptor: st.terrain.descriptor, edits } };
  }
  let args: ToolArgs<"simulate">;
  switch (a.test) {
    case "entranceUsable":
      args = { test: "entranceUsable", scene, ...(structureId ? { structureId } : {}), anchor: a.anchor, length: a.length, halfWidth: a.halfWidth };
      break;
    case "spawnSafe":
      args = { test: "spawnSafe", scene, ...(structureId ? { points: [ctx.view.resolvePlace(`entity:${structureId}`).position] } : {}) };
      break;
    case "reachability": {
      const spawn = ctx.view.resolvePlace(a.from ?? "player").position;
      const targets = stepIds.flatMap((s) => (ctx.outputs.get(s)?.rootIds ?? []).map((id) => ({ id, position: ctx.outputs.get(s)!.anchor?.position ?? spawn })));
      args = { test: "reachability", scene, spawn, ...(targets.length ? { targets } : {}) };
      break;
    }
    case "bridgeClearance":
      args = { test: "bridgeClearance", scene, from: ctx.view.resolvePlace(a.from ?? "player").position, to: ctx.view.resolvePlace(a.to ?? "hit").position };
      break;
  }
  const { r } = await runWorker(ctx, "simulate", args, inputs, { inlineWorld: inline });
  const res = r.result!;
  const out = emptyOutput("simulate", `Checking ${a.test === "entranceUsable" ? "the entrance is clear" : a.test === "reachability" ? "everything can be reached" : a.test === "spawnSafe" ? "players can stand there safely" : "the crossing works"}`, ctx.head.revision);
  out.check = { test: a.test, pass: res.pass, reason: res.reason, metrics: res.metrics };
  out.summary = `${a.test}: ${res.pass ? "pass" : "FAIL"} - ${res.reason}`.slice(0, 400);
  out.worker = { jobId: r.jobId, ms: r.ms, outcome: r.outcome };
  if (!res.pass) throw new ToolError(`check_${a.test}`, res.reason, { details: { metrics: res.metrics, details: (res as { details?: unknown }).details ?? null, subject: a.subject ?? null, include: a.include, inline } });
  return out;
};

const renderPreview: Exec<"renderPreview"> = async (a, ctx) => {
  const inputs: Record<string, Uint8Array> = {};
  const items: Array<{ glb: string; position: V3 }> = [];
  for (const sid of a.steps) {
    const o = ctx.outputs.get(sid);
    if (!o?.files["model"]) continue;
    const p = `in/${sid}.glb`;
    inputs[p] = await ctx.disk.getBlob(o.files["model"]);
    items.push({ glb: p, position: [0, 0, 0] });
  }
  const { r, files } = await runWorker(ctx, "renderPreview", { items, size: 256 }, inputs);
  const out = emptyOutput("renderPreview", "Rendering a preview", ctx.head.revision);
  out.preview = { images: r.result!.images.map((im) => ({ name: im.name, hash: im.file.sha256 })) };
  out.assets = files.map((f) => ({ hash: f.hash, kind: f.kind }));
  out.summary = `${out.preview.images.length} preview image(s)`;
  return out;
};

const proposeChanges: Exec<"proposeChanges"> = async (a, ctx) => {
  let raw: unknown;
  try {
    raw = JSON.parse(a.changesJson);
  } catch {
    throw new ToolError("invalidInput", "changesJson is not JSON");
  }
  const parsed = z.array(Change).min(1).max(256).safeParse(raw);
  if (!parsed.success) throw new ToolError("invalidChange", parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  const out = emptyOutput("proposeChanges", `Making ${parsed.data.length} change${parsed.data.length > 1 ? "s" : ""}`, ctx.head.revision);
  for (const c of parsed.data) {
    if ("prefab" in c) out.prefabAdds.push(c as AddPrefabChange);
    else if (c.op === "add" && "entity" in c) out.adds.push(c.entity);
    else out.changes.push(c);
    if (c.op === "delete") out.flags.destructive = true;
    if (c.op === "terrain.edit" && terrainEditArea(c) > LARGE_TERRAIN_M2) out.flags.largeTerrain = true;
  }
  out.rootIds = out.adds.filter((e) => e.parent === null).map((e) => e.id);
  out.summary = `${parsed.data.length} raw change(s)`;
  return out;
};

const requestAlternatives: Exec<"requestAlternatives"> = async (a, ctx) => {
  const out = emptyOutput("requestAlternatives", "Considering alternatives", ctx.head.revision);
  out.flags.needsConfirmation = true;
  out.check = { test: "alternatives", pass: false, reason: "notAvailable", metrics: { requested: a.count } };
  out.note = "Generating several alternative versions is not available yet; I can build one version for you to preview and adjust.";
  out.summary = "alternatives: not available yet (typed result, nothing generated)";
  return out;
};

export const ACT_TOOL_DEFS: { [K in ActTool]: ActToolDef<K> } = {
  generateStructure: { name: "generateStructure", permission: "generate", costly: false, args: ActArgs.generateStructure, publicLabel: (a) => `Building a ${prettyKind(a.kind)}`, execute: generateStructure },
  scatterInstances: { name: "scatterInstances", permission: "generate", costly: false, args: ActArgs.scatterInstances, publicLabel: (a) => (a.prototypes[0]?.kind === "plant" ? `Planting about ${a.count} trees` : `Scattering about ${a.count} ${prettyKind(a.prototypes[0]?.kind ?? "item")}s`), execute: scatterInstances },
  composePrefab: { name: "composePrefab", permission: "generate", costly: false, args: ActArgs.composePrefab, publicLabel: (a) => `Placing ${a.parts.length} new structures`, execute: composePrefab },
  placePrefab: { name: "placePrefab", permission: "propose", costly: false, args: ActArgs.placePrefab, publicLabel: (a) => `Placing ${a.count > 1 ? a.count : "a"} ${getPrefab(a.prefab)?.name.toLowerCase() ?? "object"}${a.count > 1 ? "s" : ""}`, execute: placePrefab },
  generateModel: { name: "generateModel", permission: "generate", costly: true, args: ActArgs.generateModel, publicLabel: () => "Generating a custom 3D model", execute: generateModel },
  optimiseModel: { name: "optimiseModel", permission: "generate", costly: false, args: ActArgs.optimiseModel, publicLabel: () => "Optimising a model", execute: optimiseModel },
  editEntities: { name: "editEntities", permission: "propose", costly: false, args: ActArgs.editEntities, publicLabel: (a) => (a.edits.some((e) => e.delete) ? "Removing objects" : "Editing objects"), execute: editEntities },
  attachBehaviour: { name: "attachBehaviour", permission: "propose", costly: false, args: ActArgs.attachBehaviour, publicLabel: (a) => `Adding a ${prettyKind(a.behaviour.kind)} behaviour`, execute: attachBehaviour },
  setRules: { name: "setRules", permission: "propose", costly: false, args: ActArgs.setRules, publicLabel: () => "Changing the game rules", execute: docSetter("rules") },
  setEnvironment: { name: "setEnvironment", permission: "propose", costly: false, args: ActArgs.setEnvironment, publicLabel: () => "Changing the sky and weather", execute: docSetter("environment") as unknown as Exec<"setEnvironment"> },
  undoLastJob: { name: "undoLastJob", permission: "propose", costly: false, args: ActArgs.undoLastJob, publicLabel: () => "Undoing an earlier agent change", execute: undoLastJob },
  simulate: { name: "simulate", permission: "generate", costly: false, args: ActArgs.simulate, publicLabel: () => "Testing the result", execute: simulate },
  renderPreview: { name: "renderPreview", permission: "generate", costly: false, args: ActArgs.renderPreview, publicLabel: () => "Rendering a preview", execute: renderPreview },
  proposeChanges: { name: "proposeChanges", permission: "propose", costly: false, args: ActArgs.proposeChanges, publicLabel: () => "Making changes", execute: proposeChanges },
  requestAlternatives: { name: "requestAlternatives", permission: "propose", costly: true, args: ActArgs.requestAlternatives, publicLabel: () => "Considering alternatives", execute: requestAlternatives },
};

// ---------------------------------------------------------------------------------------------
// Read tools (provider ToolSpecs; in-process, read-only, against the pinned revision)
// ---------------------------------------------------------------------------------------------

const P = z.strictObject({ x: z.number(), z: z.number() });

export function readTools(getView: () => WorldView): AnyToolSpec[] {
  const describe = (v: WorldView, id: string) => {
    const e = v.state.entities[id]!;
    const b = worldBounds(v.state, id);
    const c = v.entityCentre(id);
    return {
      id,
      name: e.name,
      type: e.type,
      tags: e.tags,
      parent: e.parent,
      version: e.version,
      colour: e.material.baseColour,
      centre: c.map((n) => Math.round(n * 10) / 10),
      size: [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]].map((n) => Math.round(n * 10) / 10),
      anchors: Object.keys(e.anchors),
      bearing: v.bearing(c),
      pending: e.pending === true,
    };
  };
  return [
    {
      name: "inspectWorld",
      description: "Read the pinned world: 'summary' (counts, theme, terrain size), 'landmarks' (hilltop, lake, village site, forest sites, spawn with bearings from the player), or 'near' (entities within radius of a place reference). Call before placing things you have not located yet.",
      permission: "read",
      input: z.strictObject({ query: z.enum(["summary", "landmarks", "near"]), near: z.string().max(120).nullable(), radius: z.number().min(1).max(500).nullable() }),
      async execute(i: { query: "summary" | "landmarks" | "near"; near: string | null; radius: number | null }) {
        const v = getView();
        if (i.query === "summary") {
          const ents = v.entities();
          const byType: Record<string, number> = {};
          for (const e of ents) if (e.parent === null) byType[e.type] = (byType[e.type] ?? 0) + 1;
          return { revision: v.state.revision, terrainSizeM: v.terrain.heightfield.size, seaLevel: v.terrain.heightfield.seaLevel, rootEntitiesByType: byType, entityCount: ents.length, theme: v.state.environment };
        }
        if (i.query === "landmarks") {
          const l = v.terrain.landmarks;
          const fmt = (p: readonly number[] | null) => (p ? { x: Math.round(p[0]!), y: Math.round(p[1]! * 10) / 10, z: Math.round(p[2]!), bearing: v.bearing(p) } : null);
          return { hilltop: fmt(l.hilltop), lakeCentre: fmt(l.lakeCentre), villageSite: fmt(l.villageSite), spawn: fmt(l.spawn), forest: l.forestSites.map(fmt), beach: l.beach.map(fmt) };
        }
        const c = v.resolvePlace(i.near ?? "hit").position;
        return { centre: c, entities: v.nearby(c, i.radius ?? 30, 40).map((id) => describe(v, id)) };
      },
    },
    {
      name: "findEntities",
      description: "Find existing entities by name, tag or type, optionally near a place reference. Use it to get ids and versions before editing.",
      permission: "read",
      input: z.strictObject({ name: z.string().max(80).nullable(), tag: z.string().max(32).nullable(), type: z.string().max(32).nullable(), near: z.string().max(120).nullable(), limit: z.number().int().min(1).max(50) }),
      async execute(i: { name: string | null; tag: string | null; type: string | null; near: string | null; limit: number }) {
        const v = getView();
        let ids = Object.keys(v.state.entities);
        if (i.name) ids = ids.filter((id) => v.state.entities[id]!.name.toLowerCase().includes(i.name!.toLowerCase()));
        if (i.tag) ids = ids.filter((id) => v.state.entities[id]!.tags.includes(i.tag!));
        if (i.type) ids = ids.filter((id) => v.state.entities[id]!.type === i.type);
        if (i.near) {
          const c = v.resolvePlace(i.near).position;
          ids.sort((a, b) => Math.hypot(v.entityCentre(a)[0] - c[0], v.entityCentre(a)[2] - c[2]) - Math.hypot(v.entityCentre(b)[0] - c[0], v.entityCentre(b)[2] - c[2]));
        }
        return { entities: ids.slice(0, i.limit).map((id) => describe(v, id)), total: ids.length };
      },
    },
    {
      name: "getTerrainHeight",
      description: "Terrain height (m) and slope (deg) at up to 64 ground points; use to check a spot is buildable (slope under ~20 deg, above water).",
      permission: "read",
      input: z.strictObject({ points: z.array(P).min(1) }),
      async execute(i: { points: Array<{ x: number; z: number }> }) {
        const v = getView();
        const sea = v.terrain.heightfield.seaLevel;
        return { points: i.points.slice(0, 64).map((p) => ({ x: p.x, z: p.z, height: Math.round(v.groundY(p.x, p.z) * 100) / 100, slopeDeg: Math.round(v.slopeDeg(p.x, p.z) * 10) / 10, underwater: v.groundY(p.x, p.z) < sea })) };
      },
    },
    {
      name: "resolveAnchor",
      description: "Resolve a place reference (hit, selection, player, landmark:<name>, entity:<id>[#anchor], tag:<tag>[#anchor], xz:<x>,<z>) to a world position, facing and bearing from the player.",
      permission: "read",
      input: z.strictObject({ ref: z.string().min(1).max(120) }),
      async execute(i: { ref: string }) {
        const v = getView();
        const r = v.resolvePlace(i.ref);
        return { position: r.position.map((n) => Math.round(n * 100) / 100), yawDeg: r.yawDeg, entityId: r.entityId, bearing: v.bearing(r.position), slopeDeg: Math.round(v.slopeDeg(r.position[0], r.position[2]) * 10) / 10 };
      },
    },
    {
      name: "searchAssets",
      description: "Search the curated asset library (prefabs: creatures, vehicles, buildings, props, treasure, markers) and procedural recipe kinds. Use before placePrefab when unsure of an id.",
      permission: "read",
      input: z.strictObject({ query: z.string().min(1).max(120), category: z.string().max(32).nullable(), limit: z.number().int().min(1).max(20) }),
      async execute(i: { query: string; category: string | null; limit: number }) {
        const hits = searchCatalogue(i.query, { ...(i.category ? { category: i.category as never } : {}), limit: i.limit });
        const recipes = listRecipes().filter((r) => i.query.toLowerCase().split(/\s+/).some((w) => r.kind.includes(w) || r.tags.includes(w))).slice(0, 5).map((r) => ({ kind: r.kind, title: r.title }));
        return { prefabs: hits.map((x) => ({ id: x.id, name: x.name, category: x.category, tags: x.tags.slice(0, 8), rideable: x.tags.includes("rideable") })), recipes };
      },
    },
  ];
}
