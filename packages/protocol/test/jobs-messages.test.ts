import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  type JobEvent,
  type JobRecord,
  type JobStatus,
  CLIENT_MESSAGE_MAX_BYTES,
  CLIENT_RATE_LIMITS,
  CanonicalJsonError,
  ClientMessages,
  JOB_STATUSES,
  JobRecord as JobRecordSchema,
  SERVER_MESSAGE_MAX_BYTES,
  SelectionContext,
  ServerMessages,
  canonicalHashInput,
  canonicalJson,
  contentHashOfJson,
  createJobRecord,
  createWorldState,
  encodedSize,
  nextJobStatus,
  parseClientMessage,
  parseServerMessage,
  sha256Hex,
  transition,
  utf8ByteLength,
  utf8Encode,
} from "../src/index.js";
import { EXAMPLE_PROPOSAL } from "./fixtures.js";

const selection: SelectionContext = {
  revision: 41,
  capturedAt: 1000,
  camera: { position: [0, 10, 20], rotation: [0, 0, 0, 1], fovDeg: 60 },
  ray: { origin: [0, 10, 20], direction: [0, -0.4, -0.9165] },
  hit: { point: [10, 2, -14], normal: [0, 1, 0], kind: "entity", entityId: "castle_01" },
  selected: [{ id: "castle_01", version: 7 }],
  markedGround: null,
  paintedRegion: { polygon: [[0, 0], [10, 0], [10, 10]], bounds: { min: [0, 0, 0], max: [10, 5, 10] } },
  groupSelection: null,
  player: { position: [0, 1, 18], facingYawDeg: 180 },
};

function newJob(): JobRecord {
  return createJobRecord({
    jobId: "job_1",
    creatorId: "usr_alice",
    worldId: "island",
    branchId: "main",
    baseRevision: 41,
    prompt: "build a drawbridge",
    selection,
    provider: { name: "claude" },
    costCategory: "standard",
    now: 1000,
  });
}

function run(job: JobRecord, events: JobEvent[], start = 1000): JobRecord {
  let j = job;
  events.forEach((e, i) => {
    const r = transition(j, e, start + i + 1);
    if (!r.ok) throw new Error(`${e.type} from ${j.status}: ${JSON.stringify(r.error)}`);
    j = r.job;
  });
  return j;
}

