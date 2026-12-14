/**
 * Player-facing failure copy (design review P0-01). Tool and server messages are technical: they
 * carry coordinates ("position (36.0, 609.1)") and entity ids ("Castle (castle-43138f8ff9)"). A
 * failed job's `error.message` is one short sentence chosen from the machine code; the raw text
 * moves to `error.details.technical`, and `error.category` names a stable, closed group.
 */
import { type JobError, JobErrorDetails, type JobFailureCategory } from "@buildparty/protocol";

export const GENERIC_FAILURE = "That didn't work this time. Nothing in your world changed.";

/** Coordinate tuples like "(36.0, 609.1)" / "(1, 2, 3)" and bare "x=1.5" style numbers in parentheses. */
const COORDS = /\s*\(\s*-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?){1,3}\s*\)/g;
/** "(castle-43138f8ff9)" / "(op_abc12345)" id suffixes. */
const PAREN_ID = /\s*\((?:[a-z0-9]+[-_])+[0-9a-z]{4,}\)/gi;
/** Bare ids: words with a separator followed by a long hex / base36 tail ("castle-43138f8ff9", "job_k2j3h4g5"). */
const BARE_ID = /\b[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*[-_](?=[0-9a-z]*\d)[0-9a-z]{6,}\b/gi;

/** Remove coordinate tuples and entity / job ids from a string. */
export function stripIdsAndCoords(s: string): string {
  return s
    .replace(COORDS, "")
    .replace(PAREN_ID, "")
    .replace(BARE_ID, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,:;!?])/g, "$1")
    .replace(/,\s*([.!?])/g, "$1")
    .trim();
}

/** True when a string still carries a coordinate tuple or an id-looking token. */
export function hasIdsOrCoords(s: string): boolean {
  return new RegExp(COORDS.source).test(s) || new RegExp(PAREN_ID.source, "i").test(s) || new RegExp(BARE_ID.source, "i").test(s);
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "something";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Display names of what a placement would overlap: from tool details, else parsed from the message. */
export function overlapNames(message: string, details?: unknown): string[] {
  const fromDetails = (details as { overlaps?: Array<{ name?: unknown }> } | undefined)?.overlaps;
  const raw: string[] = Array.isArray(fromDetails)
    ? fromDetails.map((o) => (typeof o?.name === "string" ? o.name : "")).filter(Boolean)
    : (/would overlap (.+?)\.?$/i.exec(message)?.[1] ?? "").split(/,\s*(?![^()]*\))/);
  const out: string[] = [];
  for (const n of raw) {
    const clean = stripIdsAndCoords(n).replace(/^(?:and|the)\s+/i, "").trim();
    if (clean && clean.length <= 60 && !out.includes(clean)) out.push(clean);
  }
  return out.slice(0, 3);
}

const CATEGORY: Record<string, JobFailureCategory> = {
  outsideTerrain: "offIsland",
  placementOverlap: "noRoom",
  placementFailed: "noRoom",
  noClearSpot: "noRoom",
  gapViolation: "noRoom",
  budgetExceeded: "noRoom",
  triangleBudget: "noRoom",
  noSelection: "needsInput",
  noHitPoint: "needsInput",
  needsClarification: "needsInput",
  noPlayer: "needsInput",
  selectionIndex: "needsInput",
  entityNotFound: "notFound",
  tagNotFound: "notFound",
  anchorNotFound: "notFound",
  landmarkNotFound: "notFound",
  prefabNotFound: "notFound",
  noRideablePrefab: "notFound",
  nothingToTarget: "notFound",
  dependencyMissing: "missingDependency",
  missingDependency: "missingDependency",
  highCostConfirmationRequired: "needsConfirmation",
  dailySpendUser: "budget",
  dailySpendGlobal: "budget",
  rateLimited: "budget",
  agentUnavailable: "aiUnavailable",
  providerNotConfigured: "aiUnavailable",
  // Detailed 3D models (generateModel without a fallback); copy never names the gateway.
  providerNotSignedIn: "aiUnavailable",
  providerUnavailable: "aiUnavailable",
  providerBudget: "budget",
  providerPriceTooHigh: "budget",
  providerTimeout: "timeout",
  deadlineExceeded: "timeout",
  workerTimeout: "timeout",
  permissionDenied: "permission",
  workerLost: "serverBusy",
  worldBusy: "serverBusy",
  worldUnavailable: "serverBusy",
  workerUnavailable: "serverBusy",
  nothingToUndo: "nothingToUndo",
  cancelled: "cancelled",
  planInvalid: "invalidRequest",
  planDeadlock: "invalidRequest",
  repairInvalid: "invalidRequest",
  invalidInput: "invalidRequest",
  badPlaceRef: "invalidRequest",
  badTargetRef: "invalidRequest",
  prefabInvalid: "invalidRequest",
  behaviourInvalid: "invalidRequest",
  templateInvalid: "invalidRequest",
  rulesInvalid: "invalidRequest",
  noEdit: "invalidRequest",
  cannotMoveChild: "invalidRequest",
  nothingToDo: "invalidRequest",
};

