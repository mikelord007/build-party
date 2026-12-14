/**
 * Player-facing copy derived from the world's rules (spec 6.4 objectives, 6.6 results). Pure, so
 * the explicit rule line ("Open 5 chests. First to 5 wins.") is unit-tested and identical on every
 * client.
 */
import type { GameRules, WorldState } from "@buildparty/protocol";
import type { ScoreView } from "./roomView";

export interface Objective {
  /** Short goal ("Open 5 chests"). */
  goal: string;
  /** The explicit win rule ("First to 5 wins"). */
  rule: string;
  /** Who owns the things you chase: everyone their own copy, or first come first served. */
  sharing: "personal" | "contested" | null;
  /** Count to reach (chests, laps) when the mode has one. */
  target: number | null;
  /** Unit shown in progress ("chests", "laps"). */
  unit: string | null;
  /** Points one collectible is worth (treasure hunt), for converting score to a count. */
  per: number;
}

/** Whether the round has a winner (sandbox / rides modes show no places). */
export function isRanked(o: Objective): boolean {
  return !o.rule.startsWith("No winner");
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Default `coins` of the built-in chest behaviour (game-sdk builtins). */
export const BUILTIN_CHEST_COINS = 100;

/** Coins a chest in this world gives (behaviour param, else the built-in default), falling back to the scoring rule. */
export function chestValue(state: WorldState): number {
  let anyChest = false;
  for (const e of Object.values(state.entities)) {
    const b = e.behaviours.find((x) => x.key === "chest" && x.enabled !== false);
    if (!b) continue;
    anyChest = true;
    const c = (b.params as Record<string, unknown> | undefined)?.["coins"];
    if (typeof c === "number" && c > 0) return c;
  }
  return anyChest ? BUILTIN_CHEST_COINS : Math.max(1, state.rules.scoring.perCollectible);
}

export function countBehaviour(state: WorldState, key: string): number {
  let n = 0;
  for (const e of Object.values(state.entities)) if (e.behaviours.some((b) => b.key === key && b.enabled !== false)) n++;
  return n;
}

export function objectiveOf(state: WorldState, mode?: string): Objective {
  const rules: GameRules = state.rules;
  const m = mode || rules.mode;
  const wc = rules.winCondition;
  const sharing = rules.collectibles;
  switch (m) {
    case "treasureHunt": {
      const per = chestValue(state);
      const n = wc.kind === "firstToScore" ? Math.max(1, Math.ceil(wc.score / per)) : countBehaviour(state, "chest");
      const rule = wc.kind === "firstToScore" ? `First to ${n} wins` : wc.kind === "mostPointsAtTime" ? "Most chests when time's up wins" : "Find them all";
      return { goal: `Open ${plural(n, "chest")}`, rule, sharing, target: n, unit: "chests", per };
    }
    case "race": {
      const laps = rules.laps;
      return { goal: laps > 1 ? `Race ${plural(laps, "lap")}` : "Race to the finish", rule: "Gates in order. First across the line wins", sharing: null, target: laps, unit: "laps", per: 1 };
    }
    case "obstacleCourse":
      return { goal: "Reach the finish", rule: "Fastest wins. Falling sends you back to your last checkpoint", sharing: null, target: null, unit: null, per: 1 };
    case "farm":
      return { goal: "Plant and harvest", rule: "Most points when time's up wins", sharing: null, target: null, unit: null, per: 1 };
    case "quest":
      return { goal: "Help the villagers", rule: "Talk to them to find out what they need", sharing: null, target: null, unit: null, per: 1 };
    case "ride":
      return { goal: "Enjoy the rides", rule: "No winner. Just have fun", sharing: null, target: null, unit: null, per: 1 };
    default: {
      if (wc.kind === "firstToScore") return { goal: `Score ${wc.score} points`, rule: `First to ${wc.score} wins`, sharing: null, target: wc.score, unit: "points", per: 1 };
      if (wc.kind === "mostPointsAtTime") return { goal: "Score points", rule: "Most points when time's up wins", sharing: null, target: null, unit: null, per: 1 };
      if (wc.kind === "firstToFinish") return { goal: "Reach the finish", rule: "First across the line wins", sharing: null, target: null, unit: null, per: 1 };
      return { goal: "Play together", rule: "No winner this round", sharing: null, target: null, unit: null, per: 1 };
    }
  }
}

/** One line for the banner: goal, rule and (for collectibles) who owns them. */
export function objectiveLine(o: Objective): string {
  const share = o.sharing === "personal" ? `Everyone has their own ${o.unit ?? "things"}` : o.sharing === "contested" ? "First to grab one keeps it" : null;
  const line = [o.goal, o.rule, share].filter(Boolean).map((p) => p!.replace(/[.\s]+$/, "")).join(". ");
  return line ? `${line}.` : line;
}

/** Personal progress ("3 / 5", "Lap 2 of 3"), or null. */
export function progressOf(o: Objective, me: ScoreView | null, mode: string): string | null {
  if (!me) return o.target !== null && o.unit === "chests" ? `0 / ${o.target}` : null;
  if (mode === "race" || o.unit === "laps") {
    const laps = o.target ?? 1;
    if (me.finishedMs >= 0) return "Finished";
    return `Lap ${Math.min(me.lap + 1, laps)} of ${laps}`;
  }
  if (o.unit === "chests" && o.target !== null) return `${Math.min(o.target, Math.floor(me.score / Math.max(1, o.per)))} / ${o.target}`;
  if (o.unit === "points" && o.target !== null) return `${me.score} / ${o.target}`;
  return null;
}

export function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
  return `${n}${s}`;
}

