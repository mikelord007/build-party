/**
 * Player-facing failure copy (design review P0-01). Current servers send `error.category` with one
 * short player sentence in `error.message`, the objects involved in `details.names`, a high-cost
 * estimate in `details.estimate` and the raw tool text in `details.technical` (Behind the world
 * only). Older records carry only code / message: those map to fixed sentences by code and their
 * raw message (coordinates, entity ids) is never shown.
 */
import type { JobError, JobErrorDetails, JobFailureCategory } from "@buildparty/protocol";

export const GENERIC_FAILURE = "That didn't work this time. Nothing in your world changed.";
export const OFF_ISLAND = "That spot is off the edge of the island. Mark a spot on the ground and try again.";

/** Remove "(castle-43138f8ff9)" style id suffixes and coordinate tuples from a server string. */
export function stripIdsAndCoords(s: string): string {
  return s
    .replace(/\s*\(\s*-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?){1,3}\s*\)/g, "")
    .replace(/\s*\((?:[a-z]+[-_])+[0-9a-z]{4,}\)/gi, "")
    .replace(/\b(?:[a-z]+_)[0-9a-z]{8,}\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,:;])/g, "$1")
    .trim();
}

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "something";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Fixed copy for an OLD failure record (no `category`): mapped from the machine code only. The raw
 * message is never printed and no longer parsed for names or estimates (servers that send
 * `category` put one player sentence in `message` and the rest in `details`); only a couple of
 * keyword checks on the message pick the right fixed sentence for codes older servers did not set.
 */
export function humanFailure(code: string, message: string): string {
  const c = code || "";
  const msg = message || "";
  if (c === "outsideTerrain" || /outside the island|off the island|outside the terrain/i.test(msg)) return OFF_ISLAND;
  if (c === "placementOverlap" || /would overlap/i.test(msg)) return NO_ROOM;
  if (c === "providerNotConfigured" && /text-to-3D|ASSET_PROVIDER/i.test(msg)) return "This server can't make custom 3D models right now. Nothing in your world changed.";
  if (c === "providerNotConfigured" || c === "ai_not_configured" || c === "agentUnavailable") return CATEGORY_COPY.aiUnavailable;
  if (c === "dependencyMissing") return CATEGORY_COPY.missingDependency;
  if (c === "needsClarification") return "I still couldn't tell what to build. Try describing it differently.";
  if (c.startsWith("check_")) return CATEGORY_COPY.checkFailed;
  if (c === "workerLost") return "My workshop dropped out and couldn't pick the job up again. Nothing in your world changed.";
  if (c === "permissionDenied") return CATEGORY_COPY.permission;
  if (c === "highCostConfirmationRequired") return CATEGORY_COPY.needsConfirmation;
  if (c === "deadlineExceeded") return CATEGORY_COPY.timeout;
  if (c === "dailySpendUser" || c === "dailySpendGlobal") return CATEGORY_COPY.budget;
  if (c === "noSelection") return "Select something first, then ask again.";
  if (c === "noHitPoint") return "Mark a spot on the ground first, then ask again.";
  if (c === "nothingToUndo") return CATEGORY_COPY.nothingToUndo;
  return GENERIC_FAILURE;
}

export const NO_ROOM = "There isn't room there. Pick another spot and try again.";

/** Fallback sentence per category, for a categorised error whose message is empty. */
export const CATEGORY_COPY: Readonly<Record<JobFailureCategory, string>> = {
  offIsland: OFF_ISLAND,
  noRoom: NO_ROOM,
  checkFailed: "I built it, but it didn't pass its check, so I didn't add it. Nothing in your world changed.",
  needsInput: "I couldn't tell what you meant. Mark a spot or select something, then ask again.",
  notFound: "I couldn't find what you asked about. Nothing in your world changed.",
  missingDependency: "Something this needs isn't here yet and nobody is building it. Nothing in your world changed.",
  needsConfirmation: "This needs costly generations, so I stopped to ask first. Choose Review cost to go ahead. Nothing was spent.",
  budget: "Today's building budget is used up. Try again tomorrow. Nothing in your world changed.",
  aiUnavailable: "No AI provider is available on this server right now. Nothing in your world changed.",
  timeout: "That took too long, so I stopped. Nothing in your world changed.",
  permission: "Your role can't ask the agent to change this world any more.",
  serverBusy: "The server is busy right now. Try again in a moment. Nothing in your world changed.",
  nothingToUndo: "There's nothing of yours to undo here.",
  invalidRequest: "I couldn't do that as asked. Try describing it differently.",
  cancelled: "That was stopped before it finished. Nothing in your world changed.",
  internal: GENERIC_FAILURE,
};

/** Category of an older record (code only), so old failures still get an icon and an action. */
export function categoryFromCode(code: string): JobFailureCategory | null {
  const c = code || "";
  if (c === "outsideTerrain") return "offIsland";
  if (c === "placementOverlap") return "noRoom";
  if (c.startsWith("check_")) return "checkFailed";
  if (c === "needsClarification" || c === "noSelection" || c === "noHitPoint") return "needsInput";
  if (c === "dependencyMissing") return "missingDependency";
  if (c === "highCostConfirmationRequired") return "needsConfirmation";
  if (c === "dailySpendUser" || c === "dailySpendGlobal") return "budget";
  if (c === "providerNotConfigured" || c === "ai_not_configured" || c === "agentUnavailable") return "aiUnavailable";
  if (c === "deadlineExceeded") return "timeout";
  if (c === "permissionDenied") return "permission";
  if (c === "nothingToUndo") return "nothingToUndo";
  if (c === "cancelled") return "cancelled";
  return null;
}

