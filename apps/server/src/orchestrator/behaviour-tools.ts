/**
 * Gameplay tool surface of the agent, backed by `@buildparty/game-sdk`:
 *
 * - STRICT read tools the model may call while planning (portable strict schemas, docs/probes/ai.md):
 *   `checkBehaviourTemplate` ({template, target, args:[{name,valueJson}]}) and `checkRules`
 *   ({changes:[{field, valueJson}]}). `checkBehaviourDocument` (the SDK's flat tool form) is NOT
 *   offered to Anthropic: with it the request's compiled grammar is rejected as too large (live 400,
 *   "compiled grammar is too large"); custom documents are compiled when the step runs and their
 *   diagnostics reach the repair turn instead. They expand /
 *   compile against the pinned world and answer with the SDK diagnostics, so the model can fix a
 *   behaviour before it plans it. Their inputs are exactly the `attachBehaviour` (template / custom
 *   document) and `setRules` step arguments.
 * - The shared expansion used by the `attachBehaviour` executor: target / reference resolution,
 *   argument decoding, `expandTemplate`, rules / environment value validation. Every failure is a
 *   ToolError with typed diagnostics (`templateInvalid`, `behaviourInvalid`, `rulesInvalid`) that the
 *   orchestrator's repair loop hands back to the model.
 */
import {
  checkTemplateParams,
  compileBehaviour,
  decodeToolArgs,
  type Diagnostic,
  expandTemplate,
  formatDiagnostics,
  fromToolForm,
  rulesToolSchema,
  TEMPLATE_PARAMS,
  TEMPLATE_TARGET_PARAM,
  type TemplateExpansion,
  type TemplateId,
  templateToolSchema,
  toolFormSchema,
} from "@buildparty/game-sdk";
import { type Change, getEntity, resolveDocPath, type WorldState } from "@buildparty/protocol";
import type { AnyToolSpec } from "../ai/provider.js";
import { ToolError } from "../ai/provider.js";
import type { WorldView } from "./world-view.js";

export interface TemplateInput {
  template: TemplateId;
  target: string;
  args: Array<{ name: string; valueJson: string }>;
}

const ENTITY_REF = /^(entity:|tag:|step:|selected(:|$)|lastJob$)/;
const PLACE_REF = /^(entity:|tag:|step:|landmark:|xz:|hit$|selection$|player$)/;

function diagError(code: "templateInvalid" | "behaviourInvalid" | "rulesInvalid" | "environmentInvalid", message: string, diagnostics: Diagnostic[], hint?: string): ToolError {
  return new ToolError(code, `${message}: ${formatDiagnostics(diagnostics).slice(0, 1500)}`, { ...(hint ? { hint } : {}), details: { diagnostics: diagnostics.slice(0, 50) } });
}

function hasStepRef(v: unknown): boolean {
  return typeof v === "string" ? v.startsWith("step:") : Array.isArray(v) ? v.some(hasStepRef) : false;
}

/**
 * Turn the strict template input into SDK template parameters against `view` (target and reference
 * strings resolved to ids / positions). `deferSteps`: leave `step:` references unresolved (planning
 * time, before the step exists) and report that instead of failing.
 */
export function templateParams(input: TemplateInput, view: WorldView, lastJobRoots: readonly string[] = [], o: { deferSteps?: boolean } = {}): { params: Record<string, unknown>; deferred: boolean } {
  const tp = TEMPLATE_TARGET_PARAM[input.template];
  const hint = `${input.template} params: ${TEMPLATE_PARAMS[input.template].join("; ")}`;
  const dec = decodeToolArgs(input.args);
  if (!dec.ok) throw diagError("templateInvalid", `template ${input.template}: bad arguments`, dec.diagnostics, hint);
  const params = dec.params;
  const unknown = checkTemplateParams(input.template, params);
  if (unknown.length) throw diagError("templateInvalid", `template ${input.template}: unknown parameters`, unknown, hint);
  let deferred = false;
  const ids = (ref: string): string[] => view.resolveTargets(ref, lastJobRoots);
  for (const [k, v] of Object.entries(params)) {
    if (typeof v !== "string") continue;
    if (/Tag$/.test(k)) {
      params[k] = v.replace(/^tag:/, "");
      continue;
    }
    if (o.deferSteps && hasStepRef(v)) {
      deferred = true;
      continue;
    }
    if (k === "centre" && PLACE_REF.test(v)) params[k] = view.resolvePlace(v).position;
    else if (ENTITY_REF.test(v)) {
      const r = ids(v);
      params[k] = k === tp.param && tp.many ? r : ["chests", "checkpoints", "plots"].includes(k) ? r : r[0];
    }
  }
  if (input.target && params[tp.param] === undefined) {
    if (o.deferSteps && input.target.startsWith("step:")) deferred = true;
    else {
      const r = ids(input.target);
      params[tp.param] = tp.many ? r : pickTarget(input.template, r, view);
    }
  }
  if (input.template === "race" && typeof params["track"] === "string") {
    // An explicit track ref can resolve to a sibling too (e.g. step:/tag: refs).
    params["track"] = pickTarget("race", [params["track"] as string, ...(input.target ? ids(input.target) : [])], view);
  }
  return { params, deferred };
}

