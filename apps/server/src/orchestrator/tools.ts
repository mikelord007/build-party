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
import { getPrefab, searchAssets as searchCatalogue, listRecipes, shapesBounds } from "@buildparty/procgen";
import {
  type AddPrefabChange,
  type AttributedProposal,
  applyProposal,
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
import type { AssetProvider, GenerateModelImage } from "../assets-provider/provider.js";
import type { ReferenceImageRef } from "./reference-images.js";
import type { ServerPrefabs } from "../world/prefabs.js";
import type { BehaviourCompiler } from "./behaviour.js";
import { behaviourReadTools, decodeDocChanges, docChanges, expandTemplateInput, type TemplateInput } from "./behaviour-tools.js";
import { type ActArgsOf, ActArgs, ACT_TOOLS, type ActTool, parseActArgs } from "./plan.js";
import { classifyVehicle, obstaclesFromWorld, vehiclePreset, vehicleSeat } from "@buildparty/simulation";
import { type StepAnchorInfo, WorldView, aabbUnion } from "./world-view.js";
import type { Workspaces } from "./workspace.js";
import { alternativesFor } from "../alternatives/registry.js"; // --- branching/alternatives
import { rethemeExec } from "./retheme.js";
import { decorateExec } from "./decorate.js";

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
  /**
   * Bounds of the solid parts (walls, towers...) when they differ from `anchor.bounds`, which also
   * covers walkable / trigger parts such as a long approach path or a moat. Used for framing.
   */
  frame?: Box | null;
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
  /** The reference image the player attached to this job (image-to-3D), if any. */
  referenceImage?: ReferenceImageRef | null;
  /** The player's "Detailed 3D models" Settings switch (only matters for ASSET_PROVIDER=livepeer). */
  detailedModels?: boolean;
  progress(fraction: number, label: string | null): void;
  /** Server log line (info). Never pass prompts' secrets, tokens or signed URLs. */
  log?(msg: string, data?: Record<string, unknown>): void;
  /** The branch's live head state / revision (decoration edits read the latest world, not the pinned one). */
  live?: () => WorldState;
  liveRevision?: () => number;
  /**
   * The step resolved where its build will land (before the worker runs): ground position and an
   * estimated placeholder box (half extents on x / z, height above the ground point).
   */
  placed?(position: V3, size: { halfX: number; halfZ: number; height: number; exact?: boolean }): void;
}

/** Announce a resolved placement (estimated footprint radius / height) to the orchestrator. */
function announce(ctx: ExecCtx, position: readonly number[], radius: number, height: number): void {
  try {
    ctx.placed?.([position[0]!, position[1]!, position[2]!], { halfX: radius, halfZ: radius, height: Math.max(0.2, height) });
  } catch {
    /* progress only */
  }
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

/**
 * The world as it will be once this job's finished steps commit: the pinned state plus every
 * completed step's additions (prefabs expanded by the server registry) and edits, applied with the
 * real protocol engine. Behaviours and checks on things an earlier step created resolve against it.
 * A step whose changes do not apply cleanly is left out (its own commit will report the problem).
 */
export function provisionalState(ctx: ExecCtx): WorldState {
  let st = ctx.view.state;
  for (const [sid, o] of ctx.outputs) {
    if (sid === ctx.stepId) continue;
    const changes: Change[] = [...o.adds.map((e) => ({ op: "add", entity: e }) as Change), ...(o.prefabAdds as Change[]), ...o.changes.filter((c) => c.op !== "terrain.edit")];
    if (changes.length === 0) continue;
    const p = {
      schemaVersion: 1,
      operationId: `op-prov-${h(`${ctx.job.jobId}|${sid}`, 16)}`,
      worldId: ctx.job.worldId,
      branchId: ctx.job.branchId,
      baseRevision: st.revision,
      reads: [],
      changes,
      actor: { userId: ctx.job.creatorId, role: "builder", via: "agent", jobId: ctx.job.jobId },
    } as unknown as AttributedProposal;
    const r = applyProposal(st, p, { prefabs: ctx.prefabs.resolve });
    if (r.ok) st = r.state;
  }
  return st;
}

function anchorInfo(position: V3, yawDeg: number | null, rootIds: string[], anchors: Record<string, V3>, bounds: Box | null): StepAnchorInfo {
  return { position, yawDeg, rootIds, anchors, bounds };
}

function placementArgs(ctx: ExecCtx, place: ActArgsOf<"generateStructure">["place"], footprintRadius: number) {
  const pl = ctx.view.resolvePlacement(place, { footprintRadius });
  return { pl, worker: workerPlacement(pl, [pl.position[0], pl.position[2]]) };
}

function workerPlacement(pl: { yawDeg: number | null; faceToward: [number, number] | null }, position: [number, number]) {
  return {
    position,
    ...(pl.faceToward ? { faceToward: pl.faceToward } : {}),
    ...(pl.yawDeg !== null && !pl.faceToward ? { yawDeg: pl.yawDeg } : {}),
    snap: "ground" as const,
  };
}

/**
 * Footprint radius (m) assumed for a procedural structure before the worker reports its real
 * bounds; used to keep the build clear of avatars up front. The real bounds are checked after the
 * build and the worker re-runs once further away if an avatar is still inside.
 */
export function structureFootprintRadius(kind: string, params: Record<string, unknown> = {}): number {
  const size = typeof params["size"] === "number" && Number.isFinite(params["size"]) ? (params["size"] as number) : null;
  if (kind === "race-track") return (size ?? 45) * 1.1 + 8;
  const table: Record<string, number> = { castle: 32, village: 40, house: 7, cottage: 7, tower: 5, bridge: 14, windmill: 7, farm: 14, tavern: 9, shop: 7, well: 3, fountain: 4 };
  return size !== null ? Math.max(3, size * 0.75) : (table[kind] ?? 10);
}

/** Footprint radius of a composed prefab from its part offsets. */
function composeFootprintRadius(parts: ReadonlyArray<{ offset: { x: number; z: number } }>): number {
  return Math.max(0, ...parts.map((p) => Math.hypot(p.offset.x, p.offset.z))) + 5;
}

/**
 * World boxes of the solid parts (collision `solid`, shape not `none`) among `ids` and their
 * descendants. Walkable / trigger parts (an approach path, a moat) are not "on top of" anyone.
 */
export function solidBoxesOf(state: WorldState, ids: readonly string[]): Box[] {
  const want = new Set(ids);
  const rootOf = (id: string): string | null => {
    let cur: string | null = id;
    for (let i = 0; cur && i < 64; i++) {
      if (want.has(cur)) return cur;
      cur = state.entities[cur]?.parent ?? null;
    }
    return null;
  };
  return obstaclesFromWorld(state)
    .filter((o) => rootOf(o.id) !== null)
    .map((o) => boxOf(o.bounds));
}

/** Solid boxes of a step's additions, applied to the pinned world with the real protocol engine. */
function solidBoxesOfAdds(ctx: ExecCtx, adds: EntityContent[]): Box[] {
  if (adds.length === 0) return [];
  const p = {
    schemaVersion: 1,
    operationId: `op-probe-${h(`${ctx.job.jobId}|${ctx.stepId}|avatars`, 16)}`,
    worldId: ctx.job.worldId,
    branchId: ctx.job.branchId,
    baseRevision: ctx.view.state.revision,
    reads: [],
    changes: adds.map((e) => ({ op: "add", entity: e }) as Change),
    actor: { userId: ctx.job.creatorId, role: "builder", via: "agent", jobId: ctx.job.jobId },
  } as unknown as AttributedProposal;
  const r = applyProposal(ctx.view.state, p, { prefabs: ctx.prefabs.resolve });
  if (!r.ok) return [];
  return solidBoxesOf(r.state, adds.filter((e) => e.parent === null).map((e) => e.id));
}

/** Avatar boxes used as scatter obstacles (a standing capsule plus the clearance). */
function avatarObstacles(view: WorldView): Box[] {
  const c = 1.5;
  return view.avatars.map((a) => ({ min: [a[0] - c, a[1] - 1, a[2] - c] as V3, max: [a[0] + c, a[1] + 3, a[2] + c] as V3 }));
}

function terrainEditArea(c: Change): number {
  if (c.op !== "terrain.edit") return 0;
  const r = c.edit.region as unknown as { kind?: string; radius?: number; min?: number[]; max?: number[]; halfExtents?: number[] };
  if (typeof r.radius === "number") return Math.PI * r.radius * r.radius;
  if (r.min && r.max) return Math.abs((r.max[0]! - r.min[0]!) * (r.max[1]! - r.min[1]!));
  const pts = (r as { points?: number[][] }).points;
  if (pts?.length) {
    // True (shoelace) area: a rotated footprint or a long diagonal approach ramp has a far larger
    // axis-aligned box than the ground it actually reshapes.
    let twice = 0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]!, q = pts[(i + 1) % pts.length]!;
      twice += p[0]! * q[1]! - q[0]! * p[1]!;
    }
    return Math.abs(twice) / 2;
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
  const fr = structureFootprintRadius(a.kind, a.params);
  const { pl, worker } = placementArgs(ctx, a.place, fr);
  announce(ctx, pl.position, fr, a.kind === "race-track" || a.kind === "path" ? 3 : Math.min(40, Math.max(4, fr * 0.9)));
  const rootId = idFor(ctx.job.jobId, ctx.stepId);
  const build = (c: ExecCtx, w: typeof worker) =>
    runWorker(c, "generateStructure", {
      recipe: { kind: a.kind, ...(a.seed !== undefined ? { seed: a.seed } : {}), params: a.params },
      rootId,
      // Without levelling there is no pad to grade an approach from, so no ramp / approach path.
      placement: a.levelGround ? w : { ...w, approach: false as const },
      lods: true,
      preview: false,
    });
  let { r, files } = await build(ctx, worker);
  let doc = await readEntities(ctx.disk, r.result!.files.entities.sha256);
  // The footprint was an estimate: if a solid part still covers an avatar, build once more further away.
  const shift = ctx.view.avatarShiftFor(solidBoxesOfAdds(ctx, doc.entities));
  if (shift[0] !== 0 || shift[1] !== 0) {
    const moved = workerPlacement(pl, [worker.position[0] + shift[0], worker.position[1] + shift[1]]);
    ({ r, files } = await build({ ...ctx, attempt: ctx.attempt + 100 }, moved));
    doc = await readEntities(ctx.disk, r.result!.files.entities.sha256);
    if (solidBoxesOfAdds(ctx, doc.entities).some((b) => ctx.view.avatarsIn(b).length)) throw new ToolError("noClearSpot", `the ${a.kind} would cover a player`, { hint: "pick an open spot away from the players" });
  }
  const res = r.result!;
  const out = emptyOutput("generateStructure", `Building a ${prettyKind(a.kind)}`, ctx.head.revision);
  out.adds = doc.entities.map((e, i) => (i === 0 && a.name ? { ...e, name: a.name } : e));
  if (!out.adds[0]?.tags.includes(a.kind) && out.adds[0] && out.adds[0].tags.length < 16) out.adds[0] = { ...out.adds[0], tags: [...out.adds[0].tags, a.kind.slice(0, 32)] };
  out.rootIds = [res.rootId];
  out.assets = files.map((f) => ({ hash: f.hash, kind: f.kind }));
  out.files = { entities: res.files.entities.sha256, model: res.files.model.sha256, recipe: res.files.recipe.sha256 };
  const bounds = boxOf(res.bounds.world);
  const anchors: Record<string, V3> = {};
  for (const [k, v] of Object.entries(res.anchors)) anchors[k] = [v.position[0], v.position[1], v.position[2]];
  out.anchor = anchorInfo([res.transform.position[0], res.transform.position[1], res.transform.position[2]], res.placement?.yawDeg ?? null, out.rootIds, anchors, bounds);
  out.frame = aabbUnion(solidBoxesOfAdds(ctx, out.adds));
  out.reads = [spatialRead(bounds)];
  // Commit every terrain edit placement proposed (foundation flatten, graded approach ramp, path
  // paint, ...), in order: the model (and its draped approach path) was built on exactly that ground.
  const terrainEdits = a.levelGround ? ((res.placement?.terrainEdits ?? []) as Change[]) : [];
  const flatten = terrainEdits.some((c) => c.op === "terrain.edit" && c.edit.kind === "flatten");
  const ramp = terrainEdits.some((c) => c.op === "terrain.edit" && c.edit.kind === "ramp");
  for (const c of terrainEdits) {
    out.changes.push(c);
    if (terrainEditArea(c) > LARGE_TERRAIN_M2) out.flags.largeTerrain = true;
  }
  const overlaps = res.placement?.overlaps ?? [];
  out.summary = `${prettyKind(a.kind)} with ${res.entityCount} parts at ${pl.label} (${res.stats.triangles} triangles)${flatten ? ", ground levelled" : ""}${ramp && res.placement?.approach ? `, ${Math.round(res.placement.approach.lengthM)} m approach ramp` : ""}${overlaps.length ? `; overlaps ${overlaps.map((o) => o.name).join(", ")}` : ""}`;
  if (overlaps.length) throw new ToolError("placementOverlap", `the ${a.kind} would overlap ${overlaps.map((o) => `${o.name} (${o.id})`).join(", ")}`, { hint: "move it (relation/distance) or pick a clear spot", details: { overlaps, position: pl.position } });
  out.worker = { jobId: r.jobId, ms: r.ms, outcome: r.outcome };
  return out;
};