/** What the failure card offers: confirm the cost and go on, try again, or nothing useful. */
export type FailureAction = "confirmCost" | "retry" | "none";

const NO_ACTION: ReadonlySet<JobFailureCategory> = new Set(["permission", "nothingToUndo", "budget", "invalidRequest"]);

export interface FailureView {
  /** The one player-facing sentence. */
  text: string;
  /** Server category (or inferred from an old record's code); null when unknown. */
  category: JobFailureCategory | null;
  /** Display names of the objects involved (`details.names`), never ids. */
  names: string[];
  action: FailureAction;
}

type ErrorLike = Pick<JobError, "code" | "message"> & { category?: JobFailureCategory | undefined; details?: Partial<JobErrorDetails> | undefined };

/**
 * Player view of a job error. Categorised errors show the server's message (the player copy) and
 * fall back to fixed per-category copy when it is empty; `details.technical` is never used here
 * (Behind the world only). Old records without a category get the fixed code mapping.
 */
export function describeFailure(e: ErrorLike): FailureView {
  const names = (e.details?.names ?? []).map((n) => stripIdsAndCoords(n)).filter((n) => n.length > 0 && n.length <= 80).slice(0, 8);
  if (e.category) {
    const text = stripIdsAndCoords(e.message ?? "") || CATEGORY_COPY[e.category] || GENERIC_FAILURE;
    return { text, category: e.category, names, action: NO_ACTION.has(e.category) ? "none" : e.category === "needsConfirmation" ? "confirmCost" : "retry" };
  }
  const category = categoryFromCode(e.code);
  const action: FailureAction = category === "needsConfirmation" ? "confirmCost" : category && NO_ACTION.has(category) ? "none" : "retry";
  return { text: humanFailure(e.code, e.message), category, names, action };
}

/** "Castle and Blue tower" for the objects a failure names (empty string for none). */
export function failureNames(v: Pick<FailureView, "names">): string {
  return v.names.length ? joinNames(v.names.slice(0, 3)) : "";
}

/** High-cost estimate of a stopped plan: the `highCost` event's, else the error's `details.estimate`. */
export function failureEstimate(e: { details?: Partial<JobErrorDetails> | undefined } | null | undefined, fromEvent?: { generations: number; estimatedUsd: number; [k: string]: unknown } | null): { generations: number; estimatedUsd: number; [k: string]: unknown } | null {
  if (fromEvent && (fromEvent.generations > 0 || fromEvent.estimatedUsd > 0)) return fromEvent;
  const est = e?.details?.estimate;
  return est ? { ...est } : (fromEvent ?? null);
}

/**
 * Lead-in of a repair line: what was tried (action) and, once the server settled it (`repairOutcome`),
 * whether it worked. An unsettled retry reads "Trying a fix", not "Fixed it".
 */
export function repairLine(r: { action: string; outcome?: string | null }): string {
  if (r.action === "abort" || r.outcome === "failed") return "Couldn't fix it";
  if (r.action === "skip" || r.outcome === "skipped") return "Skipped a check";
  if (r.outcome === "pending") return "Trying a fix";
  return "Fixed it";
}

/** Repair lines without duplicates (same action and reason), newest last, at most `max`. */
export function uniqueRepairs<T extends { action: string; reason: string }>(list: readonly T[], max = 2): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (let i = list.length - 1; i >= 0 && out.length < max; i--) {
    const r = list[i]!;
    const key = `${r.action}|${r.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.unshift(r);
  }
  return out;
}

const IRREGULAR: Record<string, string> = {
  building: "Built",
  making: "Made",
  putting: "Put",
  setting: "Set",
  digging: "Dug",
  growing: "Grew",
  hiding: "Hid",
  laying: "Laid",
  spinning: "Spun",
  undoing: "Undid",
  shrinking: "Shrank",
  drawing: "Drew",
  writing: "Wrote",
};

/** "Placing a dragon" → "Placed a dragon". Unknown shapes come back unchanged. */
export function pastTense(label: string): string {
  const m = /^(\w+)ing\b(.*)$/i.exec(label.trim());
  if (!m) return label;
  const word = `${m[1]}ing`.toLowerCase();
  const rest = m[2] ?? "";
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  if (IRREGULAR[word]) return `${IRREGULAR[word]}${rest}`;
  // "-ing" → "-ed" works for dropped-e verbs (plac-ing → plac-ed), doubled consonants
  // (stopp-ing → stopp-ed) and plain ones (paint-ing → paint-ed); consonant + y → -ied.
  const stem = m[1]!.toLowerCase();
  const past = /[^aeiou]y$/.test(stem) ? `${stem.slice(0, -1)}ied` : `${stem}ed`;
  return `${cap(past)}${rest}`;
}