describe("job state machine", () => {
  it("walks the happy path with preview", () => {
    const j = run(newJob(), [
      { type: "start", fence: 0 },
      { type: "planned", fence: 0, steps: [{ key: "place", label: "Placing the drawbridge at the castle entrance", status: "pending" }] },
      { type: "progress", fence: 0, step: "place", stepStatus: "active", progress: 0.3 },
      { type: "generated", fence: 0 },
      { type: "validated", fence: 0, preview: true, operationIds: ["op_p1"] },
      { type: "accept" },
      { type: "committed", fence: 0, revision: 43, operationIds: ["op_c1"] },
    ]);
    expect(j.status).toBe("applied");
    expect(j.appliedRevision).toBe(43);
    expect(j.progress).toBe(1);
    expect(j.timings.startedAt).toBe(1001);
    expect(j.timings.endedAt).toBe(1007);
    expect(j.steps[0]?.status).toBe("active");
    expect(JobRecordSchema.safeParse(j).success).toBe(true);
  });

  it("goes straight to committing without preview", () => {
    const j = run(newJob(), [{ type: "start", fence: 0 }, { type: "planned", fence: 0, steps: [] }, { type: "generated", fence: 0 }, { type: "validated", fence: 0, preview: false }]);
    expect(j.status).toBe("committing");
  });

  it("rejects every illegal transition", () => {
    const events: JobEvent[] = [
      { type: "start", fence: 0 },
      { type: "planned", fence: 0, steps: [] },
      { type: "generated", fence: 0 },
      { type: "validated", fence: 0, preview: true },
      { type: "accept" },
      { type: "committed", fence: 0, revision: 1, operationIds: [] },
      { type: "conflict", fence: 0 },
      { type: "retry" },
      { type: "fail", error: { code: "x", message: "x", retryable: true } },
      { type: "cancel" },
      { type: "progress", fence: 0, step: "s", stepStatus: "done" },
    ];
    const legal: Record<JobStatus, string[]> = {
      queued: ["start", "fail", "cancel"],
      planning: ["planned", "fail", "cancel", "progress"],
      generating: ["generated", "fail", "cancel", "progress"],
      validating: ["validated", "conflict", "fail", "cancel", "progress"],
      preview: ["accept", "conflict", "fail", "cancel"],
      committing: ["committed", "conflict", "fail", "progress"],
      applied: [],
      failed: ["retry", "cancel"],
      cancelled: [],
      conflict: ["retry", "cancel"],
    };
    for (const status of JOB_STATUSES) {
      for (const e of events) {
        const allowed = nextJobStatus(status, e) !== null;
        expect(allowed, `${status} + ${e.type}`).toBe(legal[status].includes(e.type));
        if (!allowed) {
          const r = transition({ ...newJob(), status }, e, 2000);
          expect(r.ok).toBe(false);
          if (!r.ok) expect(r.error.code).toBe("illegalTransition");
        }
      }
    }
  });

  it("cancellation bumps the fence so a stale worker cannot commit", () => {
    const running = run(newJob(), [{ type: "start", fence: 0 }]);
    const cancelled = run(running, [{ type: "cancel", reason: "changed my mind" }], 1100);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.fence).toBe(1);
    expect(cancelled.cancelReason).toBe("changed my mind");
    const stale = transition(running, { type: "planned", fence: 0, steps: [] }, 1200);
    expect(stale.ok).toBe(true);
    const staleAfterCancel = transition(cancelled, { type: "planned", fence: 0, steps: [] }, 1200);
    expect(staleAfterCancel.ok).toBe(false);
    if (!staleAfterCancel.ok) expect(staleAfterCancel.error.code).toBe("staleFence");
  });

  it("retries conflicts and retryable failures up to maxRetries, rebasing", () => {
    let j = run(newJob(), [{ type: "start", fence: 0 }, { type: "planned", fence: 0, steps: [] }, { type: "generated", fence: 0 }, { type: "validated", fence: 0, preview: false }, { type: "conflict", fence: 0 }]);
    expect(j.status).toBe("conflict");
    j = run(j, [{ type: "retry", baseRevision: 50 }]);
    expect(j).toMatchObject({ status: "queued", retryCount: 1, fence: 1, baseRevision: 50 });
    j = run(j, [{ type: "start", fence: 1 }, { type: "fail", fence: 1, error: { code: "provider", message: "timeout", retryable: true } }]);
    expect(j.status).toBe("failed");
    expect(j.timings.endedAt).toBeDefined();
    j = run(j, [{ type: "retry" }]);
    expect(j.error).toBeUndefined();
    expect(j.timings.endedAt).toBeUndefined();
    j = run(j, [{ type: "start", fence: 2 }, { type: "fail", fence: 2, error: { code: "provider", message: "timeout", retryable: true } }]);
    const limit = transition(j, { type: "retry" }, 5000);
    expect(!limit.ok && limit.error.code).toBe("retryLimit");
    const fatal = run(newJob(), [{ type: "fail", error: { code: "policy", message: "refused", retryable: false } }]);
    const nr = transition(fatal, { type: "retry" }, 5000);
    expect(!nr.ok && nr.error.code).toBe("notRetryable");
  });

  it("freezes the selection context at submission", () => {
    const j = newJob();
    expect(Object.isFrozen(j.selection)).toBe(true);
    expect(Object.isFrozen(j.selection.selected[0])).toBe(true);
    expect(() => {
      (j.selection.selected as unknown as { id: string }[]).push({ id: "x" });
    }).toThrow();
    const later = run(j, [{ type: "start", fence: 0 }, { type: "planned", fence: 0, steps: [] }]);
    expect(later.selection).toBe(j.selection);
    expect(SelectionContext.safeParse({ ...selection, selected: [{ id: "castle_01" }] }).success).toBe(false);
  });
});