const scatterInstances: Exec<"scatterInstances"> = async (a, ctx) => {
  const centre = ctx.view.resolvePlace(a.around).position;
  announce(ctx, centre, a.radius, 10);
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
    // Earlier steps' builds and every known avatar (no tree grows on a player).
    obstacles: [...stepObstacles(ctx, ctx.stepId), ...avatarObstacles(ctx.view)].map((b) => ({ min: b.min, max: b.max })),
    batchId,
    groupName: a.name,
  });
  const res = r.result!;
  const doc = await readEntities(ctx.disk, res.entities.sha256);
  const variant = String(a.prototypes[0]?.params["variant"] ?? a.prototypes[0]?.kind ?? "item");
  const out = emptyOutput("scatterInstances", a.prototypes[0]?.kind === "plant" ? `Planting ${res.placed} ${variant} trees` : `Scattering ${res.placed} ${prettyKind(variant)}s`, ctx.head.revision);
  // Link each batch entity to its instance document (the client draws the instances from it and the
  // commit manifest lists it, so the asset gateway serves it). Without this link a networked client
  // only had the batch's single prototype model, drawn at the origin / as a placeholder.
  const instancesOf: Record<string, string> = Object.fromEntries(res.batches.map((b) => [b.batch, b.instances.sha256]));
  out.adds = doc.entities.map((e) => {
    const inst = e.assets.instancing;
    const hash = inst ? instancesOf[inst.batch] : undefined;
    return inst && hash && !inst.instances ? { ...e, assets: { ...e.assets, instancing: { ...inst, instances: hash as never } } } : e;
  });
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
  const cr = composeFootprintRadius(a.parts);
  const { pl, worker } = placementArgs(ctx, a.place, cr);
  announce(ctx, pl.position, cr, 10);
  const rootId = idFor(ctx.job.jobId, ctx.stepId);
  const build = (c: ExecCtx, w: typeof worker) => runWorker(c, "composePrefab", {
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
    placement: w,
    preview: false,
  });
  let { r, files } = await build(ctx, worker);
  let doc = await readEntities(ctx.disk, r.result!.files.entities.sha256);
  const shift = ctx.view.avatarShiftFor(solidBoxesOfAdds(ctx, doc.entities));
  if (shift[0] !== 0 || shift[1] !== 0) {
    ({ r, files } = await build({ ...ctx, attempt: ctx.attempt + 100 }, workerPlacement(pl, [worker.position[0] + shift[0], worker.position[1] + shift[1]])));
    doc = await readEntities(ctx.disk, r.result!.files.entities.sha256);
    if (solidBoxesOfAdds(ctx, doc.entities).some((b) => ctx.view.avatarsIn(b).length)) throw new ToolError("noClearSpot", `${a.name} would cover a player`, { hint: "pick an open spot away from the players" });
  }
  const res = r.result!;
  const out = emptyOutput("composePrefab", `Placing ${a.parts.length} new structures`, ctx.head.revision);
  out.adds = doc.entities;
  out.rootIds = [res.rootId];
  out.assets = files.map((f) => ({ hash: f.hash, kind: f.kind }));
  out.files = { entities: res.files.entities.sha256 };
  const t = res.transform.position;
  const bounds = boxOf({ min: [res.bounds.min[0], res.bounds.min[1], res.bounds.min[2]], max: [res.bounds.max[0], res.bounds.max[1], res.bounds.max[2]] });
  out.anchor = anchorInfo([t[0], t[1], t[2]], res.placement?.yawDeg ?? null, out.rootIds, {}, bounds);
  out.frame = aabbUnion(solidBoxesOfAdds(ctx, out.adds));
  out.reads = [spatialRead(bounds)];
  out.summary = `${a.parts.length} parts at ${pl.label}; gaps ${res.gaps.map((g) => `${g.a}-${g.b} ${g.gap.toFixed(1)} m`).join(", ") || "none checked"}`;
  out.worker = { jobId: r.jobId, ms: r.ms, outcome: r.outcome };
  return out;
};

