import { describe, expect, it } from "vitest";
import { AgentApi } from "./api";
import { applyEvent, applyView, emptyModel, parseCandidates, serverCandidates, stepHistory } from "./model";
import { branchLine, shortHash } from "./behind";
import type { AgentEvent, OwnJob } from "./types";

const ownView = (extra: Partial<OwnJob>): OwnJob =>
  ({ jobId: "job_1", creatorId: "u1", worldId: "w", branchId: "main", status: "applied", progress: 1, label: "Castle", provider: { name: "fixture" }, costCategory: "cheap", operationIds: [], appliedRevision: 3, timings: { createdAt: 1, statusAt: 2 }, prompt: "castle", steps: [], error: null, ...extra }) as unknown as OwnJob;

describe("step history survives a refresh", () => {
  it("hydrates from the job detail's workLabels and merges live work events without repeats", () => {
    let m = applyView(emptyModel("job_1", "u1", true), ownView({ workLabels: [{ stepId: "s1", label: "Laying the walls", at: "t1" }, { stepId: "s1", label: "Adding a gate", at: "t2" }, { stepId: "s2", label: "Raising towers", at: "t3" }] }));
    expect(stepHistory(m, "s1")).toEqual(["Laying the walls", "Adding a gate"]);
    // The same label replayed over SSE is not added twice; a new one is.
    m = applyEvent(m, { id: 5, jobId: "job_1", at: "t2", kind: "work", payload: { stepId: "s1", label: "Adding a gate", fraction: 0.5 } });
    m = applyEvent(m, { id: 6, jobId: "job_1", at: "t4", kind: "work", payload: { stepId: "s2", label: "Topping the towers", fraction: 0.9 } });
    expect(stepHistory(m, "s1")).toHaveLength(2);
    expect(stepHistory(m, "s2")).toEqual(["Raising towers", "Topping the towers"]);
    // A list view (no workLabels) keeps what we have.
    m = applyView(m, ownView({}));
    expect(stepHistory(m, "s2")).toHaveLength(2);
  });
});

describe("clarification candidates", () => {
  it("prefers the server's candidates from the event or the job view", () => {
    let m = applyEvent(emptyModel("job_1", "u1", true), { id: 1, jobId: "job_1", at: "", kind: "clarification", payload: { question: "Which tower?", candidates: [{ id: "ent_a", label: "North tower", position: [1, 2, 3] }, { id: 7 }, { id: "ent_b", label: "", position: "nope" }] } } as AgentEvent);
    expect(m.candidates).toEqual([
      { id: "ent_a", label: "North tower", position: [1, 2, 3] },
      { id: "ent_b", label: "Something", position: null },
    ]);
    m = applyView(m, ownView({ status: "planning", clarification: { question: "Which?", answer: null, candidates: [{ id: "ent_c", label: "Gate", position: [0, 0, 0] }] } }));
    expect(m.candidates?.map((c) => c.id)).toEqual(["ent_c"]);
    expect(parseCandidates(undefined)).toBeNull();
  });
  it("numbers server candidates; gone entities keep their position, unknown ones without a position drop", () => {
    const here = new Map([["ent_a", { name: "Tower" }], ["ent_b", { name: "Old name" }]]);
    const list = serverCandidates(
      [
        { id: "ent_a", label: "North tower", position: [1, 2, 3] },
        { id: "ent_gone", label: "Bridge", position: [4, 0, 4] },
        { id: "ent_nowhere", label: "Ghost", position: null },
        { id: "ent_b", label: "Something", position: null },
      ],
      (id) => here.get(id) ?? null,
    );
    expect(list.map((c) => [c.id, c.name])).toEqual([
      ["ent_a", "North tower"],
      ["ent_gone", "Bridge"],
      ["ent_b", "Old name"],
    ]);
    expect(list.every((c) => !c.guess)).toBe(true);
  });
});

/** Minimal EventSource double: records instances, lets the test drive open / error / events. */
class FakeES {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static all: FakeES[] = [];
  readyState = FakeES.CONNECTING;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  private readonly listeners = new Map<string, ((m: MessageEvent) => void)[]>();
  constructor(readonly url: string, readonly init?: EventSourceInit) {
    FakeES.all.push(this);
  }
  addEventListener(k: string, fn: (m: MessageEvent) => void) {
    this.listeners.set(k, [...(this.listeners.get(k) ?? []), fn]);
  }
  close() {
    this.closed = true;
    this.readyState = FakeES.CLOSED;
  }
  emit(kind: string, data: unknown, lastEventId = "") {
    for (const fn of this.listeners.get(kind) ?? []) fn({ type: kind, data: JSON.stringify(data), lastEventId } as MessageEvent);
  }
}

describe("job events stream", () => {
  it("resumes after the last event id, lets the browser retry with Last-Event-ID, and gives up only when closed", () => {
    FakeES.all = [];
    const api = new AgentApi("world_1");
    const got: AgentEvent[] = [];
    let errors = 0;
    let reopened = 0;
    const close = api.stream("job_9", 41, (e) => got.push(e), () => errors++, () => reopened++, FakeES as unknown as typeof EventSource);
    const es = FakeES.all[0]!;
    expect(es.url).toBe("/api/worlds/world_1/jobs/job_9/events?after=41");
    expect(es.init?.withCredentials).toBe(true);
    es.readyState = FakeES.OPEN;
    es.onopen?.();
    es.emit("work", { id: 42, jobId: "job_9", at: "t", kind: "work", payload: { stepId: "s1", label: "Walls" } });
    expect(got[0]).toMatchObject({ id: 42, kind: "work" });
    // A network blip: the browser reconnects by itself (CONNECTING) - not an error for us.
    es.readyState = FakeES.CONNECTING;
    es.onerror?.();
    expect(errors).toBe(0);
    expect(es.closed).toBe(false);
    es.readyState = FakeES.OPEN;
    es.onopen?.();
    expect(reopened).toBe(1);
    // Closed for good (e.g. refused): report it once so the caller reopens with ?after=.
    es.readyState = FakeES.CLOSED;
    es.onerror?.();
    es.onerror?.();
    expect(errors).toBe(1);
    close();
    expect(api.eventsUrl("job_9", 57.9)).toBe("/api/worlds/world_1/jobs/job_9/events?after=57");
  });
});

describe("Behind the world formatting", () => {
  it("shortens hashes and describes branch ancestry", () => {
    expect(shortHash("sha256:0123456789abcdef0123456789abcdef")).toBe("sha256:01234567…cdef");
    expect(shortHash("abc")).toBe("abc");
    const chain = [
      { branchId: "br_2", name: "Try a moat", sourceBranchId: "main", sourceRevision: 4, sourceCheckpointId: null, headRevision: 9, createdAt: "" },
      { branchId: "main", name: "Main", sourceBranchId: null, sourceRevision: null, sourceCheckpointId: null, headRevision: 12, createdAt: "" },
    ];
    expect(branchLine(chain[0]!, chain)).toBe("Try a moat · head 9 · cut from Main at revision 4");
    expect(branchLine(chain[1]!, chain)).toBe("Main · head 12 · the original branch");
  });
});
