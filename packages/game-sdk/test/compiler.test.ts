import { describe, expect, it } from "vitest";
import {
  BUILTIN_NAMES,
  BehaviourCompileError,
  bindBehaviour,
  builtinDoc,
  builtinRef,
  compileBehaviour,
  contentHashOfJson,
  createBehaviourCompiler,
  doc,
  fromToolForm,
  behaviourJsonSchemas,
  lintStrictSchema,
  toToolForm,
  vocabulary,
  worldIndexFromState,
  type BehaviourDoc,
} from "../src/index.js";
import { ent, world } from "./helpers.js";

const base = (rules: BehaviourDoc["rules"], extra: Partial<BehaviourDoc> = {}): BehaviourDoc => ({ ...doc("t", { rules }), ...extra });
const codes = (r: ReturnType<typeof compileBehaviour>) => r.diagnostics.filter((d) => d.severity === "error").map((d) => d.code);

describe("compiler", () => {
  it("compiles a valid document into compact instructions", () => {
    const r = compileBehaviour(base([{ on: { type: "interact" }, do: [{ type: "toast", players: "event", text: "hi" }, { type: "wait", seconds: 1 }, { type: "sound", name: "ding" }] }]));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.program.rules).toHaveLength(1);
    expect(r.program.hash).toBe(contentHashOfJson(base([{ on: { type: "interact" }, do: [{ type: "toast", players: "event", text: "hi" }, { type: "wait", seconds: 1 }, { type: "sound", name: "ding" }] }])));
    expect(r.program.rules[0]?.code.length).toBeGreaterThanOrEqual(4);
  });

  it("reports schema errors with paths", () => {
    const bad = base([{ on: { type: "interact" }, do: [{ type: "stop" }] }]);
    const r = compileBehaviour({ ...bad, rules: [{ on: { type: "interact" }, do: [{ type: "explode" }] }] });
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("schema");
    expect(r.diagnostics[0]?.path).toMatch(/rules/);
  });

  it("rejects unsupported versions", () => {
    expect(codes(compileBehaviour({ ...base([{ on: { type: "start" }, do: [{ type: "stop" }] }]), schemaVersion: 2 }))).toContain("unsupportedSchemaVersion");
    expect(codes(compileBehaviour({ ...base([{ on: { type: "start" }, do: [{ type: "stop" }] }]), sdkVersion: "2.0.0" }))).toContain("unsupportedSdkVersion");
  });

  it("checks params, vars and timers", () => {
    const r = compileBehaviour(
      base([
        { on: { type: "interact" }, do: [{ type: "addScore", players: "event", amount: { param: "nope" } }] },
        { on: { type: "interact" }, do: [{ type: "setVar", var: "ghost", value: 1 }] },
        { on: { type: "timer", name: "t1" }, do: [{ type: "stop" }] },
      ]),
    );
    expect(r.ok).toBe(false);
    expect(codes(r)).toEqual(expect.arrayContaining(["unknownParam", "unknownVar", "unknownTimer"]));
  });

  it("type-checks var assignment", () => {
    const r = compileBehaviour(base([{ on: { type: "interact" }, do: [{ type: "setVar", var: "n", value: "text" }] }], { vars: [{ name: "n", scope: "world", type: "number", default: 0 }] }));
    expect(r.ok).toBe(false);
    expect(codes(r).some((c) => c === "varType" || c === "typeMismatch")).toBe(true);
  });

  it("enforces budgets: repeat bounds, unbounded loops, node count, spawns", () => {
    expect(codes(compileBehaviour(base([{ on: { type: "interact" }, do: [{ type: "repeat", times: 1000, do: [{ type: "stop" }] }] }])))).toContain("budgetRepeat");
    expect(codes(compileBehaviour(base([{ on: { type: "interact" }, do: [{ type: "repeat", times: { var: "n" }, do: [{ type: "stop" }] }] }], { vars: [{ name: "n", scope: "world", type: "number", default: 0 }] })))).toContain("unboundedLoop");
    const nested = { type: "repeat" as const, times: 50, do: [{ type: "repeat" as const, times: 50, do: [{ type: "sound" as const, name: "x" }] }] };
    expect(codes(compileBehaviour(base([{ on: { type: "interact" }, do: [nested] }])))).toContain("budgetRepeat");
    const many = Array.from({ length: 64 }, () => ({ type: "sound" as const, name: "x" }));
    const big = base(Array.from({ length: 10 }, () => ({ on: { type: "interact" as const }, do: many })));
    expect(codes(compileBehaviour(big))).toContain("budgetNodes");
    expect(codes(compileBehaviour(base([{ on: { type: "interact" }, do: [{ type: "spawn", prefab: "crate", at: "self", count: 500 }] }])))).toContain("budgetSpawns");
    // A param-driven repeat is fine when the param declares a max.
    const ok = compileBehaviour(base([{ on: { type: "interact" }, do: [{ type: "repeat", times: { param: "n" }, do: [{ type: "stop" }] }] }], { params: [{ name: "n", type: "number", default: 3, min: 0, max: 10 }] }));
    expect(ok.ok).toBe(true);
  });

  it("compiles every built-in hook", () => {
    for (const name of BUILTIN_NAMES) {
      const r = compileBehaviour(builtinDoc(name));
      expect(r.ok, `${name}: ${JSON.stringify(r.diagnostics)}`).toBe(true);
    }
  });

  it("binds against a world: unknown entities / children / anchors are errors", () => {
    const st = world([ent("castle", { anchors: { gate: { position: [0, 0, 5] } } as never }), ent("castle-bridge", { parent: "castle" })]);
    const idx = worldIndexFromState(st);
    const good = compileBehaviour(base([{ on: { type: "interact" }, do: [{ type: "remove", target: { child: "bridge" } }, { type: "teleport", players: "event", to: { at: "self", anchor: "gate" } }] }]));
    expect(good.ok).toBe(true);
    if (!good.ok) return;
    expect(bindBehaviour(good.program, { entityId: "castle", key: "b", params: {} }, idx).ok).toBe(true);
    const bad = bindBehaviour(good.program, { entityId: "castle-bridge", key: "b", params: {} }, idx);
    expect(bad.ok).toBe(false);
    expect(bad.diagnostics.map((d) => d.code)).toEqual(expect.arrayContaining(["unknownChild"]));
    const missing = compileBehaviour(base([{ on: { type: "interact" }, do: [{ type: "remove", target: { id: "nowhere" } }] }]));
    if (!missing.ok) throw new Error("compile");
    expect(bindBehaviour(missing.program, { entityId: "castle", key: "b", params: {} }, idx).diagnostics.map((d) => d.code)).toContain("unknownEntity");
  });

  it("checks instance param types and ranges at bind time", () => {
    const st = world([ent("a")]);
    const r = compileBehaviour(builtinDoc("drawbridge"));
    if (!r.ok) throw new Error("compile");
    const b = bindBehaviour(r.program, { entityId: "a", key: "d", params: { durationS: "slow" } }, worldIndexFromState(st));
    expect(b.ok).toBe(false);
    expect(b.diagnostics.map((d) => d.code)).toContain("paramType");
    const c = bindBehaviour(r.program, { entityId: "a", key: "d", params: { durationS: 600 } }, worldIndexFromState(st));
    expect(c.diagnostics.map((d) => d.code)).toContain("paramRange");
  });
});