/**
 * The one entity a single-target template means among several a ref resolved to. A race wants the
 * race-track root: live Dec 2026 the world-setup track piece tagged its karts `track` too, `tag:track`
 * resolved to a kart first, the start grid went on the kart and racers started on foot.
 */
export function pickTarget(template: string, ids: readonly string[], view: WorldView): string | undefined {
  if (template === "race") {
    // The recipe root carries "race" + "track"; generateStructure adds the kind tag "race-track".
    const isTrackEnt = (e: { tags: readonly string[] } | undefined) => !!e && (e.tags.includes("race-track") || (e.tags.includes("race") && e.tags.includes("track")));
    const isTrack = (id: string) => isTrackEnt(view.state.entities[id]);
    const hit = ids.find(isTrack);
    if (hit) return hit;
    // None of them is a track: the world's only race track, if there is exactly one.
    const tracks = Object.values(view.state.entities).filter((e) => e.parent === null && !e.pending && isTrackEnt(e));
    if (tracks.length === 1) return tracks[0]!.id;
  }
  return ids[0];
}

/** Expand a template input against `view` (throws `templateInvalid` with the SDK diagnostics). */
export function expandTemplateInput(input: TemplateInput, view: WorldView, lastJobRoots: readonly string[] = []): { expansion: TemplateExpansion; params: Record<string, unknown> } {
  const { params } = templateParams(input, view, lastJobRoots);
  const r = expandTemplate(input.template, params, view.state);
  if (!r.ok) throw diagError("templateInvalid", `template ${input.template} could not be applied`, r.diagnostics, `${input.template} params: ${TEMPLATE_PARAMS[input.template].join("; ")}`);
  return { expansion: r.expansion, params };
}

