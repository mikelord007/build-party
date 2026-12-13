/**
 * Fixture data for the static components (dev gallery at /dev/components and unit tests).
 * Every fixture is labelled "Fixture" wherever provenance is shown; none is presented as live output.
 */
import type { GalleryCard, LineageTreeNode } from "@buildparty/protocol";
import type { ConflictOption, GhostPreview, JobView } from "./jobs";
import type { Alternative, BehindData, HistoryRow, PersonRow, PublishCheck } from "./panels";
import type { ScoreRow } from "./playHud";

const steps = [
  { key: "understand", label: "Understand the request", status: "done" as const },
  { key: "plan", label: "Plan: 1 bridge, 2 chains", status: "done" as const },
  { key: "build", label: "Build geometry", status: "active" as const },
  { key: "check", label: "Check it fits and runs", status: "pending" as const },
  { key: "save", label: "Save revision", status: "pending" as const },
];

const base = { steps: [], ownerName: "Priya", ownerSlot: 1, mine: true, provenance: "fixture" as const, progress: 0 };

export const JOB_FIXTURES: JobView[] = [
  { ...base, jobId: "job_fx_queued", title: "Lighthouse", doing: "Waiting to build a lighthouse", state: "queued" },
  { ...base, jobId: "job_fx_planning", title: "Drawbridge", doing: "Thinking about the drawbridge", state: "planning", progress: 0.1 },
  { ...base, jobId: "job_fx_building", title: "Drawbridge", doing: "Building a drawbridge over the moat", state: "generating", progress: 0.62, steps },
  { ...base, jobId: "job_fx_needs", title: "Tower", doing: "Has a question about the tower", state: "needs-input" },
  { ...base, jobId: "job_fx_preview", title: "Drawbridge", doing: "Drawbridge preview is ready", state: "preview", progress: 1 },
  { ...base, jobId: "job_fx_theirs", title: "Forest", doing: "Planting a forest by the lake", state: "generating", progress: 0.3, mine: false, ownerName: "Jonas", ownerSlot: 5 },
  { ...base, jobId: "job_fx_done", title: "Market", doing: "Added a market", state: "applied", progress: 1 },
  {
    ...base,
    jobId: "job_fx_partial",
    title: "Village",
    doing: "Added part of the village",
    state: "partial",
    progress: 1,
    pieces: [
      { name: "Bakery", ok: true },
      { name: "Well", ok: true },
      { name: "Smithy", ok: true },
      { name: "Fence", ok: true },
      { name: "Windmill", ok: false, reason: "The blades came out tangled." },
      { name: "Market", ok: false, reason: "It didn't fit between the houses.", canMove: true },
    ],
  },
  { ...base, jobId: "job_fx_failed", title: "Moat", doing: "Couldn't finish the moat", state: "failed", errorLine: "That didn't work this time. Nothing in your world changed." },
  { ...base, jobId: "job_fx_cancelled", title: "Bridge", doing: "Cancelled the bridge", state: "cancelled" },
  { ...base, jobId: "job_fx_stopping", title: "Wall", doing: "Building a wall", state: "generating", progress: 0.4, stopping: true },
];

export const GHOST_FIXTURE: GhostPreview = { jobId: "job_fx_preview", title: "Drawbridge", description: "A wooden drawbridge with chains across the moat, facing the village.", costFact: "412 triangles", ownerName: "Priya", ownerSlot: 1, mine: true, waitingMinutes: 2 };

export const CONFLICT_FIXTURE: ConflictOption[] = [
  { id: "a", valueWords: "Roof blue", colour: "#3E6FB0", authorName: "Jonas", authorSlot: 5, when: "just now" },
  { id: "b", valueWords: "Roof red", colour: "#B8432F", authorName: "You", authorSlot: 1, when: "just now" },
];

const iso = "2026-12-10T12:00:00.000Z";
export const GALLERY_FIXTURES: GalleryCard[] = [
  { releaseId: "rel_fx_siege", worldId: "wld_fx_siege", title: "Castle siege", thumbnail: null, creatorNames: ["Maya"], mode: "treasureHunt", playCount: 120, remixCount: 4, remix: "withAttribution", publishedAt: iso, remixedFrom: null },
  { releaseId: "rel_fx_race", worldId: "wld_fx_race", title: "Snowy sled race", thumbnail: null, creatorNames: ["Jonas", "Priya"], mode: "race", playCount: 48, remixCount: 0, remix: "none", publishedAt: iso, remixedFrom: { releaseId: "rel_fx_siege", title: "Castle siege" } },
];

