/**
 * Deterministic rule-based planner and repairer used with AI_PROVIDER=fixture. It is NOT a model:
 * jobs it plans are labelled `provider: "fixture"` everywhere (job record, progress, thread, logs).
 * It goes through the same tool executor path as the model providers (read tools via callTools),
 * and its plans are executed by the same real tools, checks and repair loop.
 */
import { worldBounds } from "@buildparty/protocol";
import type { FixtureHandler } from "../ai/provider.js";
import type { Plan, PlanStep, Repair } from "./plan.js";
import type { WorldView } from "./world-view.js";

const COLOURS: Record<string, string> = {
  red: "#D03030",
  blue: "#3060D0",
  green: "#30A040",
  yellow: "#E0C030",
  purple: "#8040B0",
  orange: "#E07020",
  white: "#F0F0F0",
  black: "#202020",
  pink: "#E070A0",
  gold: "#D4AF37",
  grey: "#808080",
  gray: "#808080",
  brown: "#7A5230",
};

const NUMBERS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, few: 3, some: 3, couple: 2 };

function step(id: string, tool: PlanStep["tool"], label: string, args: unknown, dependsOn: string[] = [], waitFor: string | null = null): PlanStep {
  return { id, tool, label, argsJson: JSON.stringify(args), dependsOn, waitFor };
}

function countIn(text: string, noun: RegExp, dflt: number): number {
  const m = new RegExp(`\\b(\\d+|${Object.keys(NUMBERS).join("|")})\\s+(?:\\w+\\s+)?${noun.source}`, "i").exec(text);
  if (!m) return dflt;
  const n = /^\d+$/.test(m[1]!) ? Number(m[1]) : NUMBERS[m[1]!.toLowerCase()]!;
  return Math.max(1, Math.min(24, n));
}

export interface FixturePlanInput {
  prompt: string;
  /** Answer to the agent's one clarification question, if it asked. */
  answer: string | null;
  view: WorldView;
  /** Tags produced by unfinished jobs in this world (cross-job dependencies). */
  inProduction: string[];
  /** The player attached a reference image to this request. */
  referenceImage?: boolean;
}

function plan(p: Partial<Plan> & Pick<Plan, "reply" | "intent" | "steps">): Plan {
  return { costCategory: "cheap", clarification: null, affectedEntityIds: [], produces: [], successConditions: [], preview: false, ...p };
}