describe("room messages", () => {
  const input = { seq: 1, dt: 1 / 60, move: [0, 1], yawDeg: 90, jump: false, sprint: true, flyUp: false, flyDown: false, interact: false };

  it("parses valid client messages", () => {
    expect(parseClientMessage("player.input", input).ok).toBe(true);
    // Additive flight fields: legacy payloads (above) stay valid; the new ones are optional.
    for (const extra of [{ flyVertical: 0 }, { flyVertical: -1 }, { flyVertical: 1 }, { flyVertical: 0.25, flyHover: true }, { flyHover: false }]) {
      const r = parseClientMessage("player.input", { ...input, ...extra });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.payload).toMatchObject(extra);
    }
    // Worst-case encoded size of a full input still fits the per-message byte budget.
    const worst = { seq: 4294967295, dt: 0.016666666666666666, move: [-0.7071067811865476, -0.7071067811865476], yawDeg: -359.99999999999994, jump: false, sprint: false, flyUp: false, flyDown: false, interact: false, flyVertical: -0.33333333333333331, flyHover: false };
    expect(parseClientMessage("player.input", worst).ok).toBe(true);
    expect(parseClientMessage("edit.propose", EXAMPLE_PROPOSAL).ok).toBe(true);
    expect(parseClientMessage("presence.point", { ray: null, hit: [1, 2, 3], selection: ["castle_01"], workArea: null }).ok).toBe(true);
    expect(parseClientMessage("reserve.acquire", { reservationId: "r1", purpose: "terrain", target: { kind: "region", region: { min: [0, 0, 0], max: [4, 4, 4] } }, ttlMs: 2000 }).ok).toBe(true);
    expect(parseClientMessage("edit.resolve", { operationId: "op_1", choice: "retarget", retargetId: "castle_02" }).ok).toBe(true);
  });

  it("rejects forged identity, unknown types, malformed and oversized payloads", () => {
    const forged = parseClientMessage("edit.propose", { ...EXAMPLE_PROPOSAL, actor: { userId: "usr_owner", role: "owner", via: "manual" } });
    expect(forged.ok).toBe(false);
    if (!forged.ok) expect(forged.error).toBe("invalid");
    expect(parseClientMessage("edit.propose", { ...EXAMPLE_PROPOSAL, compensates: { kind: "undo", operationIds: ["op_x"] } }).ok).toBe(false);
    expect(parseClientMessage("admin.nuke", {})).toEqual({ ok: false, error: "unknownType" });
    expect(parseClientMessage("player.input", { ...input, move: [0, 5] }).ok).toBe(false);
    expect(parseClientMessage("player.input", { ...input, dt: 10 }).ok).toBe(false);
    // Optional flight fields: range / type checked.
    expect(parseClientMessage("player.input", { ...input, flyVertical: 1.5 }).ok).toBe(false);
    expect(parseClientMessage("player.input", { ...input, flyVertical: -1.01 }).ok).toBe(false);
    expect(parseClientMessage("player.input", { ...input, flyVertical: "1" }).ok).toBe(false);
    expect(parseClientMessage("player.input", { ...input, flyVertical: null }).ok).toBe(false);
    expect(parseClientMessage("player.input", { ...input, flyHover: 1 }).ok).toBe(false);
    expect(parseClientMessage("chat.team", { text: "" }).ok).toBe(false);
    const huge = parseClientMessage("chat.team", { text: "x".repeat(5000) });
    expect(huge.ok).toBe(false);
    if (!huge.ok) expect(huge.error).toBe("tooLarge");
    const bigProposal = {
      ...EXAMPLE_PROPOSAL,
      changes: Array.from({ length: 3000 }, (_, i) => ({ op: "set", id: "castle_01", field: "name", value: `name-${"z".repeat(60)}-${i}` })),
    };
    const big = parseClientMessage("edit.propose", bigProposal);
    expect(big.ok).toBe(false);
    if (!big.ok) expect(big.error).toBe("tooLarge");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(parseClientMessage("chat.team", circular).ok).toBe(false);
  });

  it("parses server messages", () => {
    expect(parseServerMessage("world.resync", { mode: "snapshot", state: createWorldState({ worldId: "w" }) }).ok).toBe(true);
    expect(parseServerMessage("reserve.state", { reservationId: "r1", status: "denied", holder: "usr_bob", conflictWith: "r0" }).ok).toBe(true);
    expect(parseServerMessage("round.state", { roundId: "rnd1", phase: "running", remainingMs: 1000, scores: [{ id: "usr_a", kind: "user", score: 3 }] }).ok).toBe(true);
    expect(parseServerMessage("edit.conflict", { operationId: "op_1", report: { status: "conflict", baseRevision: 1, currentRevision: 2, changes: [], reads: [] }, choices: [] }).ok).toBe(false);
  });

  it("exports size and rate limits for every message type", () => {
    for (const t of Object.keys(ClientMessages) as (keyof typeof ClientMessages)[]) {
      expect(CLIENT_MESSAGE_MAX_BYTES[t]).toBeGreaterThan(0);
      expect(CLIENT_RATE_LIMITS[t].tokensPerSec).toBeGreaterThan(0);
      expect(CLIENT_RATE_LIMITS[t].burst).toBeGreaterThanOrEqual(1);
    }
    for (const t of Object.keys(ServerMessages) as (keyof typeof ServerMessages)[]) expect(SERVER_MESSAGE_MAX_BYTES[t]).toBeGreaterThan(0);
    expect(CLIENT_RATE_LIMITS["player.input"].tokensPerSec).toBeGreaterThanOrEqual(60);
    expect(CLIENT_MESSAGE_MAX_BYTES["player.input"]).toBeGreaterThanOrEqual(encodedSize(input));
  });
});