describe("tool schema", () => {
  it("is strict-schema clean (docs/probes/ai.md rules)", () => {
    const { toolForm } = behaviourJsonSchemas();
    expect(lintStrictSchema(toolForm)).toEqual([]);
    expect(toolForm.type).toBe("object");
  });

  it("round-trips documents through the flat tool form", () => {
    for (const name of BUILTIN_NAMES) {
      const d = builtinDoc(name);
      const back = fromToolForm(JSON.parse(JSON.stringify(toToolForm(d))));
      expect(back.ok, name).toBe(true);
      if (!back.ok) continue;
      const r = compileBehaviour(back.doc);
      expect(r.ok, `${name}: ${JSON.stringify(r.diagnostics.slice(0, 2))}`).toBe(true);
      // The tool form always carries rule ids (generated `r<n>` when the source had none).
      const withIds = { ...d, rules: d.rules.map((x, i) => ({ ...x, id: x.id ?? `r${i}` })) };
      if (r.ok) expect(r.program.hash).toBe(contentHashOfJson(withIds));
    }
  });

  it("lists the fixed vocabulary", () => {
    const v = vocabulary();
    expect(new Set(v.map((x) => x.family))).toEqual(new Set(["event", "pred", "act"]));
    const names = v.map((x) => x.kind);
    expect(names.some((k) => k.endsWith("claim"))).toBe(true);
    expect(names.some((k) => k.endsWith("proximity"))).toBe(true);
    expect(v.filter((x) => x.family === "event")).toHaveLength(20);
  });
});

describe("BehaviourCompiler seam", () => {
  const c = createBehaviourCompiler({ fromToolForm });
  it("returns procgen-compatible refs for built-ins", async () => {
    const out = await c.compile({ kind: "drawbridge", params: {} });
    expect(out.builtin).toBe(true);
    expect(out.ref).toBe(builtinRef("drawbridge"));
  });
  it("compiles custom documents and rejects invalid ones with typed diagnostics", async () => {
    const d = base([{ on: { type: "interact" }, do: [{ type: "toast", players: "event", text: "hello" }] }]);
    const out = await c.compile({ kind: "custom", params: {}, document: d });
    expect(out.builtin).toBe(false);
    expect(out.ref).toBe(contentHashOfJson(d));
    await expect(c.compile({ kind: "custom", params: {}, document: { ...d, rules: [] } })).rejects.toBeInstanceOf(BehaviourCompileError);
  });
});
