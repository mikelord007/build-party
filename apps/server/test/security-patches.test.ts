/**
 * Security / limits, item 3: malformed patches through the room edit path (real Colyseus SDK, msgpack
 * transport) and the trusted commit seam used by agents / imports (`host.commit`). Every bad input
 * must be refused with the right code AND leave the world unchanged: head revision (memory + DB),
 * manifest hash, revision count, entity set, state hash and the files on the world disk.
 *
 * Local mode only (real PostgreSQL, local disks in a temp dir, fixture AI). No cloud, no spend.
 */
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { builtinRef } from "@buildparty/game-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ToolError } from "../src/ai/provider.js";
import { GameSdkBehaviourCompiler } from "../src/gameplay/behaviour-compiler.js";
import { worldStateHash } from "../src/world/codec.js";
import { box, joinWorld, type Joined, opId, proposal, sharedWorld, startWorldServer, waitFor, type WorldTestServer } from "./world-helpers.js";

type Outcome = { type: string; payload: any };

/** First edit outcome (committed / rejected / conflict) for `id` on `j`. */
async function outcome(j: Joined, id: string, timeoutMs = 8_000): Promise<Outcome> {
  let hit: Outcome | undefined;
  await waitFor(
    () =>
      (hit = j.msgs.find(
        (m) => (m.type === "edit.committed" && m.payload.operation?.operationId === id) || ((m.type === "edit.rejected" || m.type === "edit.conflict") && m.payload.operationId === id),
      )) !== undefined,
    timeoutMs,
    `outcome of ${id}`,
  );
  return hit as Outcome;
}

async function propose(j: Joined, p: { operationId: string } & Record<string, unknown>, timeoutMs?: number): Promise<Outcome> {
  j.send("edit.propose", p);
  return outcome(j, p.operationId, timeoutMs);
}

/** A proposal object built from JSON text (keeps own `__proto__` keys, as a hostile client sends them). */
const fromJson = (text: string) => JSON.parse(text) as { operationId: string } & Record<string, unknown>;

const protoNames = () => Object.getOwnPropertyNames(Object.prototype).sort();
const PROTO_BASELINE = protoNames();
function expectNoPollution(): void {
  expect(protoNames()).toEqual(PROTO_BASELINE);
  const probe = {} as Record<string, unknown>;
  for (const k of ["polluted", "x", "isAdmin", "role"]) expect(probe[k], `Object.prototype.${k}`).toBeUndefined();
  expect(probe.constructor).toBe(Object);
  expect(typeof probe.toString).toBe("function");
}

