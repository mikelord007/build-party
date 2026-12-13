/**
 * Strict, flat "tool form" of a behaviour document for LLM tool calls, following the portable
 * strict-schema rules in docs/probes/ai.md: root object, additionalProperties:false everywhere,
 * every property required (no optional / nullable fields at all, so 0 union slots), no records
 * (arguments are `[{ name, valueJson }]`), no recursion (the tree is a flat node list with id
 * references), no oneOf / allOf / not, no maxItems, minItems only 0 / 1.
 *
 * `fromToolForm` rebuilds the nested document (then validated + compiled as usual); `toToolForm`
 * flattens an existing document so a model can edit it.
 */
import { z } from "zod";
import { type Diagnostic, diag } from "./errors.js";
import { Action, BehaviourDoc, Event, PARAM_TYPES, Pred, VAR_SCOPES } from "./schema.js";

type AnyObj = Record<string, unknown>;

function unlazy(s: unknown): unknown {
  const def = (s as { _zod?: { def?: { type?: string; getter?: () => unknown } } })._zod?.def;
  return def?.type === "lazy" && def.getter ? def.getter() : s;
}

function optionsOf(s: unknown): { kind: string; args: string[] }[] {
  const u = unlazy(s) as { options?: { shape: Record<string, unknown> }[] };
  return (u.options ?? []).map((o) => {
    const shape = o.shape;
    const typeDef = (shape.type as { _zod?: { def?: { values?: unknown[] } } })._zod?.def;
    const kind = String(typeDef?.values?.[0] ?? "?");
    return { kind, args: Object.keys(shape).filter((k) => k !== "type") };
  });
}

/** Child slots (node references) per node family: everything else is an argument. */
const CHILD_SLOTS = new Set(["all", "any", "not", "cond", "then", "else", "do", "branches"]);

export interface VocabularyEntry {
  kind: string;
  family: "event" | "pred" | "act";
  args: string[];
  children: string[];
}

let vocab: VocabularyEntry[] | null = null;
/** Every node kind with its argument and child-slot names (for prompts and the kind enum). */
export function vocabulary(): VocabularyEntry[] {
  if (!vocab) {
    const out: VocabularyEntry[] = [];
    for (const [family, schema] of [["event", Event], ["pred", Pred], ["act", Action]] as const) {
      for (const o of optionsOf(schema)) {
        out.push({ kind: `${family}.${o.kind}`, family, args: o.args.filter((a) => !CHILD_SLOTS.has(a)), children: o.args.filter((a) => CHILD_SLOTS.has(a)) });
      }
    }
    vocab = out;
  }
  return vocab;
}

export function toolFormSchema() {
  const kinds = vocabulary().map((v) => v.kind) as [string, ...string[]];
  const Arg = z.strictObject({ name: z.string().describe("argument name"), valueJson: z.string().describe("argument value as JSON (numbers, strings, [x,y,z], selector objects, expressions)") });
  const Slot = z.strictObject({ slot: z.string().describe('child slot: "all" | "any" | "not" | "cond" | "then" | "else" | "do" | "branch0".."branch7"'), ids: z.array(z.string()) });
  return z.strictObject({
    name: z.string(),
    description: z.string().describe('"" for none'),
    params: z.array(
      z.strictObject({ name: z.string(), type: z.enum(PARAM_TYPES), defaultJson: z.string(), rangeJson: z.string().describe('"" or "[min,max]"'), description: z.string() }),
    ),
    vars: z.array(z.strictObject({ name: z.string(), scope: z.enum(VAR_SCOPES), type: z.enum(["number", "boolean", "string"]), defaultJson: z.string(), rangeJson: z.string(), public: z.boolean() })),
    timers: z.array(z.string()),
    nodes: z.array(z.strictObject({ id: z.string(), kind: z.enum(kinds), args: z.array(Arg), children: z.array(Slot) })).min(1),
    rules: z
      .array(
        z.strictObject({
          id: z.string(),
          event: z.string().describe("id of an event.* node"),
          condition: z.string().describe('id of a pred.* node or ""'),
          actions: z.array(z.string()).min(1).describe("ids of act.* nodes, in order"),
          cooldownSec: z.number(),
          once: z.enum(["none", "perPlayer", "perRound", "perPlayerRound", "forever"]),
          when: z.enum(["always", "round", "build"]),
        }),
      )
      .min(1),
  });
}

export type ToolForm = z.infer<ReturnType<typeof toolFormSchema>>;

/** JSON Schema of the tool form (strict / portable) and of the nested document (reference only). */
export function behaviourJsonSchemas(): { toolForm: Record<string, unknown>; document: Record<string, unknown> } {
  return {
    toolForm: z.toJSONSchema(toolFormSchema(), { io: "input" }) as Record<string, unknown>,
    document: z.toJSONSchema(BehaviourDoc, { io: "input", unrepresentable: "any", cycles: "ref" }) as Record<string, unknown>,
  };
}

