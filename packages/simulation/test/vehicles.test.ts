import { beforeAll, describe, expect, it } from "vitest";
import { PhysicsWorld, type VehicleDef, classifyVehicle, createFlatHeightfield, createMountState, initPhysics, stepMount, vehiclePreset, vehicleSeat } from "../src/index.js";
import { DT, input } from "./physics-helpers.js";

beforeAll(async () => {
  await initPhysics();
});

describe("vehicle vocabulary", () => {
  it("classifies the head noun phrase of built things, conservatively", () => {
    const cases: Array<[string, string | null]> = [
      ["Tractor", "tractor"],
      ["Red sports car", "sports-car"],
      ["Red Sports Car with racing stripes", "sports-car"],
      ["Fire truck", "truck"],
      ["Snowmobile", "snowmobile"],
      ["School bus", "bus"],
      ["Steam train engine", "train"],
      ["Wooden rowboat", "boat"],
      ["Pirate ship", "boat"],
      ["Helicopter", "helicopter"],
      ["Biplane", "plane"],
      ["Dirt bike", "motorbike"],
      ["Bicycle", "bicycle"],
      ["Go-kart", "kart"],
      ["Sled", "sled"],
      ["Toy tank", "tank"],
      ["Car", "car"],
      ["Barn with a tractor", null],
      ["Garage for the car", null],
      ["Car park", null],
      ["Boat house", null],
      ["Train station", null],
      ["Fish tank", null],
      ["Banana", null],
      ["Carpet", null],
      ["Spaceship", "plane"],
    ];
    for (const [text, want] of cases) expect([text, classifyVehicle(text)]).toEqual([text, want]);
  });

  it("presets: tractor slow, sports car fast, boat water-only, aircraft fly", () => {
    const tr = vehiclePreset("tractor")!.def as VehicleDef;
    const sc = vehiclePreset("sports-car")!.def as VehicleDef;
    expect(tr.maxSpeed).toBeLessThan(sc.maxSpeed / 2);
    expect((vehiclePreset("boat")!.def as VehicleDef).water).toBe(true);
    expect(vehiclePreset("plane")!.def.model).toBe("flyer");
    expect(vehiclePreset("plane")!.model).toBe("dragon");
    expect(vehiclePreset("nope")).toBeNull();
  });

  it("seat sits on / in the body, never in the ground", () => {
    const s = vehicleSeat("tractor", { min: [-1, 0, -1.6], max: [1, 2.5, 1.6] });
    expect(s[0]).toBeCloseTo(0);
    expect(s[1]).toBeGreaterThan(0.9);
    expect(s[1]).toBeLessThan(2.5);
    expect(vehicleSeat("scooter", { min: [-0.2, 0, -0.5], max: [0.2, 0.3, 0.5] })[1]).toBeGreaterThanOrEqual(0.25);
  });
});

describe("water-only boat", () => {
  it("floats on the lake, cannot leave it under power, crawls on land", () => {
    const w = new PhysicsWorld();
    w.setTerrain(createFlatHeightfield(200, 101, 0, -2), { centre: [0, 0], radius: 12, level: 1 });
    w.setEnvironment({ waterLevel: -50, weather: { kind: "clear", intensity: 0 } });
    const def = vehiclePreset("boat")!.def;
    let s = createMountState(def, [0, 0, 0], 0);
    for (let i = 0; i < 240; i++) {
      w.step();
      s = stepMount(w, def, s, input({ move: [0, 1] }), DT);
      expect(s.position[1]).toBeGreaterThan(0.5);
    }
    // Stopped at the shoreline (radius 12) on the surface.
    expect(s.position[2]).toBeLessThan(12.5);
    expect(s.position[2]).toBeGreaterThan(9);
    expect(s.position[1]).toBeCloseTo(1, 3);
    // On land it only crawls.
    let l = createMountState(def, [0, 0, 30], 0);
    for (let i = 0; i < 90; i++) {
      w.step();
      l = stepMount(w, def, l, input({ move: [0, 1], sprint: true }), DT);
    }
    expect(Math.abs(l.speed)).toBeLessThanOrEqual(2.01);
  });
});
