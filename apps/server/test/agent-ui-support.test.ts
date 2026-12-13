/**
 * Server support for the web agent UI (all additive): public AI config, world-creation progress
 * steps (JSON + SSE), template world pieces not counted against the creator's agent limits,
 * clarification candidates, persisted work labels, SSE resume with Last-Event-ID, and the extra
 * "Behind the world" data. FIXTURE planner (deterministic rules, not a model), local storage.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { as, call, newGuest } from "./helpers.js";
import { landmarks, selection, startAgentServer, submit, waitJob, type AgentServer } from "./agents-helpers.js";

function parseSse(text: string): Array<{ id: number | null; event: string; data: any }> {
  return text
    .split(/\n\n/)
    .map((block) => {
      let id: number | null = null;
      let event = "message";
      let data = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("id: ")) id = Number(line.slice(4));
        else if (line.startsWith("event: ")) event = line.slice(7);
        else if (line.startsWith("data: ")) data += line.slice(6);
      }
      return data ? { id, event, data: JSON.parse(data) } : null;
    })
    .filter((x): x is { id: number | null; event: string; data: any } => x !== null);
}

/** Read an SSE response until `enough(events)` or the timeout, then abort. */
async function readSse(url: string, headers: Record<string, string>, enough: (ev: ReturnType<typeof parseSse>) => boolean, timeoutMs = 10_000) {
  const ctl = new AbortController();
  const res = await fetch(url, { headers: { accept: "text/event-stream", ...headers }, signal: ctl.signal });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  const t0 = Date.now();
  try {
    while (Date.now() - t0 < timeoutMs) {
      const r = await Promise.race([reader.read(), new Promise<{ done: true; value: undefined }>((ok) => setTimeout(() => ok({ done: true, value: undefined }), 500))]);
      if (r.value) text += dec.decode(r.value, { stream: true });
      if (enough(parseSse(text))) break;
      if (r.done && r.value === undefined && res.body === null) break;
    }
  } finally {
    ctl.abort();
  }
  return { status: res.status, events: parseSse(text) };
}