describe("security: malformed patches (room edit path + commit seam)", () => {
  let s: WorldTestServer;
  beforeAll(async () => {
    // Strike limit raised so one client can send many invalid messages in a row without being kicked
    // (kicking for abuse is covered by rooms.test.ts); everything else is the default runtime.
    s = await startWorldServer({ rooms: { strikeLimit: 10_000 } });
  }, 120_000);
  afterAll(async () => {
    await s?.stop();
  });

  const svc = (worldId: string) => s.world.services.registry.get(worldId, "main")!.service;

  async function diskDir(worldId: string): Promise<string> {
    const r = await s.db.query<{ d: string }>(`SELECT storage_disk_id AS d FROM worlds WHERE id = $1`, [worldId]);
    return path.join(s.diskRoot, r.rows[0]!.d);
  }

  function listFiles(dir: string): string[] {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d).sort()) {
        const p = path.join(d, name);
        const st = statSync(p);
        if (st.isDirectory()) walk(p);
        else out.push(`${path.relative(dir, p)}:${st.size}`);
      }
    };
    walk(dir);
    return out;
  }

  /** Everything that must not move when an edit is refused. */
  async function fingerprint(worldId: string) {
    const service = svc(worldId);
    await service.drain();
    const db = await s.db.query(`SELECT head_revision AS r, head_manifest_hash AS h FROM world_branches WHERE world_id = $1 AND id = 'main'`, [worldId]);
    const revs = await s.db.query(`SELECT count(*)::int AS n FROM revisions WHERE world_id = $1`, [worldId]);
    const ops = await s.db.query(`SELECT count(*)::int AS n FROM operations WHERE world_id = $1`, [worldId]);
    return {
      revision: service.head.revision,
      manifestHash: service.head.manifestHash,
      dbHead: db.rows[0],
      revisions: revs.rows[0]!.n,
      operations: ops.rows[0]!.n,
      entities: Object.keys(service.state.entities).sort(),
      stateHash: worldStateHash(service.state),
      files: listFiles(await diskDir(worldId)),
    };
  }

  /** Shared world, owner (a) + builder (b) joined, one committed `crate` (revision 2). */
  async function setup() {
    const w = await sharedWorld(s.baseUrl, "builder", 1);
    const a = await joinWorld(s, w.owner, w.worldId);
    const b = await joinWorld(s, w.guests[0]!, w.worldId);
    await a.next("world.snapshot");
    await b.next("world.snapshot");
    const r = await propose(a, proposal(w.worldId, 1, [{ op: "add", entity: box("crate", [4, 10, 4]) }]));
    expect(r.type).toBe("edit.committed");
    return { ...w, a, b };
  }

  /** After refusals, the room still accepts a good edit from both clients (nothing wedged). */
  async function stillWorks(worldId: string, j: Joined) {
    const rev = svc(worldId).head.revision;
    const ok = await propose(j, proposal(worldId, rev, [{ op: "set", id: "crate", field: "name", value: `ok-${rev}` }]));
    expect(ok.type, JSON.stringify(ok.payload)).toBe("edit.committed");
  }

  // -------------------------------------------------------------------------------------- 3.a
  it("3.a schema-invalid proposals are rejected (code invalid, schema errors) and change nothing", async () => {
    const { worldId, a } = await setup();
    const before = await fingerprint(worldId);
    const crate = box("x1", [5, 10, 5]);
    const variants: Array<[string, Record<string, unknown>]> = [
      ["no changes", { changes: [] }],
      ["unknown op", { changes: [{ op: "explode", id: "crate" }] }],
      ["wrong schemaVersion", { schemaVersion: 2, changes: [{ op: "delete", id: "crate" }] }],
      ["client-supplied actor (identity spoof)", { actor: { userId: "usr_admin", role: "owner", via: "manual" }, changes: [{ op: "delete", id: "crate" }] }],
      ["client-supplied compensates (undo spoof)", { compensates: { kind: "undo", operationIds: ["op_x"] }, changes: [{ op: "delete", id: "crate" }] }],
      ["unknown top-level key", { admin: true, changes: [{ op: "delete", id: "crate" }] }],
      ["entity missing material", { changes: [{ op: "add", entity: { ...crate, material: undefined } }] }],
      ["entity unknown type", { changes: [{ op: "add", entity: { ...crate, type: "dragonLord" } }] }],
      ["entity extra key", { changes: [{ op: "add", entity: { ...crate, script: "alert(1)" } }] }],
      ["set value type mismatch", { changes: [{ op: "set", id: "crate", field: "material.baseColour", value: 12 }] }],
      ["set non-whitelisted path (id)", { changes: [{ op: "set", id: "crate", field: "id", value: "other" }] }],
      ["set bookkeeping path (author)", { changes: [{ op: "set", id: "crate", field: "author", value: { userId: "usr_x", via: "manual" } }] }],
      ["bad entity id", { changes: [{ op: "delete", id: "../../etc/passwd" }] }],
      ["baseRevision negative", { baseRevision: -1, changes: [{ op: "delete", id: "crate" }] }],
      ["label too long", { label: "x".repeat(500), changes: [{ op: "delete", id: "crate" }] }],
    ];
    for (const [label, patch] of variants) {
      const p = { ...proposal(worldId, 2, []), ...patch } as Record<string, unknown> & { operationId: string };
      const r = await propose(a, p);
      expect(r.type, label).toBe("edit.rejected");
      expect(r.payload.code, label).toBe("invalid");
      expect(r.payload.message, label).toBe("Proposal is malformed.");
      expect(r.payload.errors.length, label).toBeGreaterThan(0);
      expect(r.payload.errors[0].code, label).toBe("schema");
    }
    // Engine-level invalid (schema-valid shape, wrong world / future base): also refused, also nothing.
    for (const [label, p] of [
      ["wrong world", { ...proposal("wld_someoneelse", 2, [{ op: "delete", id: "crate" }]) }],
      ["future baseRevision", { ...proposal(worldId, 999, [{ op: "delete", id: "crate" }]) }],
    ] as const) {
      const r = await propose(a, p);
      expect(r.type, label).toBe("edit.rejected");
      expect(r.payload.code, label).toBe("invalid");
      expect(r.payload.errors.map((e: { code: string }) => e.code), label).toEqual(expect.arrayContaining([label === "wrong world" ? "wrongWorld" : "futureBaseRevision"]));
    }
    expect(await fingerprint(worldId)).toEqual(before);
    await stillWorks(worldId, a);
  });

  // -------------------------------------------------------------------------------------- 3.b
  it("3.b oversized payloads: > 256 KiB is refused as too large; > 512 KiB closes only that socket; budgets hold", async () => {
    const { worldId, a, b, owner } = await setup();
    const before = await fingerprint(worldId);
    // 300 KiB: past the app's per-message limit, under the websocket maxPayload.
    const big = proposal(worldId, 2, [{ op: "set", id: "crate", field: "name", value: "y" }], { label: "ok" }) as Record<string, unknown> & { operationId: string };
    big.changes = [{ op: "set", id: "crate", field: "name", before: "z".repeat(300 * 1024), value: "y" }];
    const r1 = await propose(a, big);
    expect(r1.type).toBe("edit.rejected");
    expect(r1.payload).toMatchObject({ code: "invalid", message: "Proposal is too large." });
    // 257 changes (schema allows 4096): refused by the engine budget.
    const many = proposal(worldId, 2, Array.from({ length: 257 }, (_, i) => ({ op: "add", entity: box(`b${i}`, [-900 + (i % 30) * 3, 10, -900 + Math.floor(i / 30) * 3]) })));
    const r2 = await propose(a, many);
    expect(r2.type).toBe("edit.rejected");
    expect(r2.payload.code).toBe("invalid");
    expect(r2.payload.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "budgetExceeded", budget: "changes", limit: 256, actual: 257 })]));
    // 4097 changes: refused before the engine (schema max 4096 / byte limit).
    const tooMany = proposal(worldId, 2, Array.from({ length: 4097 }, () => ({ op: "delete", id: "crate" })));
    const r3 = await propose(a, tooMany);
    expect(r3.type).toBe("edit.rejected");
    expect(r3.payload.code).toBe("invalid");
    expect(await fingerprint(worldId)).toEqual(before);

    // 600 KiB: past the websocket maxPayload (512 KiB). The server closes THAT connection only.
    const c = await joinWorld(s, owner, worldId);
    await c.next("world.snapshot");
    c.room.reconnection.maxRetries = 0;
    const huge = { ...proposal(worldId, 2, [{ op: "set", id: "crate", field: "name", value: "y" }]) } as Record<string, unknown> & { operationId: string };
    (huge.changes as any)[0].before = "q".repeat(600 * 1024);
    c.send("edit.propose", huge);
    const code = await Promise.race([c.closed, new Promise<number>((r) => setTimeout(() => r(-1), 8_000))]);
    expect(code, "socket closed by server").not.toBe(-1);
    expect(c.msgs.some((m) => m.type === "edit.committed")).toBe(false);
    expect(await fingerprint(worldId)).toEqual(before);
    await stillWorks(worldId, b);
  });

  // -------------------------------------------------------------------------------------- 3.c
  it("3.c NaN / ±Infinity / 1e308 / -1e309 / out-of-world coordinates (msgpack carries them) are refused", async () => {
    const { worldId, a } = await setup();
    const before = await fingerprint(worldId);
    const T = (position: number[], extra: Record<string, unknown> = {}) => ({ position, rotation: [0, 0, 0, 1], scale: [1, 1, 1], ...extra });
    const schemaBad: Array<[string, unknown[]]> = [
      ["NaN position", [{ op: "add", entity: { ...box("n1", [0, 10, 0]), transform: T([Number.NaN, 10, 0]) } }]],
      ["+Infinity position", [{ op: "add", entity: { ...box("n2", [0, 10, 0]), transform: T([Number.POSITIVE_INFINITY, 10, 0]) } }]],
      ["-1e309 (= -Infinity) position", [{ op: "add", entity: { ...box("n3", [0, 10, 0]), transform: T([-1e309, 10, 0]) } }]],
      ["1e308 position", [{ op: "add", entity: { ...box("n4", [0, 10, 0]), transform: T([1e308, 10, 0]) } }]],
      ["-1e308 move", [{ op: "move", id: "crate", transform: T([-1e308, 10, 0]) }]],
      ["1e308 scale", [{ op: "add", entity: { ...box("n5", [0, 10, 0]), transform: T([0, 10, 0], { scale: [1e308, 1, 1] }) } }]],
      ["NaN quaternion", [{ op: "set", id: "crate", field: "transform.rotation", value: [Number.NaN, 0, 0, 1] }]],
      ["Infinity bounds", [{ op: "set", id: "crate", field: "bounds", value: { min: [0, 0, 0], max: [Number.POSITIVE_INFINITY, 1, 1] } }]],
      ["NaN roughness", [{ op: "set", id: "crate", field: "material.roughness", value: Number.NaN }]],
      ["Infinity behaviour param", [{ op: "behaviour.attach", id: "crate", behaviour: { key: "spin", ref: builtinRef("spin"), params: { periodS: Number.POSITIVE_INFINITY }, enabled: true } }]],
      ["NaN terrain strength", [{ op: "terrain.edit", edit: { id: "te1", kind: "raise", region: { shape: "circle", centre: [0, 0], radius: 5 }, strength: Number.NaN, falloff: 1 } }]],
      ["Infinity spatial read", [{ op: "delete", id: "crate" }]],
    ];
    for (const [label, changes] of schemaBad) {
      const p = proposal(worldId, 2, changes) as Record<string, unknown> & { operationId: string };
      if (label === "Infinity spatial read") p.reads = [{ region: { min: [Number.NEGATIVE_INFINITY, 0, 0], max: [0, 0, 0] } }];
      const r = await propose(a, p);
      expect(r.type, label).toBe("edit.rejected");
      expect(r.payload.code, label).toBe("invalid");
      expect(r.payload.errors[0]?.code, label).toBe("schema");
    }
    // In-schema (|x| <= 1e6) but outside the world extent: the engine refuses it.
    const far = await propose(a, proposal(worldId, 2, [{ op: "add", entity: box("far", [500_000, 10, 0]) }]));
    expect(far.type).toBe("edit.rejected");
    expect(far.payload.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "outOfBounds", id: "far" })]));
    expect(await fingerprint(worldId)).toEqual(before);
    await stillWorks(worldId, a);
  });

  // -------------------------------------------------------------------------------------- 3.c (seam)
  it("3.c the trusted commit seam (agents / imports) refuses non-finite numbers too, without throwing", async () => {
    const { worldId, owner } = await setup();
    const before = await fingerprint(worldId);
    const host = await s.world.services.registry.acquire(worldId, "main");
    try {
      for (const [label, changes] of [
        ["NaN add", [{ op: "add", entity: { ...box("s1", [0, 10, 0]), transform: { position: [Number.NaN, 10, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } } }]],
        ["Infinity set", [{ op: "set", id: "crate", field: "transform.position", value: [Number.POSITIVE_INFINITY, 10, 0] }]],
      ] as const) {
        const p = { ...proposal(worldId, host.service.head.revision, changes as unknown as unknown[]), actor: { userId: owner.userId, role: "owner", via: "agent" } };
        const [r] = await host.commit([p as never]);
        expect(r?.status, `${label}: ${JSON.stringify(r)}`).toBe("invalid");
      }
    } finally {
      await s.world.services.registry.release(host);
    }
    expect(await fingerprint(worldId)).toEqual(before);
  });

  // -------------------------------------------------------------------------------------- 3.d
  it(
    "3.d entity count: the world cap (5000) holds; the 5001st entity is refused and nothing changes",
    async () => {
      const { worldId, a } = await setup();
      // Fill the world (starter content + crate) up to exactly 5000 entities with room proposals of <= 250.
      const start = Object.keys(svc(worldId).state.entities).length;
      let made = 0;
      for (let batch = 0; made < 5000 - start; batch++) {
        const n = Math.min(250, 5000 - start - made);
        const changes = Array.from({ length: n }, (_, k) => {
          const i = made + k;
          return { op: "add", entity: box(`m${i}`, [(i % 71) * 28 - 980, 10, Math.floor(i / 71) * 28 - 980]) };
        });
        const r = await propose(a, proposal(worldId, svc(worldId).head.revision, changes), 60_000);
        expect(r.type, `batch ${batch}: ${JSON.stringify(r.payload).slice(0, 300)}`).toBe("edit.committed");
        made += n;
      }
      expect(Object.keys(svc(worldId).state.entities)).toHaveLength(5000);
      const before = await fingerprint(worldId);
      const over = await propose(a, proposal(worldId, svc(worldId).head.revision, [{ op: "add", entity: box("one-too-many", [0, 10, 990]) }]));
      expect(over.type).toBe("edit.rejected");
      expect(over.payload.code).toBe("invalid");
      expect(over.payload.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "budgetExceeded", budget: "entities", limit: 5000, actual: 5001 })]));
      expect(await fingerprint(worldId)).toEqual(before);
      // A swap (delete one, add one) keeps the count at the cap and is fine.
      const swap = await propose(a, proposal(worldId, svc(worldId).head.revision, [{ op: "delete", id: "m0" }, { op: "add", entity: box("swapped", [0, 10, 990]) }]));
      expect(swap.type).toBe("edit.committed");
      expect(Object.keys(svc(worldId).state.entities)).toHaveLength(5000);
    },
    300_000,
  );

  // -------------------------------------------------------------------------------------- 3.e
  it("3.e deep nesting (params / tags / before / value, 40..5000 levels) is refused as invalid; the room keeps working", async () => {
    const { worldId, a } = await setup();
    const before = await fingerprint(worldId);
    const nest = (n: number, leaf: unknown = 1) => {
      let v: unknown = leaf;
      for (let i = 0; i < n; i++) v = { a: v };
      return v;
    };
    const nestArr = (n: number) => {
      let v: unknown = 1;
      for (let i = 0; i < n; i++) v = [v];
      return v;
    };
    const cases: Array<[string, unknown[]]> = [
      ["before nested 40", [{ op: "set", id: "crate", field: "name", before: nest(40), value: "x" }]],
      ["before nested 1500 (used to overflow the validator's stack)", [{ op: "set", id: "crate", field: "name", before: nest(1500), value: "x" }]],
      ["before arrays 1500", [{ op: "set", id: "crate", field: "name", before: nestArr(1500), value: "x" }]],
      ["value nested 200 on a params path", [{ op: "set", id: "crate", field: "behaviours.spin.params", value: nest(200) }]],
      ["behaviour params nested", [{ op: "behaviour.attach", id: "crate", behaviour: { key: "spin", ref: builtinRef("spin"), params: { periodS: nest(50) }, enabled: true } }]],
      ["tags nested", [{ op: "set", id: "crate", field: "tags", value: [nest(60)] }]],
      ["env.set value nested", [{ op: "env.set", field: "fog", value: nest(300) }]],
    ];
    for (const [label, changes] of cases) {
      const r = await propose(a, proposal(worldId, 2, changes));
      expect(r.type, label).toBe("edit.rejected");
      expect(r.payload.code, label).toBe("invalid");
    }
    expect(await fingerprint(worldId)).toEqual(before);
    await stillWorks(worldId, a);
  });

  // -------------------------------------------------------------------------------------- 3.f
  it("3.f prototype-pollution keys: __proto__ / constructor / prototype in entities, params, anchors, set paths, reads, message types", async () => {
    const { worldId, a, b } = await setup();
    const before = await fingerprint(worldId);
    const p0 = () => proposal(worldId, 2, [{ op: "delete", id: "crate" }]);
    const crateJson = JSON.stringify(box("evil", [6, 10, 6]));
    const withChanges = (changesJson: string) => {
      const base = p0();
      return fromJson(JSON.stringify(base).replace(/"changes":\[.*\]\}$/, `"changes":${changesJson}}`));
    };
    const refused: Array<[string, ReturnType<typeof withChanges>]> = [
      ["entity own __proto__", withChanges(`[{"op":"add","entity":${crateJson.replace('"anchors":{}', '"anchors":{},"__proto__":{"polluted":1}')}}]`)],
      ["entity constructor key", withChanges(`[{"op":"add","entity":${crateJson.replace('"anchors":{}', '"anchors":{},"constructor":{"prototype":{"polluted":1}}')}}]`)],
      ["material __proto__", withChanges(`[{"op":"add","entity":${crateJson.replace('"opacity":1', '"opacity":1,"__proto__":{"polluted":1}')}}]`)],
      ["proposal own __proto__", fromJson(JSON.stringify(p0()).replace('"schemaVersion":1', '"schemaVersion":1,"__proto__":{"polluted":1}'))],
      ["tag __proto__", withChanges(`[{"op":"set","id":"crate","field":"tags","value":["__proto__"]}]`)],
      ["params __proto__ key", withChanges(`[{"op":"behaviour.attach","id":"crate","behaviour":{"key":"spin","ref":"${builtinRef("spin")}","params":{"__proto__":{"polluted":1}},"enabled":true}}]`)],
      ["behaviour key __proto__", withChanges(`[{"op":"behaviour.attach","id":"crate","behaviour":{"key":"__proto__","ref":"${builtinRef("spin")}","params":{},"enabled":true}}]`)],
      ["set __proto__.polluted", withChanges(`[{"op":"set","id":"crate","field":"__proto__.polluted","value":true}]`)],
      ["set constructor.prototype.polluted", withChanges(`[{"op":"set","id":"crate","field":"constructor.prototype.polluted","value":true}]`)],
      ["set constructor", withChanges(`[{"op":"set","id":"crate","field":"constructor","value":1}]`)],
      ["set toString", withChanges(`[{"op":"set","id":"crate","field":"toString","value":1}]`)],
      ["set hasOwnProperty", withChanges(`[{"op":"set","id":"crate","field":"hasOwnProperty","value":1}]`)],
      ["set prototype", withChanges(`[{"op":"set","id":"crate","field":"prototype","value":1}]`)],
      ["set anchors.__proto__", withChanges(`[{"op":"set","id":"crate","field":"anchors.__proto__","value":{"position":[0,0,0]}}]`)],
      ["set material.__proto__.x", withChanges(`[{"op":"set","id":"crate","field":"material.__proto__","value":"#FFFFFF"}]`)],
      ["env.set __proto__", withChanges(`[{"op":"env.set","field":"__proto__","value":{"polluted":1}}]`)],
      ["env.set constructor", withChanges(`[{"op":"env.set","field":"constructor","value":1}]`)],
      ["rules.set toString", withChanges(`[{"op":"rules.set","field":"toString","value":1}]`)],
      ["rules.set flightGrants.__proto__", withChanges(`[{"op":"rules.set","field":"flightGrants.__proto__","value":true}]`)],
    ];
    for (const [label, p] of refused) {
      const r = await propose(a, p);
      expect(r.type, label).toBe("edit.rejected");
      expect(r.payload.code, label).toBe("invalid");
      expectNoPollution();
    }
    expect(await fingerprint(worldId)).toEqual(before);

    // anchors / params records with an own "__proto__" key (msgpack-decoded on the server): refused.
    for (const [label, json] of [
      ["anchors record __proto__", `[{"op":"add","entity":${crateJson.replace('"anchors":{}', '"anchors":{"__proto__":{"position":[0,0,0]}}')}}]`],
      ["set anchors value __proto__", `[{"op":"set","id":"crate","field":"anchors","value":{"__proto__":{"position":[0,0,0]}}}]`],
    ] as const) {
      const r = await propose(a, withChanges(json));
      expect(r.type, label).toBe("edit.rejected");
      expect(r.payload.code, label).toBe("invalid");
    }
    expect(svc(worldId).state.entities.evil).toBeUndefined();
    expect(await fingerprint(worldId)).toEqual(before);
    expectNoPollution();
    // `constructor` / `prototype` are legal NameKeys: stored as own DATA keys of fresh plain objects.
    let rev = svc(worldId).head.revision;
    const named = await propose(
      a,
      proposal(worldId, rev, [
        { op: "set", id: "crate", field: "anchors.constructor", value: { position: [0, 1, 0] } },
        { op: "behaviour.attach", id: "crate", behaviour: { key: "prototype", ref: builtinRef("spin"), params: { constructor: 1, prototype: 2 }, enabled: true } },
        { op: "rules.set", field: "flightGrants.constructor", value: true },
      ]),
    );
    expect(named.type, JSON.stringify(named.payload)).toBe("edit.committed");
    const crate = svc(worldId).state.entities.crate!;
    expect(Object.prototype.hasOwnProperty.call(crate.anchors, "constructor")).toBe(true);
    expect(Object.getPrototypeOf(crate.anchors)).toBe(Object.prototype);
    expect(crate.behaviours.find((x) => x.key === "prototype")!.params).toEqual({ constructor: 1, prototype: 2 });
    expect(svc(worldId).state.rules.flightGrants).toEqual({ constructor: true });
    expectNoPollution();
    // Reads naming inherited members map to a real field group (no crash, normal outcome).
    rev = svc(worldId).head.revision;
    const rd = await propose(a, proposal(worldId, rev, [{ op: "set", id: "crate", field: "name", value: "read-ok" }], { reads: [{ id: "crate", field: "toString", version: 1 }, { id: "crate", field: "constructor", version: 1 }] }));
    expect(["edit.committed", "edit.conflict"]).toContain(rd.type);
    // Message types that are Object.prototype members: dropped (strike), no reply, no crash.
    const n = a.msgs.length;
    for (const t of ["__proto__", "constructor", "toString", "hasOwnProperty"]) a.send(t, { polluted: 1 });
    await new Promise((r) => setTimeout(r, 300));
    expect(a.msgs.slice(n).filter((m) => m.type === "edit.rejected" || m.type === "edit.committed")).toEqual([]);
    expectNoPollution();
    await stillWorks(worldId, b);
  });

  // -------------------------------------------------------------------------------------- 3.g
  it("3.g raw / undecodable frames and binary payloads: the sender is dropped or refused; others and state are unaffected", async () => {
    const { worldId, owner, b } = await setup();
    const before = await fingerprint(worldId);
    const c = await joinWorld(s, owner, worldId);
    await c.next("world.snapshot");
    c.room.reconnection.maxRetries = 0;
    // Binary payload on the edit message (ROOM_DATA_BYTES): never a proposal.
    c.room.sendBytes("edit.propose", new Uint8Array([1, 2, 3, 4, 5]));
    // A proposal with binary / non-JSON values where strings and numbers belong.
    const bin = proposal(worldId, 2, [{ op: "set", id: "crate", field: "name", value: new Uint8Array([104, 105]) as unknown as string }]);
    c.send("edit.propose", bin);
    expect((await outcome(c, bin.operationId)).payload.code).toBe("invalid");
    // Garbage msgpack after a ROOM_DATA code (13): the server cannot decode it and drops the client.
    c.room.connection.send(new Uint8Array([13, 0xa4, 0x65, 0x64, 0x69, 0x74, 0xc1, 0xc1, 0xff, 0xff]));
    const code = await Promise.race([c.closed, new Promise<number>((r) => setTimeout(() => r(-1), 5_000))]);
    expect(code, "undecodable frame closes the sender's socket").not.toBe(-1);
    expect(await fingerprint(worldId)).toEqual(before);
    await stillWorks(worldId, b);
  });

  // -------------------------------------------------------------------------------------- 3.h
  it("3.h invalid behaviour documents: unknown actions, over-budget / unbounded loops, deep nesting, missing references never run", async () => {
    const { worldId, a, b } = await setup();
    const compiler = new GameSdkBehaviourCompiler();
    const doc = (doAct: unknown, params: unknown[] = []) => ({ schemaVersion: 1, sdkVersion: "1.0.0", kind: "behaviour", name: "t", params, vars: [], timers: [], rules: [{ on: { type: "interact" }, do: [doAct] }] });
    const toast = { type: "toast", players: "event", text: "hi" };
    let deep: unknown = { type: "isMounted" };
    for (let i = 0; i < 5000; i++) deep = { type: "not", not: deep };
    const bad: Array<[string, unknown, string]> = [
      ["unknown action", doc({ type: "exec", cmd: "rm -rf /" }), "schema"],
      ["repeat 1e6", doc({ type: "repeat", times: 1_000_000, do: [toast] }), "budgetRepeat"],
      ["nested repeats 100x100", doc({ type: "repeat", times: 100, do: [{ type: "repeat", times: 100, do: [toast] }] }), "budgetRepeat"],
      ["repeat from unbounded param", doc({ type: "repeat", times: { param: "n" }, do: [toast] }, [{ name: "n", type: "number", default: 3 }]), "unboundedLoop"],
      ["predicate nested 5000 deep (used to overflow the stack)", { ...doc(toast), rules: [{ on: { type: "interact" }, if: deep, do: [toast] }] }, "budgetDepth"],
      ["__proto__ key", JSON.parse(JSON.stringify(doc(toast)).replace('"name":"t"', '"name":"t","__proto__":{"polluted":1}')), "schema"],
    ];
    for (const [label, d, code] of bad) {
      const err = await compiler.compile({ kind: "custom", params: {}, document: d }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err, label).toBeInstanceOf(ToolError);
      expect((err as ToolError).code, label).toBe("behaviourInvalid");
      const diags = ((err as ToolError).extra.details as { diagnostics: { code: string }[] }).diagnostics.map((x) => x.code);
      expect(diags, label).toContain(code);
    }
    expectNoPollution();

    // Room path: a behaviour ref that is not stored as a behaviour (unknown hash, or an existing
    // NON-behaviour blob such as one of this world's object chunks) is a missingReference.
    const before = await fingerprint(worldId);
    const { manifest } = await svc(worldId).disk.readRevision(svc(worldId).head.revisionId!);
    const chunkHash = (manifest as any).snapshots.entities[0].hash as string;
    for (const ref of [`sha256:${"e".repeat(64)}`, chunkHash]) {
      const r = await propose(a, proposal(worldId, 2, [{ op: "behaviour.attach", id: "crate", behaviour: { key: "evil", ref, params: {}, enabled: true } }]));
      expect(r.type, ref).toBe("edit.rejected");
      expect(r.payload.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "missingReference", kind: "behaviour", ref })]));
    }
    expect(await fingerprint(worldId)).toEqual(before);

    // Documents stored on the world disk (as the orchestrator does): one that names a missing entity,
    // and one with an unknown action written straight to storage (bypassing the compiler). Attaching
    // them commits DATA, but the runtime refuses to bind them and reports why to builders.
    const disk = svc(worldId).disk;
    const ghost = await compiler.compile({ kind: "custom", params: {}, document: doc({ type: "remove", target: { id: "ghostEntity" } }) });
    const ghostPut = await disk.putBlob("behaviour", ghost.bytes, { mime: "application/json" });
    expect(ghostPut.hash).toBe(ghost.ref);
    const raw = new TextEncoder().encode(JSON.stringify(doc({ type: "exec", cmd: "rm -rf /" })));
    const rawPut = await disk.putBlob("behaviour", raw, { mime: "application/json" });
    const att = await propose(
      a,
      proposal(worldId, 2, [
        { op: "behaviour.attach", id: "crate", behaviour: { key: "ghost", ref: ghost.ref, params: {}, enabled: true } },
        { op: "behaviour.attach", id: "crate", behaviour: { key: "raw", ref: rawPut.hash, params: {}, enabled: true } },
      ]),
    );
    expect(att.type, JSON.stringify(att.payload)).toBe("edit.committed");
    const seen = (code: string) => b.msgs.some((m) => m.type === "game.diagnostics" && JSON.stringify(m.payload).includes(`"${code}"`));
    await waitFor(() => seen("unknownEntity") && seen("schema"), 8_000, "builder diagnostics for the refused documents");
    const diagMsg = [...b.msgs].reverse().find((m) => m.type === "game.diagnostics")!.payload;
    expect(JSON.stringify(diagMsg)).toContain("ghostEntity");
    expectNoPollution();
  });

  // -------------------------------------------------------------------------------------- 3.i
  it("3.i duplicate operationId replay: a different payload under a used id returns the ORIGINAL result and applies nothing", async () => {
    const { worldId, a, b, guests } = await setup();
    const first = proposal(worldId, 2, [{ op: "set", id: "crate", field: "material.baseColour", value: "#00FF00" }]);
    const r1 = await propose(a, first);
    expect(r1.type).toBe("edit.committed");
    const before = await fingerprint(worldId);
    // Same id, different payload, from the same client and from another member.
    a.msgs.length = 0;
    const replay = { ...first, baseRevision: 3, changes: [{ op: "delete", id: "crate" }] };
    const r2 = await propose(a, replay);
    expect(r2.type).toBe("edit.committed");
    expect(r2.payload.operation.revision).toBe(r1.payload.operation.revision);
    expect(r2.payload.manifestHash).toBe(r1.payload.manifestHash);
    expect(r2.payload.operation.changes ?? r2.payload.operation.records).toEqual(r1.payload.operation.changes ?? r1.payload.operation.records);
    b.msgs.length = 0;
    const r3 = await propose(b, { ...first, changes: [{ op: "add", entity: box("intruder", [7, 10, 7]) }] });
    expect(r3.type).toBe("edit.committed");
    expect(r3.payload.operation.revision).toBe(r1.payload.operation.revision);
    expect(await fingerprint(worldId)).toEqual(before);
    expect(svc(worldId).state.entities.crate?.material.baseColour).toBe("#00FF00");
    expect(svc(worldId).state.entities.intruder).toBeUndefined();
    // And through the commit seam (agent path), after the in-memory cache: the DB copy answers.
    const host = await s.world.services.registry.acquire(worldId, "main");
    try {
      const [r4] = await host.commit([{ ...first, baseRevision: 3, changes: [{ op: "delete", id: "crate" }], actor: { userId: guests[0]!.userId, role: "builder", via: "agent" } } as never]);
      expect(r4?.status).toBe("duplicate");
    } finally {
      await s.world.services.registry.release(host);
    }
    expect(await fingerprint(worldId)).toEqual(before);
  });

  // -------------------------------------------------------------------------------------- 3.j
  it("3.j commit seam: inherited-member paths are typed refusals (pathNotSettable), never a thrown commit", async () => {
    const { worldId, owner } = await setup();
    const before = await fingerprint(worldId);
    const host = await s.world.services.registry.acquire(worldId, "main");
    try {
      for (const ch of [
        { op: "set", id: "crate", field: "toString", value: 1 },
        { op: "set", id: "crate", field: "constructor", value: 1 },
        { op: "env.set", field: "constructor", value: 1 },
        { op: "rules.set", field: "hasOwnProperty", value: 1 },
      ]) {
        const p = { ...proposal(worldId, host.service.head.revision, [ch]), actor: { userId: owner.userId, role: "owner", via: "agent" } };
        const [r] = await host.commit([p as never]);
        expect(r?.status, JSON.stringify(ch)).toBe("invalid");
        expect((r as { errors: { code: string }[] }).errors.map((e) => e.code), JSON.stringify(ch)).toContain("pathNotSettable");
      }
    } finally {
      await s.world.services.registry.release(host);
    }
    expect(await fingerprint(worldId)).toEqual(before);
    expectNoPollution();
  });
});