describe("canonical JSON and hashing", () => {
  it("sorts keys recursively and normalises numbers", () => {
    expect(canonicalJson({ b: 1, a: [{ d: -0, c: "x" }], u: undefined })).toBe('{"a":[{"c":"x","d":0}],"b":1}');
    expect(canonicalJson({ a: 1e21, b: 0.1 + 0.2, c: "é\n" })).toBe('{"a":1e+21,"b":0.30000000000000004,"c":"é\\n"}');
    expect(canonicalJson({ z: 1, a: 2 })).toBe(canonicalJson({ a: 2, z: 1 }));
    expect(() => canonicalJson({ a: NaN })).toThrow(CanonicalJsonError);
    expect(() => canonicalJson({ a: new Date(0) })).toThrow(CanonicalJsonError);
    expect(() => canonicalJson([undefined])).toThrow(CanonicalJsonError);
  });

  it("encodes UTF-8 exactly like Buffer", () => {
    for (const s of ["", "abc", "é", "€", "😀 castle", "\u{10FFFF}", "a\uD800b"]) {
      expect(Buffer.from(utf8Encode(s)).equals(Buffer.from(s, "utf8"))).toBe(true);
      expect(utf8ByteLength(s)).toBe(Buffer.byteLength(s, "utf8"));
    }
  });

  it("hashes with WebCrypto identically to node:crypto", async () => {
    const doc = { worldId: "island", entities: { b: 1, a: [1, 2, 3] }, name: "Château 🏰" };
    const bytes = canonicalHashInput(doc);
    const expected = createHash("sha256").update(bytes).digest("hex");
    expect(await sha256Hex(bytes)).toBe(expected);
    expect(await contentHashOfJson(doc)).toBe(`sha256:${expected}`);
    expect(await sha256Hex(new Uint8Array())).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});