/**
 * An arbitrary object modelled from primitives (worker `composeShapes`, procgen recipe `shapes`):
 * placed like a small structure (ground snap, facing, clear of avatars), never levels the ground.
 */
const composeShapes: Exec<"composeShapes"> = async (a, ctx) => {
  const lb = shapesBounds(a.parts);
  const radius = (Math.hypot(lb.max[0] - lb.min[0], lb.max[2] - lb.min[2]) / 2) * a.scale + 0.5;
  const { pl, worker } = placementArgs(ctx, a.place, radius);
  announce(ctx, pl.position, radius - 0.5, (lb.max[1] - lb.min[1]) * a.scale);
  const rootId = idFor(ctx.job.jobId, ctx.stepId);
  const build = (c: ExecCtx, w: typeof worker) => runWorker(c, "composeShapes", { name: a.name, parts: a.parts, scale: a.scale, rootId, placement: w, lods: true, preview: false });
  let { r, files } = await build(ctx, worker);
  let doc = await readEntities(ctx.disk, r.result!.files.entities.sha256);
  const shift = ctx.view.avatarShiftFor(solidBoxesOfAdds(ctx, doc.entities));
  if (shift[0] !== 0 || shift[1] !== 0) {
    ({ r, files } = await build({ ...ctx, attempt: ctx.attempt + 100 }, workerPlacement(pl, [worker.position[0] + shift[0], worker.position[1] + shift[1]])));
    doc = await readEntities(ctx.disk, r.result!.files.entities.sha256);
    if (solidBoxesOfAdds(ctx, doc.entities).some((b) => ctx.view.avatarsIn(b).length)) throw new ToolError("noClearSpot", `the ${a.name.toLowerCase()} would cover a player`, { hint: "pick an open spot away from the players" });
  }
  const res = r.result!;
  const out = emptyOutput("composeShapes", `Modelling ${articled(a.name)} from simple shapes`, ctx.head.revision);
  out.adds = doc.entities.map((e, i) => (i === 0 ? { ...e, name: a.name, tags: e.tags.length < 16 && !e.tags.includes(tagOf(a.name)) ? [...e.tags, tagOf(a.name)] : e.tags } : e));
  out.rootIds = [res.rootId];
  out.assets = files.map((f) => ({ hash: f.hash, kind: f.kind }));
  out.files = { entities: res.files.entities.sha256, model: res.files.model.sha256, recipe: res.files.recipe.sha256 };
  const bounds = boxOf(res.bounds.world);
  out.anchor = anchorInfo([res.transform.position[0], res.transform.position[1], res.transform.position[2]], res.placement?.yawDeg ?? null, out.rootIds, {}, bounds);
  out.reads = [spatialRead(bounds, 0.25)];
  const overlaps = res.placement?.overlaps ?? [];
  if (overlaps.length) throw new ToolError("placementOverlap", `the ${a.name.toLowerCase()} would overlap ${overlaps.map((o) => `${o.name} (${o.id})`).join(", ")}`, { hint: "move it (relation/distance) or pick a clear spot", details: { overlaps, position: pl.position } });
  const size = [0, 1, 2].map((k) => Math.round((bounds.max[k]! - bounds.min[k]!) * 10) / 10);
  out.summary = `${a.name} modelled from ${a.parts.length} primitive shapes (${size.join(" x ")} m, ${res.stats.triangles} triangles) at ${pl.label}`;
  out.note = `This ${a.name.toLowerCase()} is a simple low-poly version made from ${a.parts.length} basic shapes.`;
  out.worker = { jobId: r.jobId, ms: r.ms, outcome: r.outcome };
  return out;
};

function articled(name: string): string {
  const n = name.trim().toLowerCase();
  return /^(a|an|the|some)\s/.test(n) ? n : `${/^[aeiou]/.test(n) ? "an" : "a"} ${n}`;
}

function tagOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+$/, "").slice(0, 32) || "object";
}

const placePrefab: Exec<"placePrefab"> = async (a, ctx) => {
  const info = getPrefab(a.prefab);
  if (!info) {
    const hits = searchCatalogue(a.prefab, { limit: 5 }).map((x) => x.id);
    throw new ToolError("prefabNotFound", `no library prefab '${a.prefab}'`, { hint: hits.length ? `closest: ${hits.join(", ")}` : "use searchAssets" });
  }
  // `places`: one placement per instance (spread out); otherwise a grid of `count` around `place`.
  const count0 = a.places?.length ?? a.count;
  const one = Math.hypot(info.size[0], info.size[2]) / 2;
  const cols0 = Math.ceil(Math.sqrt(count0));
  const gridHalf = a.places ? 0 : Math.hypot((cols0 - 1) / 2, (Math.ceil(count0 / cols0) - 1) / 2) * a.spacing;
  const pl = ctx.view.resolvePlacement(a.place, { footprintRadius: one + gridHalf });
  const spread = a.places?.map((p) => ctx.view.resolvePlacement(p, { footprintRadius: one })) ?? null;
  const count = spread ? spread.length : a.count;
  const out = emptyOutput("placePrefab", `Placing ${count > 1 ? `${count} ` : "a "}${info.name.toLowerCase()}${count > 1 ? "s" : ""}`, ctx.head.revision);
  const boxes: Box[] = [];
  const yawOf = (q: typeof pl) => (q.faceToward ? (Math.atan2(q.faceToward[0] - q.position[0], q.faceToward[1] - q.position[2]) * 180) / Math.PI : (q.yawDeg ?? 0));
  let yaw = yawOf(pl);
  const cols = Math.ceil(Math.sqrt(count));
  for (let i = 0; i < count; i++) {
    const gx = (i % cols) - (cols - 1) / 2;
    const gz = Math.floor(i / cols) - (Math.ceil(count / cols) - 1) / 2;
    const at = spread?.[i];
    if (at) yaw = yawOf(at);
    const x = at ? at.position[0] : pl.position[0] + gx * a.spacing;
    const z = at ? at.position[2] : pl.position[2] + gz * a.spacing;
    const y = ctx.view.groundY(x, z);
    const id = idFor(ctx.job.jobId, ctx.stepId, count > 1 ? String(i + 1) : "");
    const tpl = ctx.prefabs.resolve(a.prefab, a.params as never, { rootId: id });
    if (!tpl) throw new ToolError("prefabInvalid", `prefab ${a.prefab} rejected the parameters ${JSON.stringify(a.params).slice(0, 120)}`);
    out.prefabAdds.push({
      op: "add",
      id,
      parent: null,
      prefab: a.prefab,
      ...(Object.keys(a.params).length ? { params: a.params as never } : {}),
      ...(a.name ? { name: count > 1 ? `${a.name} ${i + 1}`.slice(0, 80) : a.name } : {}),
      offset: { position: [x, y, z], rotation: yawQuat(yaw), scale: [1, 1, 1] },
    });
    out.rootIds.push(id);
    (out.prefabIds ??= {})[id] = [id, ...(tpl.children ?? []).map((c) => prefabChildId(id, c.key))];
    const s = info.size;
    boxes.push({ min: [x - s[0] / 2, y, z - s[2] / 2], max: [x + s[0] / 2, y + s[1], z + s[2] / 2] });
  }
  const bounds = aabbUnion(boxes);
  if (bounds) {
    const c: V3 = [(bounds.min[0] + bounds.max[0]) / 2, bounds.min[1], (bounds.min[2] + bounds.max[2]) / 2];
    try {
      ctx.placed?.(c, { halfX: (bounds.max[0] - bounds.min[0]) / 2, halfZ: (bounds.max[2] - bounds.min[2]) / 2, height: bounds.max[1] - bounds.min[1], exact: true });
    } catch {
      /* progress only */
    }
  }
  out.anchor = anchorInfo(spread ? (bounds ? [(bounds.min[0] + bounds.max[0]) / 2, pl.position[1], (bounds.min[2] + bounds.max[2]) / 2] : pl.position) : pl.position, yaw, out.rootIds, {}, bounds);
  // Spread instances read only their own footprints (not the whole area between them).
  if (spread) out.reads = boxes.map((b) => spatialRead(b, 0.25));
  else if (bounds) out.reads = [spatialRead(bounds, 0.25)];
  out.summary = spread ? `${count} x ${info.name} spread out (${spread.map((p) => p.label).filter((l, i, all) => all.indexOf(l) === i).join(", ")})` : `${count} x ${info.name} at ${pl.label}`;
  return out;
};