/** Rules standing in for the planning model. */
export function fixturePlan(i: FixturePlanInput): Plan {
  const text = `${i.prompt} ${i.answer ?? ""}`.toLowerCase();
  const v = i.view;
  const sel = v.selection;
  const selectedCount = sel?.selected.filter((s) => v.state.entities[s.id]).length ?? 0;
  const hasHit = !!(sel?.hit || sel?.markedGround);
  const at = hasHit ? "hit" : selectedCount ? "selection" : "player";
  const castleId = v.findTagged("castle");
  const castleComing = !castleId && i.inProduction.includes("castle");
  const aroundCastle = /\b(around|near|next to|by|beside|behind|guard(?:ing)?)\b[^.]*\bcastle\b/.test(text);

  if (/\bundo\b|\btake (?:that|it) back\b|\brevert\b/.test(text)) {
    return plan({ reply: "Undoing my last change.", intent: "undo", costCategory: "free", steps: [step("undo", "undoLastJob", "Undoing my last change", { count: 1 })] });
  }

  // Image-to-3D: a picture is attached and the request asks to make it (into) 3D / a model.
  if (i.referenceImage && /\b(3d|model|picture|photo|image|drawing|sketch)\b/.test(text)) {
    return plan({
      reply: "Turning your picture into a 3D model.",
      intent: "build",
      costCategory: "expensive",
      produces: ["model"],
      steps: [step("model", "generateModel", "Turning your picture into a 3D model", { prompt: "model from the player's picture", targetHeight: 3, rideable: false, place: { at }, referenceImage: "job" })],
    });
  }

  // Alternate worlds: "make this world sci-fi", "underwater version", "turn it into a winter world".
  const theme = rethemeTarget(text);
  if (theme) {
    const name = theme === "scifi" ? "sci-fi" : theme;
    const target = selectedCount && /\b(this|these|selected|it)\b/.test(text) && !/\b(world|island|everything|whole|version)\b/.test(text) ? "selected" : "all";
    return plan({
      reply: `Making ${target === "all" ? "an alternate " + name + " version of this world: same layout, new look" : `the selection ${name}`}.`,
      intent: "edit",
      costCategory: "cheap",
      steps: [step("retheme", "retheme", `Turning ${target === "all" ? "the world" : "the selection"} ${name}`, { theme, target, environment: target === "all" })],
    });
  }

  const colour = Object.keys(COLOURS).find((c) => new RegExp(`\\b${c}\\b`).test(text));
  if (selectedCount && colour && /\b(paint|make|colou?r|turn)\b/.test(text) && !/\b(build|add|place|plant)\b/.test(text)) {
    const target = /\bleft\b/.test(text) ? "selected:left" : /\bright\b/.test(text) ? "selected:right" : /\bnearest|closest\b/.test(text) ? "selected:nearest" : "selected";
    const ids = v.resolveTargetsSafe(target);
    return plan({
      reply: `Painting ${target === "selected" ? (selectedCount > 1 ? "the selected objects" : "it") : `the ${target.slice(9)} one`} ${colour}.`,
      intent: "edit",
      costCategory: "free",
      affectedEntityIds: ids,
      steps: [step("paint", "editEntities", `Painting ${target === "selected" ? "the selection" : `the ${target.slice(9)} one`} ${colour}`, { edits: [{ target, colour: COLOURS[colour] }] })],
    });
  }
  if (selectedCount && /\b(twice as (big|large|tall)|double (the )?size|bigger|larger)\b/.test(text)) {
    return plan({ reply: "Making it twice as large.", intent: "edit", costCategory: "free", affectedEntityIds: v.resolveTargetsSafe("selected"), steps: [step("scale", "editEntities", "Making it twice as large", { edits: [{ target: "selected", scale: 2 }] })] });
  }
  if (selectedCount && /\b(half the size|smaller|shrink)\b/.test(text)) {
    return plan({ reply: "Making it smaller.", intent: "edit", costCategory: "free", affectedEntityIds: v.resolveTargetsSafe("selected"), steps: [step("scale", "editEntities", "Making it half the size", { edits: [{ target: "selected", scale: 0.5 }] })] });
  }
  if (selectedCount && /\b(delete|remove|get rid of)\b/.test(text)) {
    const ids = v.resolveTargetsSafe("selected");
    return plan({ reply: "Removing the selection. Confirm to apply.", intent: "delete", costCategory: "free", affectedEntityIds: ids, preview: true, steps: [step("remove", "editEntities", `Removing ${ids.length} object${ids.length > 1 ? "s" : ""}`, { edits: [{ target: "selected", delete: true }] })] });
  }

  const game = gameplayPlan(text, v, { selectedCount, at, hasHit, castleId, castleComing });
  if (game) return game;

  // Towers beside the gate (room for horses) -> composePrefab with a gap constraint (repairable).
  if (/\btowers?\b/.test(text) && /\b(gate|entrance|beside|either side|both sides)\b/.test(text)) {
    const n = Math.max(2, countIn(text, /towers?/, 2));
    const minGap = /\bhorses?|carts?|wagons?|room\b/.test(text) ? 4 : 2;
    const base = castleId ? "tag:castle#entrance" : at;
    void castleComing;
    const parts = Array.from({ length: Math.min(n, 4) }, (_, k) => ({ key: k === 0 ? "left" : k === 1 ? "right" : `t${k + 1}`, kind: "tower", params: { height: 9 }, offset: { x: (k % 2 === 0 ? -1 : 1) * 2.5 * (1 + Math.floor(k / 2)), y: 0, z: castleId ? -4 : 0 }, yawDeg: 0 }));
    const steps = [
      step("towers", "composePrefab", `Placing ${parts.length} little towers beside the gate`, {
        name: "Gate towers",
        parts,
        gaps: [{ a: "left", b: "right", minGap }],
        place: castleId ? { at: base, faceToward: "tag:castle" } : { at: base },
      }),
    ];
    if (castleId) steps.push(step("check-gate", "simulate", "Checking horses can still get through the gate", { test: "entranceUsable", subject: `entity:${castleId}`, include: ["towers"], anchor: "entrance", length: 14, halfWidth: minGap / 2 }, ["towers"]));
    return plan({ reply: `Adding ${parts.length} small towers beside the gate, leaving at least ${minGap} m between them.`, intent: "build", produces: ["towers"], successConditions: [`gap between the towers >= ${minGap} m`, ...(castleId ? ["castle entrance stays usable"] : [])], steps });
  }

  if (/\b(forest|trees|woods)\b/.test(text)) {
    const variant = /\boak\b/.test(text) ? "oak" : /\bbirch\b/.test(text) ? "birch" : /\bpalm\b/.test(text) ? "palm" : "pine";
    const count = /\bsmall|few\b/.test(text) ? 20 : 48;
    const around = aroundCastle ? "tag:castle" : at;
    const waitFor = aroundCastle && !castleId ? "castle" : null;
    const steps = [
      step("forest", "scatterInstances", `Planting about ${count} ${variant} trees${aroundCastle ? " around the castle" : ""}`, {
        prototypes: [{ kind: "plant", params: { variant }, weight: 3 }, { kind: "plant", params: { variant: "bush" }, weight: 1 }],
        around,
        radius: aroundCastle ? 70 : 30,
        innerRadius: aroundCastle ? 34 : 0,
        count,
        minSpacing: 4,
        keepEntrancesClear: true,
        corridorWidth: 3,
        name: aroundCastle ? "Castle forest" : "Forest",
      }, [], waitFor),
    ];
    if (aroundCastle) steps.push(step("check-entrance", "simulate", "Checking the castle entrance is still clear", { test: "entranceUsable", subject: "tag:castle", include: ["forest"], anchor: "entrance", length: 20, halfWidth: 2 }, ["forest"]));
    return plan({ reply: `Planting a ${variant} forest${aroundCastle ? " around the castle, keeping the entrance clear" : ""}.`, intent: "build", costCategory: "standard", produces: ["forest"], successConditions: aroundCastle ? ["castle entrance not blocked by trees"] : [], steps });
  }

  const custom = /\b(?:generate|sculpt)\s+(?:a\s+)?(?:custom\s+)?(?:3d\s+)?(?:model\s+of\s+)?(?:an?\s+)?(.{2,80}?)\s*$/.exec(text);
  if (custom) {
    const subject = custom[1]!.replace(/\b(here|there)\b/g, "").trim() || "statue";
    const rideable = /\b(ride|rideable|mount)\b/.test(text);
    return plan({
      reply: rideable ? `Making a rideable ${subject}.` : `Generating a custom 3D model of ${subject}.`,
      intent: "build",
      costCategory: "expensive",
      produces: ["model"],
      steps: [step("model", "generateModel", "Generating a custom 3D model", { prompt: subject.replace(/\b(that i can ride|i can ride|rideable)\b/g, "").trim() || subject, targetHeight: 3, rideable, place: { at } })],
    });
  }

  if (/\bdragon\b/.test(text)) {
    const near = aroundCastle || /\bcastle\b/.test(text);
    const waitFor = near && !castleId ? "castle" : null;
    return plan({
      reply: near ? "Placing a rideable dragon next to the castle." : "Placing a rideable dragon.",
      intent: "build",
      produces: ["dragon"],
      steps: [step("dragon", "placePrefab", near ? "Placing a dragon beside the castle" : "Placing a dragon", { prefab: "dragon", place: near ? { at: "tag:castle", relation: "rightOf", distance: 45 } : { at }, name: "Dragon" }, [], waitFor)],
    });
  }

  if (/\b(chests?|treasure)\b/.test(text)) {
    const count = countIn(text, /(?:treasure\s+)?chests?/, 3);
    return plan({ reply: `Placing ${count} treasure chest${count > 1 ? "s" : ""}.`, intent: "build", produces: ["chests"], steps: [step("chests", "placePrefab", `Placing ${count} treasure chests`, { prefab: "treasure-chest", place: { at }, count, spacing: 3, name: "Treasure chest" })] });
  }

  if (/\bcastle\b/.test(text) && /\b(build|make|create|add|put|place|castle on|a castle)\b/.test(text)) {
    const where = selectedCount && !hasHit ? "selection" : hasHit ? "hit" : "landmark:hilltop";
    return plan({
      reply: "Building a castle there and checking its entrance is usable.",
      intent: "build",
      costCategory: "standard",
      produces: ["castle"],
      successConditions: ["castle sits on the ground", "entrance usable"],
      steps: [
        step("castle", "generateStructure", "Building a castle", { kind: "castle", params: {}, place: { at: where, faceToward: "player" }, name: "Castle", levelGround: true }),
        step("check-entrance", "simulate", "Checking the castle entrance is usable", { test: "entranceUsable", subject: "castle", anchor: "entrance", length: 16, halfWidth: 2 }, ["castle"]),
      ],
    });
  }

  const kind = /\b(house|cottage|tower|bridge|windmill|tavern|shop|farm|well|fountain)\b/.exec(text)?.[1];
  if (kind && /\b(build|make|create|add|put|place)\b/.test(text)) {
    const recipe = ["house", "tower", "bridge", "farm"].includes(kind);
    // "... and show me 3 alternatives": build one, then fan out held-aside variants of it (costly; the
    // job must carry the high-cost confirmation, see requestAlternatives).
    const alts = recipe && /\b(alternatives?|variations?|variants?|versions)\b/.test(text) ? Math.min(4, Math.max(2, countIn(text, /(?:alternatives?|variations?|variants?|versions)/, 3))) : 0;
    const build = recipe ? step(kind, "generateStructure", `Building a ${kind}`, { kind, params: {}, place: { at } }) : step(kind, "placePrefab", `Placing a ${kind}`, { prefab: kind, place: { at } });
    return plan({
      reply: `Building a ${kind} ${hasHit ? "where you pointed" : at === "selection" ? "by the selection" : "in front of you"}${alts ? ` and ${alts} alternatives to compare` : ""}.`,
      intent: "build",
      produces: [kind],
      ...(alts ? { costCategory: "expensive" as const } : {}),
      steps: alts ? [build, step("alternatives", "requestAlternatives", `Generating ${alts} alternatives`, { count: alts, reason: "the player asked for alternatives" }, [kind])] : [build],
    });
  }

  if (/\b(night|sunset|evening)\b/.test(text)) {
    return plan({ reply: "Turning it to evening.", intent: "environment", costCategory: "free", steps: [step("sky", "setEnvironment", "Changing the time of day", { changes: [{ field: "timeOfDay", value: /\bnight\b/.test(text) ? 22 : 19 }] })] });
  }

  return plan({
    reply: "What would you like me to build or change? For example: a castle here, a forest around it, or paint the selected tower blue.",
    intent: "clarify",
    costCategory: "free",
    clarification: "What would you like me to build or change?",
    steps: [],
  });
}