/** Compact text catalogue for prompts: `act.moveTo(target, to, by, seconds, easing)`... */
export function vocabularyText(): string {
  return vocabulary()
    .map((v) => `${v.kind}(${v.args.join(", ")})${v.children.length ? ` children: ${v.children.join(", ")}` : ""}`)
    .join("\n");
}

function parseJson(s: string, path: string, ds: Diagnostic[]): unknown {
  try {
    return JSON.parse(s);
  } catch {
    ds.push(diag("schema", path, `invalid JSON: ${s.slice(0, 60)}`));
    return undefined;
  }
}

/** Rebuild the nested document from the flat tool form. */
export function fromToolForm(input: unknown): { ok: true; doc: unknown } | { ok: false; diagnostics: Diagnostic[] } {
  const parsed = toolFormSchema().safeParse(input);
  if (!parsed.success) return { ok: false, diagnostics: parsed.error.issues.slice(0, 32).map((i) => diag("schema", i.path.join("."), i.message)) };
  const f = parsed.data;
  const ds: Diagnostic[] = [];
  const nodes = new Map(f.nodes.map((n, i) => [n.id, { n, i }]));
  if (nodes.size !== f.nodes.length) ds.push(diag("duplicateName", "nodes", "duplicate node ids"));
  const building = new Set<string>();
  const build = (id: string, family: "event" | "pred" | "act", path: string, depth: number): AnyObj | undefined => {
    const e = nodes.get(id);
    if (!e) {
      ds.push(diag("schema", path, `unknown node id "${id}"`));
      return undefined;
    }
    if (building.has(id) || depth > 24) {
      ds.push(diag("unboundedLoop", path, `node "${id}" references itself (cycles are not allowed)`));
      return undefined;
    }
    const { n, i } = e;
    const [fam, kind] = n.kind.split(".") as [string, string];
    if (fam !== family) {
      ds.push(diag("typeMismatch", path, `node "${id}" is ${n.kind}, expected a ${family}.* node`));
      return undefined;
    }
    building.add(id);
    const o: AnyObj = { type: kind };
    for (const a of n.args) {
      if (a.name === "type") continue;
      o[a.name] = parseJson(a.valueJson, `nodes[${i}].args.${a.name}`, ds);
    }
    for (const s of n.children) {
      const childFamily = s.slot === "cond" || s.slot === "all" || s.slot === "any" || s.slot === "not" ? "pred" : "act";
      const kids = s.ids.map((cid, k) => build(cid, childFamily, `nodes[${i}].children.${s.slot}[${k}]`, depth + 1)).filter((x): x is AnyObj => x !== undefined);
      const m = /^branch(\d)$/.exec(s.slot);
      if (m) {
        const branches = (o.branches as AnyObj[][] | undefined) ?? [];
        branches[Number(m[1])] = kids;
        o.branches = branches;
      } else if (s.slot === "not" || s.slot === "cond") o[s.slot] = kids[0];
      else o[s.slot] = kids;
    }
    if (Array.isArray(o.branches)) o.branches = (o.branches as unknown[]).filter((b) => b !== undefined);
    building.delete(id);
    return o;
  };
  const params = f.params.map((p, i) => {
    const o: AnyObj = { name: p.name, type: p.type, default: parseJson(p.defaultJson, `params[${i}].defaultJson`, ds) };
    if (p.rangeJson) {
      const r = parseJson(p.rangeJson, `params[${i}].rangeJson`, ds);
      if (Array.isArray(r) && r.length === 2) {
        o.min = r[0];
        o.max = r[1];
      }
    }
    if (p.description) o.description = p.description;
    return o;
  });
  const vars = f.vars.map((v, i) => {
    const o: AnyObj = { name: v.name, scope: v.scope, type: v.type, default: parseJson(v.defaultJson, `vars[${i}].defaultJson`, ds) };
    if (v.rangeJson) {
      const r = parseJson(v.rangeJson, `vars[${i}].rangeJson`, ds);
      if (Array.isArray(r) && r.length === 2) {
        o.min = r[0];
        o.max = r[1];
      }
    }
    if (v.public) o.public = true;
    return o;
  });
  const rules = f.rules.map((r, i) => {
    const o: AnyObj = { id: r.id, on: build(r.event, "event", `rules[${i}].event`, 0), do: r.actions.map((a, k) => build(a, "act", `rules[${i}].actions[${k}]`, 0)) };
    if (r.condition) o.if = build(r.condition, "pred", `rules[${i}].condition`, 0);
    if (r.cooldownSec > 0) o.cooldownSec = r.cooldownSec;
    if (r.once !== "none") o.once = r.once;
    if (r.when !== "always") o.when = r.when;
    return o;
  });
  if (ds.length) return { ok: false, diagnostics: ds };
  const doc: AnyObj = { schemaVersion: 1, sdkVersion: "1.0.0", kind: "behaviour", name: f.name, params, vars, timers: f.timers, rules };
  if (f.description) doc.description = f.description;
  return { ok: true, doc };
}