function docValue(doc: unknown, path: string): unknown {
  let cur: unknown = doc;
  for (const k of path.split(".")) {
    if (cur === null || typeof cur !== "object") return null;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur === undefined ? null : cur;
}

/**
 * Validated `rules.set` / `env.set` changes (value checked against the protocol path schema), with
 * `before` values for conflict detection and the inverse changes for undo.
 */
export function docChanges(which: "rules" | "environment", state: WorldState, fields: Array<{ field: string; value: unknown }>): { changes: Change[]; inverse: Change[] } {
  const changes: Change[] = [];
  const inverse: Change[] = [];
  const ds: Diagnostic[] = [];
  const doc = which === "rules" ? state.rules : state.environment;
  const op = which === "rules" ? "rules.set" : "env.set";
  fields.forEach((f, i) => {
    const p = resolveDocPath(which, f.field);
    if (!p) {
      ds.push({ code: "schema", severity: "error", path: `changes[${i}].field`, message: `${which} has no settable field '${f.field}'` });
      return;
    }
    const v = p.schema.safeParse(f.value);
    if (!v.success) {
      ds.push({ code: "schema", severity: "error", path: `changes[${i}].value`, message: `${f.field}: ${v.error.issues.slice(0, 2).map((x) => `${x.path.join(".") || "value"} ${x.message}`).join("; ")}` });
      return;
    }
    const before = docValue(doc, f.field);
    changes.push({ op, field: f.field, before, value: f.value } as Change);
    inverse.push({ op, field: f.field, value: before } as Change);
  });
  if (ds.length) throw diagError(which === "rules" ? "rulesInvalid" : "environmentInvalid", `invalid ${which} change`, ds);
  return { changes, inverse };
}

/** Decode `{changes:[{field, value} | {field, valueJson}]}` items. */
export function decodeDocChanges(items: ReadonlyArray<{ field: string; value?: unknown; valueJson?: string }>): Array<{ field: string; value: unknown }> {
  const ds: Diagnostic[] = [];
  const out = items.map((c, i) => {
    if (c.valueJson === undefined) return { field: c.field, value: c.value ?? null };
    try {
      return { field: c.field, value: JSON.parse(c.valueJson) as unknown };
    } catch {
      ds.push({ code: "schema", severity: "error", path: `changes[${i}].valueJson`, message: `invalid JSON: ${c.valueJson.slice(0, 60)}` });
      return { field: c.field, value: null };
    }
  });
  if (ds.length) throw diagError("rulesInvalid", "invalid rule value", ds);
  return out;
}

/** Strict, read-only gameplay tools for the planning turn (dry runs against the pinned world). */
export function behaviourReadTools(getView: () => WorldView): AnyToolSpec[] {
  const [template, , rules] = allBehaviourReadTools(getView);
  return [template!, rules!];
}

/** All three check tools, including the large `checkBehaviourDocument` (not sent to providers). */
export function allBehaviourReadTools(getView: () => WorldView): AnyToolSpec[] {
  return [
    {
      name: "checkBehaviourTemplate",
      description:
        "Dry-run a game-SDK behaviour template (drawbridge, patrolCircle, friendlyMount, grantFlight, treasureHunt, frozenLake, race, obstacleCourse, farm, amusementRide, npcQuest, teamCapture) against the world: returns the behaviour documents it would attach, the game rules it sets and any diagnostics. Its input is exactly the argsJson of an attachBehaviour template step. Call it when unsure about a template's parameters or target.",
      permission: "read",
      input: templateToolSchema(),
      async execute(i: TemplateInput) {
        const v = getView();
        const { params, deferred } = templateParams(i, v, [], { deferSteps: true });
        if (deferred) return { ok: true, deferred: true, note: "step: references resolve when the plan runs; parameters and argument JSON checked", params };
        const r = expandTemplate(i.template, params, v.state);
        if (!r.ok) throw diagError("templateInvalid", `template ${i.template} could not be applied`, r.diagnostics, `${i.template} params: ${TEMPLATE_PARAMS[i.template].join("; ")}`);
        const behaviours = r.expansion.behaviours.map((b) => {
          const c = compileBehaviour(b.doc);
          return { entityId: b.entityId, entityName: getEntity(v.state, b.entityId)?.name ?? null, key: b.key, document: b.doc.name, rules: b.doc.rules.length, compiled: c.ok, diagnostics: c.ok ? [] : c.diagnostics.slice(0, 8) };
        });
        return { ok: behaviours.every((b) => b.compiled), behaviours: behaviours.slice(0, 24), behaviourCount: behaviours.length, rules: r.expansion.rules, environment: r.expansion.environment, notes: r.expansion.notes };
      },
    },
    {
      name: "checkBehaviourDocument",
      description:
        "Validate and compile a custom behaviour document in the flat tool form (nodes referenced by id; event / pred / act kinds from the vocabulary in the instructions). Returns the compiled summary or the compiler diagnostics (code, path, message, hint). Its input is exactly the behaviour.document of an attachBehaviour custom step. Use it only when no template fits.",
      permission: "read",
      input: toolFormSchema(),
      async execute(i: unknown) {
        const conv = fromToolForm(i);
        if (!conv.ok) throw diagError("behaviourInvalid", "behaviour tool form is invalid", conv.diagnostics);
        const c = compileBehaviour(conv.doc);
        if (!c.ok) throw diagError("behaviourInvalid", `behaviour document is invalid (${c.diagnostics.length} problem(s))`, c.diagnostics, c.diagnostics[0]?.hint);
        return { ok: true, name: c.program.name, ref: c.program.hash, rules: c.program.rules.map((r) => ({ id: r.id, on: r.on.type, instructions: r.code.length })), affectsRound: c.program.affectsRound, warnings: c.diagnostics.slice(0, 8) };
      },
    },
    {
      name: "checkRules",
      description: "Validate game-rules changes (mode, winCondition, roundDurationSec, collectibles, laps, flightAllowed, scoring.*, teams, hostLock, ...) against the world's current rules. Its input is exactly the argsJson of a setRules step.",
      permission: "read",
      input: rulesToolSchema(),
      async execute(i: { changes: Array<{ field: string; valueJson: string }> }) {
        const v = getView();
        const { changes } = docChanges("rules", v.state, decodeDocChanges(i.changes));
        return { ok: true, changes: changes.map((c) => ({ field: (c as { field: string }).field, before: (c as { before?: unknown }).before ?? null, value: (c as { value: unknown }).value })) };
      },
    },
  ];
}