/** The job's own reference image ("job" or its hash; nothing else may be named) read from the world disk. */
async function referenceImageBytes(want: string, ctx: ExecCtx): Promise<GenerateModelImage> {
  const ref = ctx.referenceImage;
  if (!ref) throw new ToolError("invalidInput", "no reference image is attached to this request", { hint: "drop referenceImage and describe the model in prompt" });
  if (want !== "job" && want !== ref.hash) throw new ToolError("invalidInput", 'referenceImage must be "job" (the picture attached to this request)', { hint: 'use referenceImage:"job"' });
  if (!ctx.assets.supportsImage || !ctx.assets.configured) {
    // Fail before reading the bytes: only an image-capable provider can turn a picture into a model.
    return { bytes: new Uint8Array(0), mime: ref.mime };
  }
  try {
    return { bytes: await ctx.disk.getBlob(ref.hash, ref.blobKind), mime: ref.mime };
  } catch {
    throw new ToolError("missingDependency", "the attached reference image is no longer stored; upload it again", { details: { feature: "imageTo3D" } });
  }
}

/** Detailed-model failures that build the plan's simple composeShapes fallback instead of failing the step. */
const DETAILED_FALLBACK_CODES = new Set(["providerBudget", "providerNotSignedIn", "providerNotConfigured", "providerUnavailable", "providerTimeout", "providerTaskFailed", "providerPriceTooHigh", "providerDownload", "modelInvalid"]);

/** Honest one-liner for a fallback (never names the gateway; names the model only when it was asked to work). */
function fallbackNote(err: ToolError | null, modelName: string, what: string): string {
  const simple = `here's a simple low-poly ${what} made from basic shapes`;
  if (!err) return `Here's a simple low-poly ${what} made from basic shapes.`;
  const reason = (err.extra.details as { reason?: string } | undefined)?.reason;
  if (err.code === "providerBudget" && reason === "userCount") return `You've used today's detailed models, so ${simple}.`;
  if (err.code === "providerBudget") return `Detailed models are paused for today, so ${simple}.`;
  if (err.code === "providerNotSignedIn" || err.code === "providerNotConfigured") return `Detailed models aren't available right now, so ${simple}.`;
  if (err.code === "providerTimeout") return `${modelName} took too long, so ${simple}.`;
  if (err.code === "providerPriceTooHigh") return `That detailed model would cost more than this server allows, so ${simple}.`;
  return `${modelName} couldn't make the detailed model this time, so ${simple}.`;
}

/** Build generateModel's simple fallback (composeShapes parts the planner supplied). */
async function generateFallback(a: Parameters<Exec<"generateModel">>[0], ctx: ExecCtx, err: ToolError | null): Promise<StepOutput> {
  if (!a.fallback) {
    if (err) throw err;
    throw new ToolError("providerNotConfigured", "detailed 3D models are not available for this request", { hint: "model the object from primitives with composeShapes" });
  }
  ctx.log?.("generated model fallback", { provider: ctx.assets.id, reason: err ? err.code : ctx.detailedModels === true ? "unavailable" : "detailedModelsOff", ...(err ? { detail: (err.extra.details as { reason?: string } | undefined)?.reason ?? null } : {}) });
  ctx.progress(0.1, "Building a simple version");
  const out = await composeShapes({ name: a.fallback.name, parts: a.fallback.parts, scale: a.fallback.scale, place: a.place }, ctx);
  out.tool = "generateModel";
  out.note = fallbackNote(err, ctx.assets.displayName, a.fallback.name.toLowerCase()).slice(0, 300);
  out.summary = `simple fallback for a detailed model (${err ? err.code : "detailed models off"}): ${out.summary}`;
  return out;
}

const generateModel: Exec<"generateModel"> = async (a, ctx) => {
  if (ctx.assets.id !== "livepeer") return generateModelWith(a, ctx);
  // Detailed (paid) models: only when the player switched them on AND sign-in / budget allow.
  if (ctx.detailedModels !== true) return generateFallback(a, ctx, null);
  const av = await ctx.assets.availability(ctx.job.creatorId).catch(() => null);
  if (!av?.textTo3D) {
    const code = av?.reason === "dailyCap" || av?.reason === "userCount" ? "providerBudget" : "providerNotSignedIn";
    return generateFallback(a, ctx, new ToolError(code, av?.message ?? "detailed models are unavailable", { details: { reason: av?.reason } }));
  }
  try {
    return await generateModelWith(a, ctx);
  } catch (err) {
    if (err instanceof ToolError && a.fallback && DETAILED_FALLBACK_CODES.has(err.code)) return generateFallback(a, ctx, err);
    throw err;
  }
};

/**
 * World name of a generated model: the planner's `name`, else its fallback's name, else the head of
 * the prompt ("a bright red fire hydrant, low poly, game asset" -> "Bright red fire hydrant").
 */