// ---------------------------------------------------------------------------------------------
// Gameplay rules (game-sdk templates, rules, environment)
// ---------------------------------------------------------------------------------------------

const CREATURES = ["dragon", "horse", "whale", "kart"] as const;
type V3 = [number, number, number];

/**
 * The theme of an alternate-world request, or null. Needs a theme word AND a "make it / version /
 * turn into" verb, so "build a sci-fi tower" stays a build.
 */
export function rethemeTarget(text: string): "medieval" | "scifi" | "underwater" | "tropical" | "winter" | null {
  const t = text.toLowerCase();
  const theme = /\b(sci-?fi|science fiction|futuristic|space ?age)\b/.test(t)
    ? "scifi"
    : /\b(underwater|under the sea|undersea|sunken)\b/.test(t)
      ? "underwater"
      : /\b(tropical|jungle)\b/.test(t)
        ? "tropical"
        : /\b(winter|wintry|snowy version|frozen version)\b/.test(t)
          ? "winter"
          : /\b(medieval|back to normal|original look)\b/.test(t)
            ? "medieval"
            : null;
  if (!theme) return null;
  const asks = /\b(make|turn|transform|convert|change|reskin|re-?theme)\b[^.]*\b(world|island|everything|it|this|these|whole|place|selected|selection)\b/.test(t) || /\b(version|alternate|alternative world|remix)\b/.test(t) || /\bre-?theme\b/.test(t);
  if (!asks) return null;
  if (/\b(build|add|place|plant|put|create)\b/.test(t) && !/\b(world|version|everything)\b/.test(t)) return null;
  return theme;
}

