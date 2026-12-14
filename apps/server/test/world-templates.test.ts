/**
 * Template worlds end to end (fixture mode: no model, labelled Template): the Home examples for a
 * snowy race, dragon keep-away and pirate cove each build their own pieces with the real worker,
 * checks and commit service, and every piece applies.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { as, newGuest } from "./helpers.js";
import { startAgentServer, stateOf, waitJob, type AgentServer } from "./agents-helpers.js";

let s: AgentServer;

beforeAll(async () => {
  s = await startAgentServer();
}, 120_000);

afterAll(async () => {
  await s?.stop();
}, 120_000);

async function buildFrom(prompt: string) {
  const owner = await newGuest(s.baseUrl, "Maker");
  const w = await as(s.baseUrl, owner).post("/api/worlds", { title: "Example", prompt });
  expect(w.status).toBe(201);
  const worldId = w.body.worldId as string;
  // The hook submits its pieces one after another: poll until the job list stops growing.
  let jobs: any[] = [];
  let stableSince = 0;
  for (let i = 0; i < 300; i++) {
    const next = (await as(s.baseUrl, owner).get(`/api/worlds/${worldId}/jobs?mine=1`)).body.jobs as any[];
    if (next.length > 0 && next.length === jobs.length) {
      if (!stableSince) stableSince = Date.now();
      else if (Date.now() - stableSince > 1500) break;
    } else stableSince = 0;
    jobs = next;
    await new Promise((r) => setTimeout(r, 100));
  }
  const done = await Promise.all(jobs.map((j) => waitJob(s.baseUrl, owner, worldId, j.jobId, ["applied", "failed"], 240_000)));
  console.log(prompt.slice(0, 30), done.map((j: any) => `${j.prompt.replace("World setup: ", "")}:${j.status}${j.error ? `(${j.error.code}: ${j.error.details?.technical ?? j.error.message})` : ""}`).join(" | "));
  if (done.some((j: any) => j.status === "failed")) console.log(s.logs.filter((l) => /error|fail/i.test(l)).slice(-15).join("\n"));
  for (const j of done) {
    expect(j.provider).toEqual({ name: "template" });
    expect(j.planner.source).toBe("template");
  }
  return { done, state: (await stateOf(s, worldId)).state };
}

const tagged = (state: any, tag: string) =>
  Object.values(state.entities).filter((e: any) => e.parent == null && e.tags.includes(tag));

describe("template worlds from the Home examples", () => {
  it("snowy race: snow, frozen lake, a track with race rules", async () => {
    const { done, state } = await buildFrom("A snowy mountain race: sled down from the peak, first to the frozen lake wins.");
    for (const j of done) expect(j.status).toBe("applied");
    expect(state.environment.weather.kind).toBe("snow");
    expect(state.environment.lakeFrozen).toBe(true);
    expect(state.environment.theme).toBe("winter");
    expect(state.rules.mode).toBe("race");
    expect(tagged(state, "track").length).toBeGreaterThan(0);
  }, 400_000);

  it("dragon keep-away: a rideable dragon and a treasure hunt", async () => {
    const { done, state } = await buildFrom("Dragon keep-away: one player rides the dragon, everyone else hides the treasure chests.");
    for (const j of done) expect(j.status).toBe("applied");
    expect(tagged(state, "dragon").length).toBeGreaterThan(0);
    expect(state.rules.mode).toBe("treasureHunt");
  }, 400_000);

  it("pirate cove: ships, a bridge, a capture flag and tropical palms", async () => {
    const { done, state } = await buildFrom("Pirate cove with two ships, a rope bridge and a capture-the-flag round.");
    for (const j of done) expect(j.status).toBe("applied");
    expect(tagged(state, "ships").length).toBe(2);
    expect(tagged(state, "bridge").length).toBeGreaterThan(0);
    expect(state.environment.theme).toBe("tropical");
    expect(state.rules.mode).toBe("custom");
  }, 400_000);
});