/** Stable category of a machine failure code. */
export function failureCategory(code: string): JobFailureCategory {
  if (CATEGORY[code]) return CATEGORY[code]!;
  if (code.startsWith("check_")) return "checkFailed";
  // Provider outages are `agentUnavailable`; other `ai_<kind>` codes mean the planner itself failed.
  if (code === "ai_not_configured") return "aiUnavailable";
  if (code === "ai_timeout" || code === "ai_deadline") return "timeout";
  return "internal";
}

/**
 * One short player-facing sentence for a failure (what happened, then what to do). Never contains
 * coordinates or ids. `message` is the raw text, used only to pick names / numbers out of it.
 */
export function humanFailureMessage(code: string, message: string, details?: unknown): string {
  const cat = failureCategory(code);
  switch (cat) {
    case "offIsland":
      return "That spot is off the edge of the island. Mark a spot on the ground and try again.";
    case "noRoom": {
      if (code === "placementOverlap") {
        const names = overlapNames(message, details);
        if (!names.length) return "There isn't room there. Pick another spot and try again.";
        const who = joinNames(names);
        return `There isn't room there: it would overlap ${who}. Pick another spot or move ${names.length > 1 ? "them" : who}.`;
      }
      if (code === "noClearSpot") return "There's no clear spot there that keeps everyone out of the way. Pick a more open spot and try again.";
      return "There isn't enough room there. Pick a more open spot and try again.";
    }
    case "checkFailed":
      return "I built it, but it didn't pass its check, so I didn't add it. Nothing in your world changed.";
    case "needsInput":
      if (code === "noSelection") return "Select something first, then ask again.";
      if (code === "noHitPoint") return "Mark a spot on the ground first, then ask again.";
      if (code === "needsClarification") return "I still couldn't tell what to build. Try describing it differently.";
      return "I need a bit more to go on. Point at a spot or select something, then ask again.";
    case "notFound":
      return "I couldn't find what that refers to. Point at it or select it, then ask again.";
    case "missingDependency": {
      if (/image-to-3d/i.test(message)) return "Turning a picture into 3D needs the Meshy asset provider (ASSET_PROVIDER=meshy), which this server doesn't have. Nothing in your world changed.";
      if (/reference image is no longer stored/i.test(message)) return "Your picture is no longer stored. Attach it again and retry. Nothing in your world changed.";
      const tag = /nothing tagged '([a-z0-9 -]{1,32})' exists/i.exec(message)?.[1];
      return tag ? `There's no ${tag} here yet and nobody is building one. Nothing in your world changed.` : GENERIC_FAILURE;
    }
    case "needsConfirmation": {
      const est = (details as { estimate?: { generations?: unknown; estimatedUsd?: unknown } } | undefined)?.estimate;
      const m = /start (\d+) expensive generations?(?: \(about \$(\d+(?:\.\d+)?)\))?/i.exec(message);
      const n = typeof est?.generations === "number" ? est.generations : m ? Number(m[1]) : 0;
      const usd = typeof est?.estimatedUsd === "number" ? est.estimatedUsd : m?.[2] ? Number(m[2]) : 0;
      const what = n === 1 ? "a costly generation" : "several costly generations";
      const cost = usd > 0 ? ` (about $${usd.toFixed(2)})` : "";
      return `This needs ${what}${cost}, so I stopped to ask first. Choose Retry to confirm. Nothing was spent.`;
    }
    case "budget":
      return code === "rateLimited" ? "Too many requests right now. Try again in a minute. Nothing in your world changed." : "Today's building budget is used up. Try again tomorrow. Nothing in your world changed.";
    case "aiUnavailable":
      return "No AI provider is available on this server right now. Nothing in your world changed.";
    case "timeout":
      return "That took too long, so I stopped. Nothing in your world changed.";
    case "permission":
      return "Your role can't ask the agent to change this world any more.";
    case "serverBusy":
      return "The server was busy, so I stopped. Try again in a moment. Nothing in your world changed.";
    case "nothingToUndo":
      return "There's nothing of yours to undo here.";
    case "cancelled":
      return "Stopped. Nothing in your world changed.";
    case "invalidRequest":
      return "I couldn't work out how to do that. Try describing it differently. Nothing in your world changed.";
    default:
      // Commit-time failures may come after part of the job was saved: do not claim nothing changed.
      if (code === "commitFailed" || code === "proposalInvalid") return "That didn't work this time. Try again.";
      return GENERIC_FAILURE;
  }
}