function numberIn(text: string, re: RegExp): number | null {
  const m = re.exec(text);
  if (!m) return null;
  const w = m[1]!.toLowerCase();
  return /^\d+$/.test(w) ? Number(w) : (NUMBERS[w] ?? null);
}

/** Template step args in the strict tool form (`[{name, valueJson}]`). */
function targs(o: Record<string, unknown>): Array<{ name: string; valueJson: string }> {
  return Object.entries(o).map(([name, value]) => ({ name, valueJson: JSON.stringify(value) }));
}

/** `n` walkable, dry ground points on a ring around `centre` (deterministic; shrinks the ring where the coast is near). */
export function spreadPoints(v: WorldView, centre: readonly number[], n: number, radius: number): V3[] {
  const sea = v.terrain.heightfield.seaLevel;
  const half = v.terrain.heightfield.size / 2 - 8;
  const out: V3[] = [];
  for (let k = 0; k < n; k++) {
    const ang = (k * 2 * Math.PI) / n + 0.35;
    for (const f of [1, 0.85, 0.7, 0.55, 0.4, 0.3]) {
      const x = centre[0]! + Math.sin(ang) * radius * f;
      const z = centre[2]! + Math.cos(ang) * radius * f;
      if (Math.abs(x) > half || Math.abs(z) > half) continue;
      const y = v.groundY(x, z);
      if (y < sea + 0.8 || v.slopeDeg(x, z) > 20) continue;
      if (out.some((p) => Math.hypot(p[0] - x, p[2] - z) < 6)) continue;
      out.push([Math.round(x * 10) / 10, y, Math.round(z * 10) / 10]);
      break;
    }
  }
  return out;
}