export function generatedModelName(a: { prompt: string; name?: string | undefined; fallback?: { name: string } | undefined }): string {
  const given = (a.name ?? a.fallback?.name ?? "").trim();
  if (given) return given.slice(0, 80);
  const head = a.prompt
    .split(/[,.;:\n(]|\s+-\s+|\b(?:with|in|on|for|that|which|low[\s-]?poly|stylised|stylized|game asset|3d model)\b/i)[0]!
    .replace(/^\s*(?:a|an|the|one|some)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .slice(0, 5)
    .join(" ");
  return head ? (head[0]!.toUpperCase() + head.slice(1)).slice(0, 80) : "Model";
}

const generateModelWith: Exec<"generateModel"> = async (a, ctx) => {
  if (a.rideable && !classifyVehicle(a.prompt)) {
    // A generated static mesh is never a rideable creature: use a rigged library creature instead.
    // (Generated vehicles stay as generated: the plan's vehicle behaviour makes them drivable.)
    const hit = searchCatalogue(a.prompt, { tags: ["rideable"], limit: 1 })[0] ?? searchCatalogue("rideable mount", { limit: 1 })[0];
    if (!hit) throw new ToolError("noRideablePrefab", "no rigged rideable prefab matches", { hint: "use placePrefab with dragon, horse or whale" });
    const out = await placePrefab({ prefab: hit.id, params: {}, place: a.place, count: 1, spacing: 4 }, ctx);
    out.tool = "generateModel";
    out.note = `Generated 3D models can't be ridden, so I used the rigged ${hit.name.toLowerCase()} from the library instead.`;
    return out;
  }
  const pl0 = ctx.view.resolvePlacement(a.place, { footprintRadius: a.targetHeight * 0.6 + 1 });
  announce(ctx, pl0.position, a.targetHeight * 0.6, a.targetHeight);
  const image = a.referenceImage ? await referenceImageBytes(a.referenceImage, ctx) : undefined;
  const model = await ctx.assets.generateModel({ jobId: ctx.job.jobId, stepId: ctx.stepId, userId: ctx.job.creatorId, prompt: a.prompt, ...(image ? { image } : {}), signal: ctx.signal, deadlineAt: ctx.deadlineAt, onProgress: (f, l) => ctx.progress(f * 0.7, l) });
  const generated = model.provider === "livepeer";
  const vehicle = generated && !!classifyVehicle(a.prompt);
  if (generated) ctx.progress(0.72, "Optimising the detailed model");
  const name = generatedModelName(a);
  let worker: Awaited<ReturnType<typeof runWorker<"optimiseModel">>>;
  try {
    worker = await runWorker(
      ctx,
      "optimiseModel",
      generated
        ? // Mandatory optimisation of a raw generated mesh (often 1M+ triangles, 2K textures): meshoptimizer
          // decimation, texture baked into vertex colours (the client renders world models untextured),
          // scaled, grounded, and for vehicles the longest horizontal axis turned to +z (= forward).
          { input: "in/model.glb", pipeline: "generated", textures: "bake", alignLongestAxis: vehicle ? "z" : "none", targetHeight: a.targetHeight, triangleBudget: 12_000, collision: "box", name, type: "prop", preview: false, useBlender: "never" }
        : { input: "in/model.glb", targetHeight: a.targetHeight, triangleBudget: 8000, collision: "box", name, type: "prop", preview: false, useBlender: "never" },
      { "in/model.glb": model.bytes },
    );
  } catch (err) {
    // The paid model arrived but could not be made world-ready: let the caller build the fallback.
    if (generated && err instanceof ToolError && err.code !== "cancelled") throw new ToolError("modelInvalid", `the detailed model could not be optimised: ${err.message}`.slice(0, 300), { retryable: false });
    throw err;
  }
  const { r, files } = worker;
  const res = r.result!;
  ctx.log?.("generated model optimised", { provider: model.provider, name, trianglesBefore: res.before.triangles, trianglesAfter: res.after.triangles, bytesBefore: model.bytes.byteLength, bytesAfter: res.after.bytes ?? null });
  const doc = await readEntities(ctx.disk, res.files.entities.sha256);
  // The real model size is known now: move it clear of the players if its box still covers one.
  let pl = pl0;
  const lb = res.after.bounds;
  if (lb) {
    const shift = ctx.view.avatarShiftFor([{ min: [pl0.position[0] + lb.min[0], 0, pl0.position[2] + lb.min[2]], max: [pl0.position[0] + lb.max[0], 0, pl0.position[2] + lb.max[2]] }]);
    if (shift[0] !== 0 || shift[1] !== 0) {
      const x = pl0.position[0] + shift[0];
      const z = pl0.position[2] + shift[1];
      pl = { ...pl0, position: [x, ctx.view.groundY(x, z), z], movedForAvatars: true };
    }
  }
  const id = idFor(ctx.job.jobId, ctx.stepId);
  const yaw = pl.faceToward ? (Math.atan2(pl.faceToward[0] - pl.position[0], pl.faceToward[1] - pl.position[2]) * 180) / Math.PI : (pl.yawDeg ?? 0);
  const out = emptyOutput("generateModel", "Generating a custom 3D model", ctx.head.revision);
  const idMap = new Map(doc.entities.map((e, i) => [e.id, i === 0 ? id : idFor(ctx.job.jobId, ctx.stepId, String(i))]));
  out.adds = doc.entities.map((e, i) => ({
    ...e,
    id: idMap.get(e.id)!,
    parent: e.parent ? (idMap.get(e.parent) ?? null) : null,
    // The name the player asked for (an already-deployed worker bundle still writes "Generated model").
    ...(i === 0 ? { name, transform: { position: pl.position, rotation: yawQuat(yaw), scale: [1, 1, 1] as V3 } } : {}),
    // A generated mesh carries its colours baked into vertex colours, which the client MULTIPLIES by
    // material.baseColour: white leaves them untouched (the default #CCCCCC greyed them ~20%), and a
    // later "paint it blue" sets baseColour and tints the model blue while keeping its shading.
    ...(generated ? { material: { ...e.material, baseColour: "#FFFFFF" } } : {}),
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
  if (generated) {
    out.note = (vehicle
      ? `${ctx.assets.displayName} made this model. I turned it so its long side points forward, but the front and back may be swapped: say "turn it around" to flip it.`
      : `${ctx.assets.displayName} made this detailed model.`).slice(0, 300);
  }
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
      if (e.scale || e.scaleAxes || e.move || e.moveTo || e.rotateYawDeg) {
        const t = ent.transform;
        let position: V3 = [t.position[0], t.position[1], t.position[2]];
        let rotation = t.rotation;
        let scale: V3 = [t.scale[0], t.scale[1], t.scale[2]];
        if (e.scale) scale = [scale[0] * e.scale, scale[1] * e.scale, scale[2] * e.scale];
        if (e.scaleAxes) scale = [scale[0] * e.scaleAxes[0], scale[1] * e.scaleAxes[1], scale[2] * e.scaleAxes[2]];
        // Protocol limit: every axis stays within (0, 1000] (and sensible for gameplay).
        if (scale.some((v) => !(v > 0.01) || v > 1000)) throw new ToolError("scaleOutOfRange", `${ent.name} would be scaled to ${scale.map((v) => v.toFixed(2)).join(" x ")}`, { hint: "use a smaller multiplier" });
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
        if (e.scaleAxes) parts.push(`scaled ${ent.name} x${e.scaleAxes.join("/")} (x/y/z)`);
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

const TEMPLATE_LABELS: Record<string, string> = {
  drawbridge: "Rigging the drawbridge",
  patrolCircle: "Setting a patrol route",
  friendlyMount: "Making it rideable",
  grantFlight: "Adding a flight switch",
  treasureHunt: "Setting up a treasure hunt",
  frozenLake: "Freezing the lake",
  race: "Setting up a race",
  obstacleCourse: "Setting up an obstacle course",
  farm: "Setting up a farm game",
  amusementRide: "Starting the ride",
  npcQuest: "Adding a quest",
  teamCapture: "Setting up a team game",
};

function attachChange(out: StepOutput, committed: WorldState, provisional: WorldState, id: string, key: string, ref: string, params: Record<string, unknown>): void {
  if (getEntity(provisional, id)?.behaviours.some((b) => b.key === key)) out.changes.push({ op: "behaviour.detach", id, key });
  out.changes.push({ op: "behaviour.attach", id, behaviour: { key, ref: ref as `sha256:${string}`, params: params as never, enabled: true } });
  out.inverse.push({ op: "behaviour.detach", id, key });
  // Reads only for entities that are already committed (ones an earlier step of this job creates cannot have changed).
  const ent = getEntity(committed, id);
  if (ent) out.reads.push({ id, field: "behaviours", version: ent.fieldVersions.behaviours });
}

/** Template form: expand a game-sdk template, compile every document it produces, attach + set rules. */
async function attachTemplate(a: TemplateInput, ctx: ExecCtx): Promise<StepOutput> {
  const provisional = provisionalState(ctx);
  const view = ctx.view.withState(provisional);
  const { expansion } = expandTemplateInput(a, view, ctx.lastJob?.roots ?? []);
  const out = emptyOutput("attachBehaviour", TEMPLATE_LABELS[a.template] ?? "Adding gameplay", ctx.head.revision);
  const refs = new Map<object, string>();
  const names = new Set<string>();
  for (const b of expansion.behaviours) {
    let ref = refs.get(b.doc);
    if (!ref) {
      // The real SDK compiler (validation, static checks, budgets); diagnostics feed the repair loop.
      const compiled = await ctx.behaviours.compile({ kind: b.doc.name, params: {}, document: b.doc });
      await ctx.disk.putBlob("behaviour", compiled.bytes, { mime: "application/json" });
      ref = compiled.ref;
      refs.set(b.doc, ref);
      if (!out.assets.some((x) => x.hash === ref)) out.assets.push({ hash: ref, kind: "behaviour" });
    }
    names.add(b.doc.name);
    attachChange(out, ctx.view.state, provisional, b.entityId, b.key, ref, b.params);
  }
  const rules = docChanges("rules", provisional, Object.entries(expansion.rules).map(([field, value]) => ({ field, value })));
  const env = docChanges("environment", provisional, Object.entries(expansion.environment).map(([field, value]) => ({ field, value })));
  out.changes.push(...rules.changes, ...env.changes);
  out.inverse.push(...rules.inverse, ...env.inverse);
  const touched = [...new Set(expansion.behaviours.map((b) => b.entityId))];
  out.rootIds = touched;
  const ruleText = Object.entries(expansion.rules).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ");
  out.summary = `${a.template}: ${expansion.behaviours.length} behaviour(s) [${[...names].join(", ")}] on ${touched.length} object(s), compiled by the game SDK${ruleText ? `; rules ${ruleText}` : ""}`.slice(0, 400);
  return out;
}

/** Vehicle kind of an entity from its name, then its tags ("Red tractor", tag `sports-car`); null when it names none. */
export function vehicleKindOf(e: { name: string; tags: readonly string[] }): string | null {
  return classifyVehicle(e.name) ?? e.tags.map((t) => classifyVehicle(t.replace(/-/g, " "))).find((k) => k !== null) ?? null;
}

/**
 * The `vehicle` built-in on a built object: its kind (explicit param, else from its name, else
 * "car") and, when it has none, a `seat` anchor from its own bounds (on / in the body, never in the
 * ground). Returns the instance params.
 */
function prepareVehicle(out: StepOutput, committed: WorldState, provisional: WorldState, id: string, params: Record<string, unknown>): Record<string, unknown> {
  const ent = getEntity(provisional, id);
  if (!ent) return params;
  const given = typeof params["kind"] === "string" && params["kind"] !== "" ? (params["kind"] as string) : null;
  const kind = given ?? vehicleKindOf(ent) ?? "car";
  if (!ent.anchors["seat"]) {
    const seat = vehicleSeat(vehiclePreset(kind)?.kind ?? "car", ent.bounds);
    out.changes.push({ op: "set", id, field: "anchors.seat", before: null, value: { position: seat } } as Change);
    out.inverse.push({ op: "set", id, field: "anchors.seat", value: null } as Change);
    const c = getEntity(committed, id);
    if (c) out.reads.push({ id, field: "anchors", version: c.fieldVersions.anchors });
  }
  return { ...params, kind };
}

const attachBehaviour: Exec<"attachBehaviour"> = async (a, ctx) => {
  if ("template" in a) {
    // "Let me ride it" on a built vehicle (no saddle: not a creature) is the vehicle behaviour, not a creature mount.
    const t = a as TemplateInput;
    if (t.template === "friendlyMount" && t.target) {
      const prov = provisionalState(ctx);
      const ids = ctx.view.withState(prov).resolveTargets(t.target, ctx.lastJob?.roots ?? []);
      const ents = ids.map((id) => getEntity(prov, id)).filter((e): e is NonNullable<typeof e> => !!e);
      if (ents.length && ents.every((e) => !e.anchors["saddle"] && (vehicleKindOf(e) !== null || !e.anchors["seat"]))) {
        return attachBehaviour({ target: t.target, key: "vehicle", behaviour: { kind: "vehicle", params: {} } }, ctx);
      }
    }
    return attachTemplate(t, ctx);
  }
  const provisional = provisionalState(ctx);
  const ids = ctx.view.withState(provisional).resolveTargets(a.target, ctx.lastJob?.roots ?? []);
  const compiled = await ctx.behaviours.compile({ kind: a.behaviour.kind, params: a.behaviour.params, ...(a.behaviour.document !== undefined ? { document: a.behaviour.document } : {}) });
  await ctx.disk.putBlob("behaviour", compiled.bytes, { mime: "application/json" });
  const vehicle = compiled.builtin && a.behaviour.kind === "vehicle";
  const out = emptyOutput("attachBehaviour", vehicle ? "Making it drivable" : `Adding a ${prettyKind(a.behaviour.kind)} behaviour`, ctx.head.revision);
  const key = a.key ?? (a.behaviour.kind.replace(/[^A-Za-z0-9_-]/g, "").replace(/^[^a-z]+/, "").slice(0, 32) || "behaviour");
  const kinds: string[] = [];
  for (const id of ids) {
    const params = vehicle ? prepareVehicle(out, ctx.view.state, provisional, id, a.behaviour.params) : a.behaviour.params;
    if (vehicle) kinds.push(String(params["kind"]));
    attachChange(out, ctx.view.state, provisional, id, key, compiled.ref, params);
  }
  out.assets = [{ hash: compiled.ref, kind: "behaviour" }];
  out.rootIds = ids;
  out.summary = `${a.behaviour.kind}${kinds.length ? ` (${[...new Set(kinds)].join(", ")})` : ""} on ${ids.length} object(s)${compiled.builtin ? " (built-in hook)" : " (document compiled by the game SDK)"}`;
  if (vehicle && ids.length) {
    const verb = vehiclePreset(kinds[0])?.verb ?? "drive";
    const name = getEntity(provisional, ids[0]!)?.name.toLowerCase() ?? "it";
    out.note = `Hop on with E: in Play mode walk up to the ${name} and press E to ${verb} it (WASD to move, E again to get ${verb === "drive" ? "out" : "off"}).`.slice(0, 300);
  }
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
    const fields = decodeDocChanges(a.changes as Array<{ field: string; value?: unknown; valueJson?: string }>);
    for (const c of fields) {
      if (!resolveDocPath(which, c.field)) throw new ToolError("invalidField", `${which} has no settable field '${c.field}'`);
      const before = docValue(doc, c.field);
      const change = Change.safeParse({ op: which === "rules" ? "rules.set" : "env.set", field: c.field, before, value: c.value });
      if (!change.success) throw new ToolError("invalidValue", `${c.field}: ${change.error.issues[0]?.message ?? "invalid"}`);
    }
    // Values are checked against the protocol schema of each path (typed diagnostics for the repair loop).
    const checked = docChanges(which, ctx.view.state, fields);
    out.changes.push(...checked.changes);
    out.inverse.push(...checked.inverse);
    out.summary = fields.map((c) => `${c.field} = ${JSON.stringify(c.value).slice(0, 40)}`).join(", ");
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

const TARGET_TAGS = new Set(["checkpoint", "chest", "treasure"]);

/**
 * Gameplay targets of the steps under test at their real world positions (the job's provisional
 * state): the checkpoint / collectible / chest parts a step built, otherwise each root it created.
 */
function reachabilityTargets(ctx: ExecCtx, stepIds: string[], structureId: string | undefined): Array<{ id: string; position: V3 }> {
  const st = provisionalState(ctx);
  const roots = [...new Set([...stepIds.flatMap((s) => ctx.outputs.get(s)?.rootIds ?? []), ...(structureId ? [structureId] : [])])];
  const out: Array<{ id: string; position: V3 }> = [];
  for (const r of roots) {
    if (!st.entities[r]) continue;
    const tree = entityTree(st, r);
    const marked = tree.filter((id) => {
      const e = st.entities[id]!;
      return e.type === "checkpoint" || e.type === "collectible" || e.tags.some((t) => TARGET_TAGS.has(t));
    });
    const top = marked.filter((id) => !marked.includes(st.entities[id]!.parent ?? ""));
    for (const id of top.length ? top : [r]) {
      const p = worldTransform(st, id).position;
      out.push({ id, position: [p[0], p[1], p[2]] });
    }
  }
  return out.slice(0, 64);
}

const simulate: Exec<"simulate"> = async (a, ctx) => {
  const subjectStep = a.subject && !a.subject.startsWith("entity:") && !a.subject.startsWith("tag:") ? a.subject : null;
  let structureId: string | undefined = a.subject?.startsWith("entity:") ? a.subject.slice(7) : undefined;
  if (a.subject?.startsWith("tag:")) {
    structureId = ctx.view.findTagged(a.subject.slice(4)) ?? undefined;
    if (!structureId) throw new ToolError("tagNotFound", `nothing tagged ${a.subject.slice(4)} exists yet`, { retryable: true });
  }
  const built = await simulateScene(a, ctx, [...(subjectStep ? [subjectStep] : []), ...a.include], structureId);
  structureId = built.structureId;
  const args = simulateArgs(a, ctx, built.scene, built.stepIds, structureId);
  const { r } = await runWorker(ctx, "simulate", args, built.inputs, { inlineWorld: built.inline });
  const res = r.result!;
  const out = emptyOutput("simulate", `Checking ${a.test === "entranceUsable" ? "the entrance is clear" : a.test === "reachability" ? "everything can be reached" : a.test === "spawnSafe" ? "players can stand there safely" : a.test === "trackDriveable" ? "a kart can drive the track" : "the crossing works"}`, ctx.head.revision);
  out.check = { test: a.test, pass: res.pass, reason: res.reason, metrics: res.metrics };
  out.summary = `${a.test}: ${res.pass ? "pass" : "FAIL"} - ${res.reason}`.slice(0, 400);
  out.worker = { jobId: r.jobId, ms: r.ms, outcome: r.outcome };
  if (!res.pass && a.test === "entranceUsable" && a.include.length > 0) {
    // "Is the entrance STILL clear" after this job's included steps (a forest, gate towers): when
    // nothing of theirs blocks the approach and the approach fails the same way without them, the
    // failure is not this job's doing (another builder's chests on the ramp, an earlier dragon...).
    // Repairing the included steps cannot fix that, so report it as unchanged instead of failing.
    const unchanged = await entranceUnchangedByJob(a, ctx, built, res, structureId);
    if (unchanged) {
      out.check = { test: a.test, pass: true, reason: unchanged.reason, metrics: { ...res.metrics, scope: "thisJob", unchangedByThisJob: true, worldPass: false } };
      out.summary = `${a.test}: pass for this job's changes - ${unchanged.reason}`.slice(0, 400);
      out.note = unchanged.note;
      return out;
    }
  }
  if (!res.pass) throw new ToolError(`check_${a.test}`, res.reason, { details: { metrics: res.metrics, details: (res as { details?: unknown }).details ?? null, subject: a.subject ?? null, include: a.include, inline: built.inline } });
  return out;
};

type SimArgs = ActArgsOf<"simulate">;
interface SimScene {
  inputs: Record<string, Uint8Array>;
  scene: ToolArgs<"simulate">["scene"];
  inline: boolean;
  stepIds: string[];
  structureId: string | undefined;
  /** Step id per scene instance file (instance colliders are named `inst<fileIndex>-<n>` by the worker). */
  instanceOwners: string[];
}

/** Worker scene for a check over `stepIds` (their uncommitted builds) on top of the pinned world. */
async function simulateScene(a: SimArgs, ctx: ExecCtx, stepIds: string[], structureId0: string | undefined): Promise<SimScene> {
  let structureId = structureId0;
  const inputs: Record<string, Uint8Array> = {};
  const entityFiles: string[] = [];
  const instanceFiles: Array<{ path: string; radius: number; height: number }> = [];
  const instanceOwners: string[] = [];
  const recipes: NonNullable<ToolArgs<"simulate">["scene"]>["recipes"] = [];
  for (const sid of stepIds) {
    const o = ctx.outputs.get(sid);
    if (!o) throw new ToolError("stepNotReady", `simulate needs step ${sid}; add it to dependsOn`);
    if (sid === a.subject) structureId = o.rootIds[0];
    // Uncommitted mesh-proxy colliders (a race track's draped deck) cannot be resolved by the worker
    // from the pinned world, so walking tests rebuild the structure from its recipe in place.
    if ((a.test === "reachability" || a.test === "trackDriveable") && o.tool === "generateStructure" && o.files["recipe"] && o.anchor && (a.test === "trackDriveable" || o.adds.some((e) => e.collision.shape.kind === "meshProxy"))) {
      const recipe = JSON.parse(new TextDecoder().decode(await ctx.disk.getBlob(o.files["recipe"], "recipe"))) as NonNullable<typeof recipes>[number]["recipe"];
      recipes!.push({ recipe, rootId: o.rootIds[0]!, position: o.anchor.position, yawDeg: o.anchor.yawDeg ?? 0, poses: {} });
    } else if (o.files["entities"]) {
      const p = `in/${sid}-entities.json`;
      inputs[p] = await ctx.disk.getBlob(o.files["entities"]);
      entityFiles.push(p);
    }
    for (const [k, hash] of Object.entries(o.files)) {
      if (!k.startsWith("instances")) continue;
      const p = `in/${sid}-${k}.json`;
      inputs[p] = await ctx.disk.getBlob(hash);
      instanceFiles.push({ path: p, radius: 0.6, height: 4 });
      instanceOwners.push(sid);
    }
  }
  let scene: ToolArgs<"simulate">["scene"] = { entityFiles, instanceFiles, recipes, includeWorld: true };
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
    scene = { entityFiles, instanceFiles, recipes, includeWorld: false, terrain: { descriptor: st.terrain.descriptor, edits } };
  }
  return { inputs, scene, inline, stepIds, structureId, instanceOwners };
}

function simulateArgs(a: SimArgs, ctx: ExecCtx, scene: ToolArgs<"simulate">["scene"], stepIds: string[], structureId: string | undefined): ToolArgs<"simulate"> {
  const recipes = scene?.recipes ?? [];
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
      const targets = reachabilityTargets(ctx, stepIds, structureId);
      const far = targets.reduce((m, t) => Math.max(m, Math.hypot(t.position[0] - spawn[0], t.position[2] - spawn[2])), 0);
      args = { test: "reachability", scene, spawn, ...(targets.length ? { targets } : {}), maxRadius: Math.min(400, Math.max(30, Math.ceil(far + 12))) };
      break;
    }
    case "trackDriveable":
      // A kart drives the centre line through the ordered checkpoints (the track is rebuilt from
      // this job's recipe above, so its uncommitted colliders and checkpoints are in the scene).
      if (!recipes!.length) throw new ToolError("invalidInput", "trackDriveable needs subject: the step that generated the race-track");
      args = { test: "trackDriveable", scene, ...(structureId ? { trackId: structureId } : {}), laps: 1, maxSeconds: 240 };
      break;
    case "bridgeClearance":
      args = { test: "bridgeClearance", scene, from: ctx.view.resolvePlace(a.from ?? "player").position, to: ctx.view.resolvePlace(a.to ?? "hit").position };
      break;
  }
  return args;
}

/**
 * A failed entrance check that this job's included steps did not cause: none of the blockers is
 * theirs (their entities or instances), and the same check WITHOUT them fails too (baseline run).
 * Returns the player-facing reason / note, or null when the included steps are (or may be) at fault.
 */
async function entranceUnchangedByJob(a: SimArgs, ctx: ExecCtx, full: SimScene, res: { pass: boolean; reason: string; metrics: Record<string, unknown> }, structureId: string | undefined): Promise<{ reason: string; note: string } | null> {
  const included = new Set(a.include);
  const ownIds = new Set<string>();
  for (const sid of a.include) for (const e of ctx.outputs.get(sid)?.adds ?? []) ownIds.add(e.id);
  const blockers = (((res as { details?: { blockers?: unknown } }).details?.blockers ?? []) as Array<{ id?: string; name?: string }>).filter((b) => typeof b.id === "string");
  const isOwn = (id: string) => {
    const m = /^inst(\d+)-/.exec(id);
    if (m) return included.has(full.instanceOwners[Number(m[1])] ?? "");
    return ownIds.has(id);
  };
  if (blockers.some((b) => isOwn(b.id!))) return null;
  if (Number(res.metrics["blockers"] ?? 0) > blockers.length) return null; // truncated list: cannot tell
  const subjectStep = full.stepIds.filter((sid) => !included.has(sid));
  const base = await simulateScene(a, ctx, subjectStep, structureId);
  const { r } = await runWorker({ ...ctx, attempt: ctx.attempt + 200 }, "simulate", simulateArgs(a, ctx, base.scene, base.stepIds, base.structureId), base.inputs, { inlineWorld: base.inline });
  if (r.result!.pass) return null;
  const names = [...new Set(blockers.map((b) => b.name ?? b.id!))].slice(0, 4);
  const what = a.include.map((sid) => ctx.outputs.get(sid)?.publicLabel ?? sid).join(", ");
  const by = names.length ? `blocked by ${names.join(", ")}` : `not usable (${res.reason})`;
  return {
    reason: `not caused by this job: the approach is ${by} with or without ${what.toLowerCase() || "this job's changes"}`.slice(0, 300),
    note: `The ${structureId && ctx.view.state.entities[structureId]?.tags.includes("castle") ? "castle " : ""}entrance is ${names.length ? `blocked by ${names.join(", ")}` : "hard to get through"}, but not by what I just added.`.slice(0, 300),
  };
}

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

// --- branching/alternatives: requestAlternatives -> src/alternatives (held-aside variants, never applied here).
const requestAlternatives: Exec<"requestAlternatives"> = async (a, ctx) => {
  const out = emptyOutput("requestAlternatives", "Considering alternatives", ctx.head.revision);
  const service = alternativesFor(ctx.workspaces);
  if (!service) {
    out.flags.needsConfirmation = true;
    out.check = { test: "alternatives", pass: false, reason: "notAvailable", metrics: { requested: a.count } };
    out.note = "Generating several alternative versions is not available on this server; I can build one version for you to preview and adjust.";
    out.summary = "alternatives: not available (typed result, nothing generated)";
    return out;
  }
  // Subject: the latest structure this job built (kind + where it stands).
  const subject = [...ctx.outputs.values()].reverse().find((o) => o.tool === "generateStructure" && o.anchor);
  const kind = subject?.adds[0]?.tags.find((t) => /^[a-z][a-z0-9-]{0,31}$/.test(t) && !["ghost", "pending"].includes(t));
  if (!subject?.anchor || !kind) throw new ToolError("alternativesNeedSubject", "build the structure first, then ask for alternatives of it", { hint: "run generateStructure in an earlier step" });
  try {
    const set = await service.startForJob({ jobId: ctx.job.jobId, userId: ctx.job.creatorId, worldId: ctx.job.worldId, branchId: ctx.job.branchId, kind, count: a.count, target: { position: subject.anchor.position, ...(subject.anchor.yawDeg !== null ? { yawDeg: subject.anchor.yawDeg } : {}) } });
    out.flags.expensive = true;
    out.check = { test: "alternatives", pass: true, reason: "started", metrics: { setId: set.id, requested: a.count, mode: service.mode } };
    out.note = `Generating ${set.variants.length} alternatives side by side; they are held aside (not in the world) until you choose one.`;
    out.summary = `alternatives: set ${set.id} started (${set.variants.length} variants, ${service.mode === "archil" ? "Archil sandbox forks" : "local parallel runners"})`;
    return out;
  } catch (err) {
    const e = err as { status?: number; code?: string; message?: string };
    if (e.code === "highCostConfirmationRequired") throw new ToolError("highCostConfirmationRequired", "alternatives need the high-cost confirmation on the request", { hint: "resubmit with confirmHighCost: true" });
    if (e.code === "rateLimited") throw new ToolError("quotaExceeded", e.message ?? "daily alternatives quota reached");
    throw new ToolError("alternativesFailed", (e.message ?? String(err)).slice(0, 300), { retryable: false });
  }
};
// --- end branching/alternatives

export const ACT_TOOL_DEFS: { [K in ActTool]: ActToolDef<K> } = {
  generateStructure: { name: "generateStructure", permission: "generate", costly: false, args: ActArgs.generateStructure, publicLabel: (a) => `Building a ${prettyKind(a.kind)}`, execute: generateStructure },
  scatterInstances: { name: "scatterInstances", permission: "generate", costly: false, args: ActArgs.scatterInstances, publicLabel: (a) => (a.prototypes[0]?.kind === "plant" ? `Planting about ${a.count} trees` : `Scattering about ${a.count} ${prettyKind(a.prototypes[0]?.kind ?? "item")}s`), execute: scatterInstances },
  composePrefab: { name: "composePrefab", permission: "generate", costly: false, args: ActArgs.composePrefab, publicLabel: (a) => `Placing ${a.parts.length} new structures`, execute: composePrefab },
  composeShapes: { name: "composeShapes", permission: "generate", costly: false, args: ActArgs.composeShapes, publicLabel: (a) => `Modelling ${articled(a.name)} from simple shapes`, execute: composeShapes },
  placePrefab: { name: "placePrefab", permission: "propose", costly: false, args: ActArgs.placePrefab, publicLabel: (a) => `Placing ${a.count > 1 ? a.count : "a"} ${getPrefab(a.prefab)?.name.toLowerCase() ?? "object"}${a.count > 1 ? "s" : ""}`, execute: placePrefab },
  generateModel: { name: "generateModel", permission: "generate", costly: true, args: ActArgs.generateModel, publicLabel: () => "Generating a custom 3D model", execute: generateModel },
  optimiseModel: { name: "optimiseModel", permission: "generate", costly: false, args: ActArgs.optimiseModel, publicLabel: () => "Optimising a model", execute: optimiseModel },
  editEntities: { name: "editEntities", permission: "propose", costly: false, args: ActArgs.editEntities, publicLabel: (a) => (a.edits.some((e) => e.delete) ? "Removing objects" : "Editing objects"), execute: editEntities },
  attachBehaviour: { name: "attachBehaviour", permission: "propose", costly: false, args: ActArgs.attachBehaviour, publicLabel: (a) => ("template" in a ? (TEMPLATE_LABELS[a.template] ?? "Adding gameplay") : `Adding a ${prettyKind(a.behaviour.kind)} behaviour`), execute: attachBehaviour },
  setRules: { name: "setRules", permission: "propose", costly: false, args: ActArgs.setRules, publicLabel: () => "Changing the game rules", execute: docSetter("rules") },
  setEnvironment: { name: "setEnvironment", permission: "propose", costly: false, args: ActArgs.setEnvironment, publicLabel: () => "Changing the sky and weather", execute: docSetter("environment") as unknown as Exec<"setEnvironment"> },
  undoLastJob: { name: "undoLastJob", permission: "propose", costly: false, args: ActArgs.undoLastJob, publicLabel: () => "Undoing an earlier agent change", execute: undoLastJob },
  simulate: { name: "simulate", permission: "generate", costly: false, args: ActArgs.simulate, publicLabel: () => "Testing the result", execute: simulate },
  renderPreview: { name: "renderPreview", permission: "generate", costly: false, args: ActArgs.renderPreview, publicLabel: () => "Rendering a preview", execute: renderPreview },
  proposeChanges: { name: "proposeChanges", permission: "propose", costly: false, args: ActArgs.proposeChanges, publicLabel: () => "Making changes", execute: proposeChanges },
  requestAlternatives: { name: "requestAlternatives", permission: "propose", costly: true, args: ActArgs.requestAlternatives, publicLabel: () => "Considering alternatives", execute: requestAlternatives },
  retheme: { name: "retheme", permission: "generate", costly: false, args: ActArgs.retheme, publicLabel: (a) => `Turning the world ${a.theme === "scifi" ? "sci-fi" : a.theme}`, execute: (a, ctx) => rethemeExec(a, ctx) },
  decorate: { name: "decorate", permission: "generate", costly: false, args: ActArgs.decorate, publicLabel: (a) => (a.mode === "clear" ? "Clearing scenery" : a.species.length ? `Adding ${a.species.slice(0, 2).join(" and ").replace(/-/g, " ")}` : "Decorating the landscape"), execute: (a, ctx) => decorateExec(a, ctx) },
};

// ---------------------------------------------------------------------------------------------
// Read tools (provider ToolSpecs; in-process, read-only, against the pinned revision)
// ---------------------------------------------------------------------------------------------

const P = z.strictObject({ x: z.number(), z: z.number() });

export function readTools(getView: () => WorldView): AnyToolSpec[] {
  return [...worldReadTools(getView), ...behaviourReadTools(getView), checkStepArgsTool];
}

/**
 * Strict dry-run of one step's arguments against the act-tool schema (the same validation plan
 * steps and repairs go through). Errors name the allowed values, e.g. place.relation.
 */
export const checkStepArgsTool: AnyToolSpec = {
  name: "checkStepArgs",
  description: "Validate a plan step's argsJson for an act tool without running it (the same validation the server applies to plan steps and repairs). Returns {ok:true} or an error naming the allowed values. Use when unsure about an argument, e.g. place.relation.",
  permission: "read",
  input: z.strictObject({ tool: z.enum(ACT_TOOLS), argsJson: z.string().max(8000) }),
  async execute(i: { tool: ActTool; argsJson: string }) {
    const r = parseActArgs(i.tool, i.argsJson);
    if (!r.ok) throw new ToolError("invalidInput", `arguments for ${i.tool}: ${r.error}`, { hint: "fix exactly the reported fields and check again" });
    return { ok: true };
  },
};

function worldReadTools(getView: () => WorldView): AnyToolSpec[] {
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
      description: "Search the curated asset library (prefabs: creatures, vehicles, buildings, props, treasure, markers) and procedural recipe kinds. Use before placePrefab when unsure of an id. No good hit: model the object with composeShapes.",
      permission: "read",
      input: z.strictObject({ query: z.string().min(1).max(120), category: z.string().max(32).nullable(), limit: z.number().int().min(1).max(20) }),
      async execute(i: { query: string; category: string | null; limit: number }) {
        const hits = searchCatalogue(i.query, { ...(i.category ? { category: i.category as never } : {}), limit: i.limit });
        const recipes = listRecipes().filter((r) => r.kind !== "shapes" && i.query.toLowerCase().split(/\s+/).some((w) => r.kind.includes(w) || r.tags.includes(w))).slice(0, 5).map((r) => ({ kind: r.kind, title: r.title }));
        return { prefabs: hits.map((x) => ({ id: x.id, name: x.name, category: x.category, tags: x.tags.slice(0, 8), rideable: x.tags.includes("rideable") })), recipes };
      },
    },
  ];
}