/** Flatten a nested document into the tool form. */
export function toToolForm(d: BehaviourDoc): ToolForm {
  const nodes: ToolForm["nodes"] = [];
  let seq = 0;
  const add = (family: "event" | "pred" | "act", node: AnyObj): string => {
    const id = `n${++seq}`;
    const entry: ToolForm["nodes"][number] = { id, kind: `${family}.${String(node.type)}`, args: [], children: [] };
    nodes.push(entry);
    for (const [k, v] of Object.entries(node)) {
      if (k === "type" || v === undefined) continue;
      if (CHILD_SLOTS.has(k)) {
        if (k === "branches") (v as AnyObj[][]).forEach((b, bi) => entry.children.push({ slot: `branch${bi}`, ids: b.map((x) => add("act", x)) }));
        else if (k === "not" || k === "cond") entry.children.push({ slot: k, ids: [add("pred", v as AnyObj)] });
        else if (k === "all" || k === "any") entry.children.push({ slot: k, ids: (v as AnyObj[]).map((x) => add("pred", x)) });
        else entry.children.push({ slot: k, ids: (v as AnyObj[]).map((x) => add("act", x)) });
      } else entry.args.push({ name: k, valueJson: JSON.stringify(v) });
    }
    return id;
  };
  const rules = d.rules.map((r, i) => ({
    id: r.id ?? `r${i}`,
    event: add("event", r.on as unknown as AnyObj),
    condition: r.if ? add("pred", r.if as unknown as AnyObj) : "",
    actions: r.do.map((a) => add("act", a as unknown as AnyObj)),
    cooldownSec: r.cooldownSec ?? 0,
    once: r.once ?? ("none" as const),
    when: r.when ?? ("always" as const),
  }));
  return {
    name: d.name,
    description: d.description ?? "",
    params: d.params.map((p) => ({ name: p.name, type: p.type, defaultJson: JSON.stringify(p.default), rangeJson: p.min !== undefined || p.max !== undefined ? JSON.stringify([p.min ?? -1e6, p.max ?? 1e6]) : "", description: p.description ?? "" })),
    vars: d.vars.map((v) => ({ name: v.name, scope: v.scope, type: v.type, defaultJson: JSON.stringify(v.default), rangeJson: v.min !== undefined || v.max !== undefined ? JSON.stringify([v.min ?? -1e6, v.max ?? 1e6]) : "", public: v.public ?? false })),
    timers: [...d.timers],
    nodes,
    rules,
  };
}

/**
 * Check a JSON Schema against the portable strict rules (used by tests and available to callers).
 * Returns a list of violations.
 */
export function lintStrictSchema(schema: unknown): string[] {
  const out: string[] = [];
  const root = schema as AnyObj;
  if (root.type !== "object") out.push("root is not type:object");
  const walk = (s: unknown, path: string): void => {
    if (!s || typeof s !== "object") return;
    const o = s as AnyObj;
    for (const bad of ["oneOf", "allOf", "not", "if", "then", "else", "patternProperties", "dependentSchemas", "dependentRequired", "prefixItems", "maxItems"]) if (bad in o) out.push(`${path}: uses ${bad}`);
    if (o.$ref === "#" || (typeof o.$ref === "string" && o.$ref.startsWith("#/$defs"))) out.push(`${path}: uses $ref`);
    if (typeof o.minItems === "number" && o.minItems > 1) out.push(`${path}: minItems ${o.minItems}`);
    if (o.type === "object") {
      if (o.additionalProperties !== false) out.push(`${path}: additionalProperties is not false`);
      const props = Object.keys((o.properties as AnyObj | undefined) ?? {});
      const req = new Set((o.required as string[] | undefined) ?? []);
      for (const p of props) if (!req.has(p)) out.push(`${path}.${p}: not required`);
    }
    if (Array.isArray(o.type) || Array.isArray(o.anyOf)) out.push(`${path}: union type`);
    for (const [k, v] of Object.entries(o)) {
      if (k === "properties" && v && typeof v === "object") for (const [pk, pv] of Object.entries(v as AnyObj)) walk(pv, `${path}.${pk}`);
      else if (k === "items") walk(v, `${path}[]`);
      else if (k === "$defs" && v && typeof v === "object") for (const [dk, dv] of Object.entries(v as AnyObj)) walk(dv, `${path}.$defs.${dk}`);
    }
  };
  walk(root, "$");
  return out;
}