/** A track centre near `from` whose whole loop (radius `r`) stays on gentle, dry ground. */
export function trackSite(v: WorldView, from: readonly number[], r: number): V3 | null {
  const sea = v.terrain.heightfield.seaLevel;
  const half = v.terrain.heightfield.size / 2 - 8;
  let best: { p: V3; score: number } | null = null;
  for (const d of [r + 14, r + 30, r + 50]) {
    for (let k = 0; k < 8; k++) {
      const a = (k * Math.PI) / 4;
      const cx = from[0]! + Math.sin(a) * d;
      const cz = from[2]! + Math.cos(a) * d;
      let ok = true;
      let worst = 0;
      for (let j = 0; j < 16 && ok; j++) {
        for (const f of [0, 0.5, 1]) {
          const b = (j * Math.PI) / 8;
          const x = cx + Math.sin(b) * r * f;
          const z = cz + Math.cos(b) * r * f;
          if (Math.abs(x) > half || Math.abs(z) > half || v.groundY(x, z) < sea + 1) ok = false;
          else worst = Math.max(worst, v.slopeDeg(x, z));
        }
      }
      if (ok && (!best || worst < best.score)) best = { p: [Math.round(cx), v.groundY(cx, cz), Math.round(cz)], score: worst };
    }
    if (best && best.score < 14) break;
  }
  return best?.p ?? null;
}

/**
 * Gameplay prompts -> game-sdk templates / rules / environment. Deterministic stand-in for the
 * planning model; the steps go through the same strict tool forms, the real SDK compiler, the real
 * worker checks and the repair loop as a model's plan.
 */
