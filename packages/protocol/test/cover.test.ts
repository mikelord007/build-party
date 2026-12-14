import { describe, expect, it } from "vitest";
import { CoverLook, type Entity, type WorldState, coverLookOf, createWorldState, releaseCoverUrl } from "../src/index.js";

const ent = (id: string, type: Entity["type"], name: string, extra: Partial<Entity> = {}) => ({ id, type, name, tags: [], group: null, parent: null, ...extra }) as unknown as Entity;

function world(entities: Entity[], patch: (s: WorldState) => WorldState = (s) => s): WorldState {
  return patch(createWorldState({ worldId: "w1", entities }));
}

describe("coverLookOf", () => {
  it("picks the castle as the landmark and adds trees and a dragon (Dragon Keep)", () => {
    const pines = Array.from({ length: 8 }, (_, i) => ent(`p${i}`, "vegetation", "Pine"));
    const look = coverLookOf(world([ent("c", "structure", "Hilltop castle"), ent("d", "mount", "Dragon"), ...pines, ent("s", "spawn", "Castle spawn")]));
    expect(look.motif).toBe("castle");
    expect(look.extras).toEqual(["trees", "dragon"]);
    expect(CoverLook.parse(look)).toEqual(look);
  });

  it("reads sky, time, weather, theme and terrain from the state, and ignores pending / hidden things", () => {
    const look = coverLookOf(
      world([ent("c", "structure", "Castle", { pending: true }), ent("h", "structure", "Tower", { tags: ["hidden"] })], (s) => ({
        ...s,
        environment: { ...s.environment, timeOfDay: 19, weather: { kind: "snow", intensity: 0.8 }, theme: "winter", sky: { zenithColour: "#112233", horizonColour: "#ffaa00" } },
      })),
    );
    expect(look).toMatchObject({ motif: "none", timeOfDay: 19, weather: "snow", theme: "winter", zenith: "#112233", horizon: "#FFAA00", terrain: "island" });
  });

  it("falls back to the game mode for race / treasure worlds", () => {
    const race = coverLookOf(world([], (s) => ({ ...s, rules: { ...s.rules, mode: "race" } })));
    expect(race.motif).toBe("race");
    const hunt = coverLookOf(world([], (s) => ({ ...s, rules: { ...s.rules, mode: "treasureHunt" } })));
    expect(hunt.motif).toBe("treasure");
  });

  it("carries no names or ids", () => {
    const json = JSON.stringify(coverLookOf(world([ent("secret_id_123", "structure", "My secret castle")])));
    expect(json).not.toMatch(/secret/);
  });
});

describe("releaseCoverUrl", () => {
  it("changes with the cover hash", () => {
    const a = releaseCoverUrl("rel_1", `sha256:${"a".repeat(64)}`);
    expect(a).toBe(`/api/releases/rel_1/thumbnail?v=${"a".repeat(16)}`);
    expect(releaseCoverUrl("rel_1", `sha256:${"b".repeat(64)}`)).not.toBe(a);
  });
});