describe("agent UI support (template jobs held, no orchestrator loop)", () => {
  let s: AgentServer;
  beforeAll(async () => {
    s = await startAgentServer({ agents: { autoStart: false } });
  }, 120_000);
  afterAll(async () => {
    await s?.stop();
  }, 120_000);

  it("public config: ai.configured + mode labels, no secrets", async () => {
    const r = await call(s.baseUrl, "GET", "/api/config/public");
    expect(r.status).toBe(200);
    expect(r.body.ai).toEqual({ configured: true, provider: "fixture", mode: "fixture", label: expect.stringMatching(/fixture/i) });
    expect(r.body.provenance.ai).toMatchObject({ configured: true, mode: "fixture", fixture: true });
    expect(r.body.provenance.storage).toMatchObject({ provider: "local", mode: "local", modeLabel: expect.stringMatching(/local dev mode.*not Archil/i) });
    expect(JSON.stringify(r.body)).not.toMatch(/sk-ant|apiKey|API_KEY/);
  });

  it("world creation streams disk -> seed -> room -> agent steps; its template pieces don't count against the creator's limits", async () => {
    const owner = await newGuest(s.baseUrl, "Maker");
    const r = await call(s.baseUrl, "POST", "/api/worlds", { title: "Snow Isle", prompt: "a snowy castle island" }, { token: owner.token, headers: { accept: "text/event-stream" } });
    expect(r.status).toBe(200);
    const ev = parseSse(String(r.body));
    expect(ev.filter((e) => e.event === "step").map((e) => [e.data.key, e.data.status])).toEqual([
      ["disk", "done"],
      ["seed", "done"],
      ["room", "done"],
      ["agent", "pending"],
    ]);
    expect(ev.find((e) => e.data.key === "disk")!.data.label).toMatch(/local dev mode/);
    const created = ev.find((e) => e.event === "created")!.data;
    expect(created).toMatchObject({ branchId: "main", revision: 1 });
    expect(created.steps).toHaveLength(4);
    const worldId = created.worldId as string;

    // JSON form returns the same steps.
    const j = await as(s.baseUrl, owner).post("/api/worlds", { title: "Plain" });
    expect(j.status).toBe(201);
    expect(j.body.steps.map((x: any) => x.key)).toEqual(["disk", "seed", "room"]);

    // The creation hook queued its template pieces (the orchestrator loop is off: they stay active).
    let pieces = 0;
    for (let i = 0; i < 100 && pieces === 0; i++) {
      const q = await s.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM agent_job_state s JOIN jobs j ON j.job_id = s.job_id WHERE j.world_id = $1 AND s.kind = 'world_piece'`, [worldId]);
      pieces = q.rows[0]!.n;
      if (!pieces) await new Promise((ok) => setTimeout(ok, 100));
    }
    expect(pieces).toBeGreaterThan(2);
    // Per-user concurrency is 2: both prompts are accepted although > 2 piece jobs are active.
    const sel = selection({ revision: 1, hit: null });
    const a1 = await submit(s.baseUrl, owner, worldId, { prompt: "plant a forest", selection: sel });
    const a2 = await submit(s.baseUrl, owner, worldId, { prompt: "plant a forest", selection: sel });
    expect([a1.r.status, a2.r.status]).toEqual([202, 202]);
    // The limit itself still holds for real prompts.
    const a3 = await submit(s.baseUrl, owner, worldId, { prompt: "plant a forest", selection: sel });
    expect(a3.r.status).toBe(429);
    expect(JSON.stringify(a3.r.body)).toContain("concurrencyUser");
  });
});

describe("agent UI support (running fixture agent)", () => {
  let s: AgentServer;
  beforeAll(async () => {
    s = await startAgentServer();
  }, 120_000);
  afterAll(async () => {
    await s?.stop();
  }, 120_000);

  it("clarification candidates, persisted work labels, Last-Event-ID resume, behind-the-world extras", async () => {
    const owner = await newGuest(s.baseUrl, "Owner");
    const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "UI" });
    const worldId = w.body.worldId as string;
    const lm = await landmarks(s, worldId);

    // Clarification: the candidates are the selected entities (id, label, position).
    const castle = await submit(s.baseUrl, owner, worldId, { prompt: "build a castle on that hill", selection: selection({ revision: w.body.revision, hit: lm.hilltop as [number, number, number] }), baseRevision: w.body.revision });
    const cj = await waitJob(s.baseUrl, owner, worldId, castle.jobId, ["applied"], 240_000);
    const root = cj.result.roots[0] as string;
    const head = (await as(s.baseUrl, owner).get(`/api/worlds/${worldId}`)).body.branches[0].headRevision as number;
    const ver = 1;
    const q = await submit(s.baseUrl, owner, worldId, { prompt: "hmm", selection: selection({ revision: head, selected: [{ id: root, version: ver }] }), baseRevision: head });
    const qj = await waitJob(s.baseUrl, owner, worldId, q.jobId, ["planning"], 60_000).then(async (x) => {
      for (let i = 0; i < 100; i++) {
        const r = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/jobs/${q.jobId}`);
        if (r.body.job.waitingOn === "clarification") return r.body.job;
        await new Promise((ok) => setTimeout(ok, 100));
      }
      return x;
    });
    expect(qj.clarification.candidates).toEqual([{ id: root, label: expect.any(String), position: [expect.any(Number), expect.any(Number), expect.any(Number)] }]);
    const qev = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/jobs/${q.jobId}/events`);
    expect(qev.body.events.find((e: any) => e.kind === "clarification").payload.candidates[0].id).toBe(root);

    // Work labels of the castle job were persisted and come back with the job and in the replay.
    const detail = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/jobs/${castle.jobId}`);
    expect(detail.body.job.workLabels.length).toBeGreaterThan(0);
    expect(detail.body.job.workLabels[0]).toEqual({ stepId: expect.any(String), label: expect.any(String), at: expect.any(String) });
    const replay = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/jobs/${castle.jobId}/events`);
    const persisted = replay.body.events as Array<{ id: number; kind: string }>;
    expect(persisted.some((e) => e.kind === "work")).toBe(true);

    // SSE honours Last-Event-ID: only events after it are replayed.
    const mid = persisted[Math.floor(persisted.length / 2)]!.id;
    const after = persisted.filter((e) => e.id > mid);
    const sse = await readSse(`${s.baseUrl}/api/worlds/${worldId}/jobs/${castle.jobId}/events`, { authorization: `Bearer ${owner.token}`, "last-event-id": String(mid) }, (ev) => ev.filter((e) => e.id !== null).length >= after.length);
    expect(sse.status).toBe(200);
    expect(sse.events.filter((e) => e.id !== null).map((e) => e.id)).toEqual(after.map((e) => e.id));

    // Behind the world: storage mode label, ancestry, saves, agent jobs with sandbox + artifact hashes.
    const b = await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/behind`);
    expect(b.status).toBe(200);
    expect(b.body.storage).toEqual({ provider: "local", mode: "local", modeLabel: expect.stringMatching(/local dev mode.*not Archil/i) });
    expect(b.body.branchAncestry[0]).toMatchObject({ branchId: "main", sourceBranchId: null });
    expect(Array.isArray(b.body.worldAncestry)).toBe(true);
    expect(Array.isArray(b.body.saves)).toBe(true);
    const job = b.body.agentJobs.find((x: any) => x.jobId === castle.jobId);
    expect(job).toMatchObject({ status: "applied", active: false, mine: true });
    expect(job.sandbox).toMatchObject({ provider: "local", providerLabel: expect.stringMatching(/not Archil/), sandboxId: expect.any(String) });
    expect(job.artifacts.length).toBeGreaterThan(0);
    expect(job.artifacts[0].hash).toMatch(/^sha256:/);
    expect(job.workerJobs.length).toBeGreaterThan(0);
    expect(b.body.agentJobs.some((x: any) => x.jobId === q.jobId && x.active)).toBe(true);
    expect(JSON.stringify(b.body)).not.toMatch(/archil cloud disk/i);
  }, 360_000);
});