function gameplayPlan(text: string, v: WorldView, c: { selectedCount: number; at: string; hasHit: boolean; castleId: string | null; castleComing: boolean }): Plan | null {
  const creature = CREATURES.find((k) => new RegExp(`\\b${k}s?\\b`).test(text)) ?? null;
  const selectedId = c.selectedCount ? (v.resolveTargetsSafe("selected")[0] ?? null) : null;
  const selectedKind = selectedId ? CREATURES.find((k) => v.state.entities[selectedId]?.assets.prefab?.id === k || v.state.entities[selectedId]?.tags.includes(k)) ?? null : null;

  // "let everyone fly" -> a rules change (a shrine / lever toggle uses the grantFlight template instead).
  if (/\b(fly|flight|flying)\b/.test(text) && /\b(everyone|everybody|all|players|us)\b/.test(text) && !/\bride\b/.test(text)) {
    if (/\b(lever|shrine|button|switch)\b/.test(text) && c.selectedCount) {
      return plan({ reply: "Turning it into a flight switch for everyone.", intent: "rules", costCategory: "free", steps: [step("flight", "attachBehaviour", "Adding a flight switch", { template: "grantFlight", target: "selected", args: [] })] });
    }
    return plan({ reply: "Everyone can fly now (Space / Shift to go up and down).", intent: "rules", costCategory: "free", successConditions: ["flightAllowed is true"], steps: [step("flight", "setRules", "Letting everyone fly", { changes: [{ field: "flightAllowed", valueJson: "true" }] })] });
  }

  // "make it snow and turn the lake into ice" -> environment (snow persists; the lake freezes solid).
  const snow = /\b(snow|snowy|snowing|blizzard)\b/.test(text);
  const ice = /\blake\b/.test(text) && /\b(ice|icy|freeze|frozen)\b/.test(text);
  if (snow || ice) {
    const changes: Array<{ field: string; value: unknown }> = [];
    if (snow) changes.push({ field: "weather", value: { kind: "snow", intensity: 0.8 } });
    if (ice) changes.push({ field: "lakeFrozen", value: true });
    return plan({ reply: `${snow ? "Making it snow" : ""}${snow && ice ? " and " : ""}${ice ? `${snow ? "f" : "F"}reezing the lake so you can walk on it` : ""}.`, intent: "environment", costCategory: "free", steps: [step("weather", "setEnvironment", snow && ice ? "Making it snow and freezing the lake" : snow ? "Making it snow" : "Freezing the lake", { changes })] });
  }

  // "raise it when the dragon comes close" -> drawbridge template with a proximity trigger.
  if (/\b(raise|lift|pull up|close)\b/.test(text) && /\b(when|whenever|if|as soon as)\b/.test(text) && creature) {
    const target = c.selectedCount ? "selected" : c.castleId ? "tag:castle" : null;
    if (!target) return null;
    const radius = /\b(very close|right next)\b/.test(text) ? 15 : 25;
    return plan({
      reply: `The drawbridge will rise by itself whenever a ${creature} comes within ${radius} m, and lower again when it leaves.`,
      intent: "edit",
      costCategory: "free",
      affectedEntityIds: v.resolveTargetsSafe(target),
      successConditions: [`drawbridge raises when a ${creature} is within ${radius} m`],
      steps: [step("bridge", "attachBehaviour", `Raising the drawbridge when a ${creature} comes close`, { template: "drawbridge", target, args: targs({ raiseTag: creature, raiseRadius: radius }) })],
    });
  }

  // "have a dragon circle the castle" -> patrolCircle template (places the creature first when there is none).
  if (/\b(circle|circles|circling|orbit|orbits|patrol|patrols|fly around|flies around)\b/.test(text) && creature) {
    const steps: PlanStep[] = [];
    const existing = v.findTagged(creature);
    const target = selectedKind === creature ? "selected" : existing ? `tag:${creature}` : `step:${creature}`;
    const aroundCastle = /\bcastle\b/.test(text);
    if (aroundCastle && !c.castleId && !c.castleComing) return null;
    if (target.startsWith("step:")) {
      const near = aroundCastle ? { at: "tag:castle", relation: "rightOf", distance: 45 } : { at: c.at };
      steps.push(step(creature, "placePrefab", `Placing a ${creature}`, { prefab: creature, place: near, name: creature[0]!.toUpperCase() + creature.slice(1) }, [], aroundCastle && !c.castleId ? "castle" : null));
    }
    let radius = 20;
    if (aroundCastle && c.castleId) {
      const b = worldBounds(v.state, c.castleId);
      radius = Math.round(Math.hypot(b.max[0] - b.min[0], b.max[2] - b.min[2]) / 2 + 14);
    }
    const args = targs({ radius, altitude: 14, speed: 8, ...(aroundCastle ? { centre: "tag:castle" } : {}) });
    steps.push(step("patrol", "attachBehaviour", `Sending the ${creature} circling${aroundCastle ? " the castle" : ""}`, { template: "patrolCircle", target, args }, target.startsWith("step:") ? [creature] : [], aroundCastle && !c.castleId ? "castle" : null));
    return plan({ reply: `The ${creature} will circle ${aroundCastle ? "the castle" : "here"} at ${radius} m.`, intent: steps.length > 1 ? "mixed" : "edit", produces: steps.length > 1 ? [creature] : [], steps });
  }

  // "make it friendly and let me ride it" -> friendlyMount template on the selected creature.
  if (/\b(friendly|tame|ride|rideable|mount)\b/.test(text) && (selectedId || creature)) {
    const kind = selectedKind ?? creature ?? "dragon";
    const target = selectedId ? "selected" : v.findTagged(kind) ? `tag:${kind}` : null;
    if (!target) return null;
    return plan({
      reply: `Your ${kind} is friendly now: walk up and interact to ${kind === "dragon" ? "fly it" : "ride it"}, interact again to get off.`,
      intent: "edit",
      costCategory: "free",
      affectedEntityIds: v.resolveTargetsSafe(target),
      steps: [step("mount", "attachBehaviour", `Making the ${kind} friendly and rideable`, { template: "friendlyMount", target, args: targs({ kind: kind === "kart" ? "kart" : kind === "horse" ? "horse" : "dragon" }) })],
    });
  }

  // "hide five chests around the island, 100 coins each, first to five wins" -> spread chests,
  // a real reachability check in the worker, then the treasureHunt template (behaviours + rules).
  if (/\bchests?\b/.test(text) && /\b(hide|hidden|hunt|coins?|wins?|around the island|scatter)\b/.test(text)) {
    const n = countIn(text, /(?:treasure\s+)?chests?/, 5);
    const coins = numberIn(text, /\b(\d+|one|two|three|four|five|ten)\s+coins?\b/) ?? 100;
    const win = numberIn(text, /\bfirst to (\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/) ?? n;
    const centre = c.hasHit ? v.resolvePlace("hit").position : v.resolvePlace("landmark:spawn").position;
    const pts = spreadPoints(v, centre, n, /\bisland\b/.test(text) ? 45 : 22);
    if (pts.length < n) return null;
    return plan({
      reply: `Hiding ${n} chests around the island: each gives ${coins} coins, first to ${win} wins. I'll check every chest can be reached on foot.`,
      intent: "mixed",
      costCategory: "cheap",
      produces: ["chests"],
      successConditions: ["every chest is reachable on foot from the spawn", `first to ${win} chests wins`],
      steps: [
        step("chests", "placePrefab", `Hiding ${n} treasure chests around the island`, { prefab: "treasure-chest", place: { at: "landmark:spawn" }, places: pts.map((p) => ({ at: `xz:${p[0]},${p[2]}`, faceToward: "landmark:spawn" })), name: "Treasure chest" }),
        step("check-chests", "simulate", "Checking every chest can be reached", { test: "reachability", include: ["chests"], from: "landmark:spawn" }, ["chests"]),
        step("hunt", "attachBehaviour", "Setting up the treasure hunt", { template: "treasureHunt", target: "step:chests", args: targs({ coins, winCount: win }) }, ["chests"]),
      ],
    });
  }

  // "build a track around the island" -> race-track recipe, checkpoints checked for reachability, race template.
  if (/\b(race\s*)?track\b/.test(text) && /\b(build|make|create|add|put|lay)\b/.test(text)) {
    const size = /\b(small|little)\b/.test(text) ? 30 : 45;
    const origin = c.hasHit ? v.resolvePlace("hit").position : v.resolvePlace("landmark:spawn").position;
    // The recipe's loop radius is size x (0.62..1.07): keep the whole loop plus its width on dry land.
    const site = /\baround the island\b/.test(text) || !c.hasHit ? trackSite(v, origin, size * 1.1 + 6) : origin;
    const laps = numberIn(text, /\b(\d+|one|two|three|four|five)\s+laps?\b/) ?? 3;
    const vehicle = /\b(karts?|cars?|drive|driving)\b/.test(text) ? "kart" : "none";
    return plan({
      reply: `Building a ${size} m race track${site ? "" : " here"} with ${laps} lap${laps > 1 ? "s" : ""}; I'll check every checkpoint can be reached.`,
      intent: "build",
      costCategory: "standard",
      produces: ["track"],
      successConditions: ["every checkpoint is reachable from the spawn", "a kart can lap the track through every checkpoint", "race rules set"],
      steps: [
        step("track", "generateStructure", "Building a race track", { kind: "race-track", params: { size, checkpoints: 4, startSlots: 8, barriers: false }, place: site ? { at: `xz:${site[0]},${site[2]}`, faceToward: "landmark:spawn" } : { at: c.at }, name: "Race track", levelGround: false }),
        step("check-track", "simulate", "Checking the checkpoints can be reached", { test: "reachability", subject: "track", from: "landmark:spawn" }, ["track"]),
        step("drive-track", "simulate", "Test-driving a lap", { test: "trackDriveable", subject: "track" }, ["track"]),
        step("race", "attachBehaviour", "Setting up the race", { template: "race", target: "step:track", args: targs({ laps, vehicle, powerUps: vehicle === "kart" }) }, ["track"]),
      ],
    });
  }
  return null;
}

/** Fixture handler for the planning turn: reads landmarks through the real tool path, then plans. */
export function fixturePlanner(i: FixturePlanInput): FixtureHandler<Plan> {
  return async (io) => {
    await io.callTools([{ name: "inspectWorld", input: { query: "landmarks", near: null, radius: null } }]);
    const p = fixturePlan(i);
    // Dry-run gameplay steps through the strict check tools (the same path a model uses).
    const checks: Array<{ name: string; input: unknown }> = [];
    for (const s of p.steps) {
      const a = JSON.parse(s.argsJson) as Record<string, unknown>;
      if (s.tool === "attachBehaviour" && typeof a.template === "string") checks.push({ name: "checkBehaviourTemplate", input: { template: a.template, target: a.target ?? "", args: a.args ?? [] } });
      if (s.tool === "setRules") checks.push({ name: "checkRules", input: a });
    }
    if (checks.length) await io.callTools(checks);
    return p;
  };
}

/** Rules standing in for the repair model: fix the actual error code. */
export function fixtureRepair(a: { failed: PlanStep; argsJson: string; code: string; details: unknown; plan: Plan; attempt: number }): Repair {
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(a.argsJson) as Record<string, unknown>;
  } catch {
    return { action: "abort", stepId: a.failed.id, argsJson: a.argsJson, reason: "the step arguments were unreadable" };
  }
  if (a.code === "gapViolation" && Array.isArray(args.parts)) {
    const gaps = (args.gaps as Array<{ minGap: number }> | undefined) ?? [];
    const minGap = Math.max(1, ...gaps.map((g) => g.minGap));
    const parts = (args.parts as Array<{ offset?: { x: number; y?: number; z: number } }>).map((p) => {
      const o = p.offset ?? { x: 0, y: 0, z: 0 };
      const sx = Math.sign(o.x) || 0;
      return { ...p, offset: { ...o, x: o.x + sx * (minGap / 2 + 1.5) } };
    });
    return { action: "retry", stepId: a.failed.id, argsJson: JSON.stringify({ ...args, parts }), reason: `moved the parts apart to keep at least ${minGap} m between them` };
  }
  if (a.code === "check_reachability" || a.code === "check_trackDriveable") {
    // Move the unreachable targets of the included placement step to walkable ground near the spawn.
    // reachability reports one row per target; trackDriveable reports an object (no rows).
    const raw = (a.details as { details?: unknown } | undefined)?.details;
    const rows = (Array.isArray(raw) ? raw : []) as Array<{ id?: string; reachable?: boolean }>;
    const bad = rows.filter((r) => r.reachable === false).map((r) => r.id ?? "");
    const placer = a.plan.steps.find((s) => a.failed.dependsOn.includes(s.id) && s.tool === "placePrefab");
    if (placer && bad.length) {
      const t = JSON.parse(placer.argsJson) as { places?: Array<Record<string, unknown>> };
      if (Array.isArray(t.places)) {
        const places = t.places.map((p, i) => (bad.some((id) => new RegExp(`-${i + 1}$`).test(id)) ? { at: "landmark:spawn", relation: "near", distance: 8 + 4 * i } : p));
        return { action: "retry", stepId: placer.id, argsJson: JSON.stringify({ ...t, places }), reason: `moved ${bad.length} chest${bad.length > 1 ? "s" : ""} somewhere players can walk to` };
      }
    }
    // A generated structure (race track) with unreachable checkpoints: pull its loop in (smaller size).
    const structure = a.plan.steps.find((s) => a.failed.dependsOn.includes(s.id) && s.tool === "generateStructure");
    if (structure && (bad.length || a.code === "check_trackDriveable") && a.attempt <= 2) {
      const t = JSON.parse(structure.argsJson) as { params?: Record<string, unknown> };
      const size = Number(t.params?.size ?? 0);
      if (size > 20) {
        const next = Math.max(20, Math.round(size * Math.pow(0.75, a.attempt)));
        return { action: "retry", stepId: structure.id, argsJson: JSON.stringify({ ...t, params: { ...t.params, size: next } }), reason: `made the track smaller (${next} m) so every checkpoint can be reached on foot` };
      }
    }
    return { action: "skip", stepId: a.failed.id, argsJson: a.argsJson, reason: "some targets could not be confirmed reachable" };
  }
  if (a.code.startsWith("check_entranceUsable")) {
    // The check failed because of what an included step placed: widen its clearance.
    const target = a.plan.steps.find((s) => a.failed.dependsOn.includes(s.id) && (s.tool === "scatterInstances" || s.tool === "composePrefab"));
    const blockers = ((a.details as { details?: { blockers?: unknown[] } } | undefined)?.details?.blockers ?? []).length;
    const structure = a.plan.steps.find((s) => a.failed.dependsOn.includes(s.id) && s.tool === "generateStructure");
    if (!target && structure && blockers === 0) {
      // Nothing blocks the corridor but it cannot be walked (steep approach): turn the structure.
      const t = JSON.parse(structure.argsJson) as { place?: Record<string, unknown> };
      const { faceToward: _f, ...place } = t.place ?? { at: "hit" };
      return { action: "retry", stepId: structure.id, argsJson: JSON.stringify({ ...t, place: { ...place, yawDeg: (Number(place.yawDeg ?? 0) + 90) % 360 } }), reason: "turned it so the entrance faces gentler ground" };
    }
    if (target) {
      const t = JSON.parse(target.argsJson) as Record<string, unknown>;
      if (target.tool === "scatterInstances") {
        const next = { ...t, corridorWidth: Math.min(30, Number(t.corridorWidth ?? 3) * 2 + 1), innerRadius: Math.min(399, Number(t.innerRadius ?? 0) + 6) };
        return { action: "retry", stepId: target.id, argsJson: JSON.stringify(next), reason: "cleared a wider path in front of the entrance" };
      }
      const parts = (t.parts as Array<{ offset?: { x: number; y?: number; z: number } }>).map((p) => ({ ...p, offset: { ...(p.offset ?? { x: 0, z: 0 }), x: (p.offset?.x ?? 0) * 1.5 } }));
      return { action: "retry", stepId: target.id, argsJson: JSON.stringify({ ...t, parts }), reason: "moved the towers further apart to keep the gate usable" };
    }
    return { action: "skip", stepId: a.failed.id, argsJson: a.argsJson, reason: "the entrance check could not be satisfied automatically" };
  }
  if (a.code === "placementOverlap" || a.code === "outsideTerrain" || a.code === "noClearSpot") {
    const place = (args.place as Record<string, unknown> | undefined) ?? { at: "hit" };
    return { action: "retry", stepId: a.failed.id, argsJson: JSON.stringify({ ...args, place: { ...place, relation: "near", distance: Number(place.distance ?? 0) + 15 } }), reason: "moved it a little to find a clear spot" };
  }
  if ((a.code === "placementFailed" || a.code === "budgetExceeded" || a.code === "triangleBudget") && typeof args.count === "number") {
    return { action: "retry", stepId: a.failed.id, argsJson: JSON.stringify({ ...args, count: Math.max(1, Math.floor((args.count as number) / 2)), minSpacing: Math.max(0.5, Number(args.minSpacing ?? 3) * 0.75) }), reason: "placed fewer items so they fit" };
  }
  return { action: "abort", stepId: a.failed.id, argsJson: a.argsJson, reason: `could not fix ${a.code} automatically` };
}