/** Deterministic standing: server rank first (0 = unranked last), then score, finish time, id. */
export function sortScores<T extends Pick<ScoreView, "id" | "rank" | "score" | "finishedMs">>(rows: readonly T[]): T[] {
  const rk = (r: T) => (r.rank > 0 ? r.rank : Number.MAX_SAFE_INTEGER);
  const fin = (r: T) => (r.finishedMs >= 0 ? r.finishedMs : Number.MAX_SAFE_INTEGER);
  return [...rows].sort((a, b) => rk(a) - rk(b) || b.score - a.score || fin(a) - fin(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface ResultLine {
  id: string;
  name: string;
  score: number;
  rank: number;
}

/** Results headline (spec 6.6). */
export function headlineOf(rows: readonly ResultLine[], youId: string, reason: string | null): string {
  const sorted = sortScores(rows.map((r) => ({ ...r, finishedMs: -1 })));
  const top = sorted[0];
  if (!top || (top.score === 0 && reason === "timeUp" && sorted.every((r) => r.score === 0))) return "Time's up";
  const tied = sorted.filter((r) => r.rank === top.rank).length > 1 || (sorted[1] !== undefined && sorted[1].score === top.score && sorted[1].rank === 0 && top.rank === 0);
  if (tied) return "It's a tie";
  if (top.id === youId) return "You win";
  if (sorted.some((r) => r.id === youId)) return `So close. ${top.name} got there first.`;
  return `${top.name} wins`;
}

/** Race timing "1:23.4". */
export function formatRaceTime(ms: number): string {
  if (ms < 0) return "";
  const s = ms / 1000;
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
}

export function formatClock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Gentle copy for refused interactions (never blames, always says what to do). */
export function refusalCopy(reason: string, ctx: { riderName?: string | null; nextGate?: number | null } = {}): string {
  switch (reason) {
    case "occupied":
      return ctx.riderName ? `${ctx.riderName} is riding. Wait for a turn.` : "Someone is already using that.";
    case "cooldown":
      return "One moment.";
    case "outOfReach":
      return "Get a little closer.";
    case "notAllowed":
      return "You can't use that right now.";
    case "alreadyClaimed":
      return "You already opened this one.";
    case "wrongOrder":
      return ctx.nextGate ? `Wrong gate. Head for gate ${ctx.nextGate} first.` : "Wrong gate. Follow the gates in order.";
    case "noRound":
      return "That works during a round.";
    case "locked":
      return "The host locked this round.";
    case "tooFast":
      return "Slow down a little.";
    default:
      return "That didn't work. Try again.";
  }
}

/** Mode label for the round panel. */
export function modeLabel(mode: string): string {
  switch (mode) {
    case "treasureHunt":
      return "Treasure hunt";
    case "race":
      return "Race";
    case "obstacleCourse":
      return "Obstacle course";
    case "farm":
      return "Farm";
    case "quest":
      return "Quest";
    case "ride":
      return "Rides";
    case "custom":
      return "Custom game";
    default:
      return "Free play";
  }
}