/**
 * The protocol `JobError` for a failure: stable `code` and `category`, a short human `message`
 * without coordinates or ids, and the raw text in `details.technical`.
 */
export function jobErrorFor(f: { code: string; message: string; retryable: boolean; details?: unknown; stepId?: string }): JobError {
  const code = (f.code || "internal").slice(0, 60);
  const human = stripIdsAndCoords(humanFailureMessage(code, f.message, f.details)).slice(0, 500);
  const names = code === "placementOverlap" ? overlapNames(f.message, f.details) : [];
  const est = JobErrorDetails.shape.estimate.safeParse((f.details as { estimate?: unknown } | undefined)?.estimate);
  const details: JobErrorDetails = {
    technical: f.message.slice(0, 1000),
    ...(f.stepId ? { stepId: f.stepId.slice(0, 40) } : {}),
    ...(names.length ? { names: names.map((n) => n.slice(0, 80)) } : {}),
    ...(est.success && est.data ? { estimate: est.data } : {}),
  };
  return { code, message: human || GENERIC_FAILURE, retryable: f.retryable, category: failureCategory(code), details };
}

// ---------------------------------------------------------------------------------------------
// Agent transcript lines (short, about what was built; never ids or coordinates)
// ---------------------------------------------------------------------------------------------

const IRREGULAR: Record<string, string> = { building: "built", making: "made", putting: "put", setting: "set", digging: "dug", growing: "grew", hiding: "hid", laying: "laid", undoing: "undid", sending: "sent", turning: "turned" };

/** "Placing a dragon" -> "placed a dragon" (lower case first word; unknown shapes come back as is). */
export function pastTense(label: string): string {
  const m = /^(\w+)ing\b(.*)$/i.exec(label.trim());
  if (!m) return label.trim();
  const word = `${m[1]}ing`.toLowerCase();
  if (IRREGULAR[word]) return `${IRREGULAR[word]}${m[2]}`;
  const stem = m[1]!.toLowerCase();
  // plac-ing -> plac-ed, stopp-ing -> stopp-ed, paint-ing -> paint-ed; consonant + y -> -ied.
  const past = /[^aeiou]y$/.test(stem) ? `${stem.slice(0, -1)}ied` : `${stem}ed`;
  return `${past}${m[2]}`;
}

function joinList(xs: string[]): string {
  if (xs.length <= 1) return xs[0] ?? "";
  return `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

/** Unique, sanitised sentences (a repeated repair reason is said once). */
export function uniqueLines(lines: readonly string[], max = 4): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const l of lines) {
    const t = stripIdsAndCoords(l).trim();
    const key = t.toLowerCase();
    if (!t || seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

/** "Done: built a castle and planted 48 pine trees." plus unique notes. */
export function doneLine(labels: readonly string[], notes: readonly string[] = []): string {
  const what = uniqueLines(labels.map(pastTense), 3);
  const head = what.length ? `Done: ${joinList(what)}.` : "Done.";
  return [head, ...uniqueLines(notes)].join(" ").slice(0, 600);
}

/** "Here's a preview: building a castle. Apply, adjust or cancel?" */
export function previewLine(labels: readonly string[]): string {
  const what = uniqueLines(labels.map((l) => l.charAt(0).toLowerCase() + l.slice(1)), 3);
  return `Here's a preview${what.length ? `: ${joinList(what)}` : ""}. Apply, adjust or cancel?`;
}