export const LINEAGE_FIXTURE: LineageTreeNode = {
  worldId: "wld_fx_origin",
  title: "Medieval island",
  creatorNames: ["Maya"],
  kind: "origin",
  children: [
    { worldId: "wld_fx_here", title: "Castle siege", creatorNames: ["Priya"], kind: "fork", children: [{ worldId: "wld_fx_r1", title: "Night siege", creatorNames: ["Sam"], kind: "remix", children: [] }] },
    { worldId: "wld_fx_r2", title: "Island race", creatorNames: ["Jonas"], kind: "remix", children: [] },
  ],
};

const t0 = Date.UTC(2026, 11, 13, 10, 0, 0);
export const HISTORY_FIXTURE: HistoryRow[] = [
  { operationId: "op_fx_1", revision: 40, label: "Added a drawbridge", userId: "usr_priya", displayName: "Priya", via: "agent", kind: "edit", at: t0 - 3600_000, authorSlot: 1 },
  { operationId: "op_fx_2", revision: 41, label: "Moved Market stall", userId: "usr_priya", displayName: "Priya", via: "manual", kind: "edit", at: t0 - 1800_000, authorSlot: 1, named: "After the drawbridge" },
  { operationId: "op_fx_3", revision: 42, label: "Planted a forest", userId: "usr_jonas", displayName: "Jonas", via: "agent", kind: "edit", at: t0 - 120_000, authorSlot: 5 },
  { operationId: "op_fx_0", revision: 12, label: "Shaped the island", userId: "usr_maya", displayName: "Maya", via: "agent", kind: "edit", at: t0 - 2 * 86400_000, authorSlot: 3 },
];
export const HISTORY_NOW = t0;

export const PEOPLE_FIXTURE: PersonRow[] = [
  { id: "usr_priya", name: "Priya", slot: 1, role: "owner", you: true, status: "Walking around" },
  { id: "usr_jonas", name: "Jonas", slot: 5, role: "builder", status: "Agent is building a forest" },
  { id: "usr_sam", name: "Sam", slot: 7, role: "spectator", status: "Watching" },
];

export const PUBLISH_CHECKS: PublishCheck[] = [
  { label: "Has a title", state: "pass" },
  { label: "Plays without errors (quick test)", state: "pass" },
  { label: "Loads in under 10 seconds on a phone", state: "fail", reason: "Loads in 14 s on a phone. Fewer trees would help." },
  { label: "Content check", state: "running" },
];

export const ALTERNATIVES_FIXTURE: Alternative[] = [
  { letter: "A", name: "Tall and thin", fact: "1,240 triangles", state: "ready" },
  { letter: "B", name: "Wide with a moat", fact: "2,010 triangles", state: "ready" },
  { letter: "C", name: "Ruined", fact: "", state: "building" },
];

export const SCORE_FIXTURE: ScoreRow[] = [
  { id: "usr_priya", name: "Priya", slot: 1, score: 30, you: true, stat: "Fastest lap 0:42" },
  { id: "usr_jonas", name: "Jonas", slot: 5, score: 40, stat: "Most chests" },
  { id: "usr_maya", name: "Maya", slot: 3, score: 10 },
  { id: "usr_sam", name: "Sam", slot: 7, score: 20 },
  { id: "usr_lee", name: "Lee", slot: 2, score: 5 },
];

export const BEHIND_FIXTURE: BehindData = {
  provenance: "fixture",
  revision: 42,
  revisionId: "rev_8f2c41d0a91",
  objects: 184,
  saved: "Saved",
  builders: [
    { name: "Priya (you)", slot: 1, role: "Owner", ping: "42 ms", holding: "Selecting East tower" },
    { name: "Jonas", slot: 5, role: "Builder", ping: "88 ms", holding: "Agent job running" },
  ],
  jobs: JOB_FIXTURES.slice(1, 4),
  providers: [
    { role: "Planning", value: "recorded answers", badge: "fixture" },
    { role: "Geometry", value: "procedural", badge: "local" },
    { role: "Storage", value: "local disk", badge: "local" },
  ],
  checkpoints: [
    { time: "14:02", revision: 41, result: "Saved" },
    { time: "14:05", revision: 42, result: "Skipped: nothing changed" },
  ],
  incidents: [],
  timings: { plan: 1.2, build: 6.8, check: 0.4, save: 0.3, frameMs: 16 },
  validation: [],
};
