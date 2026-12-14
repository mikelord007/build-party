/**
 * Player-facing failure copy (design review P0-01). Server failure codes and messages are for
 * Behind the world: they can carry coordinates ("position (36.0, 609.1)") and entity ids
 * ("Castle (castle-43138f8ff9)"). Known causes map to fixed sentences; anything else gets the
 * generic line. Raw `error.message` is never shown as is.
 */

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

/** Names of the things a placement would overlap, from "… would overlap Castle (castle-1), Tower (tower-2)". */
export function overlapNames(message: string): string[] {
  const m = /would overlap (.+?)\.?$/i.exec(message);
  if (!m) return [];
  return m[1]!
    .split(/,\s*(?![^()]*\))/)
    .map((n) => stripIdsAndCoords(n).replace(/^(?:and|the)\s+/i, "").trim())
    .filter((n) => n.length > 0 && n.length <= 60)
    .slice(0, 3);
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "something";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * One plain sentence for a failure code + server message (what happened, then what to do).
 * Returns null only when there is nothing to say.
 */
export function humanFailure(code: string, message: string): string {
  const c = code || "";
  const msg = message || "";
  if (c === "outsideTerrain" || /outside the island|off the island|outside the terrain/i.test(msg)) return OFF_ISLAND;
  if (c === "placementOverlap" || /would overlap/i.test(msg)) {
    const names = overlapNames(msg);
    if (!names.length) return "There isn't room there. Pick another spot and try again.";
    const who = joinNames(names);
    return `There isn't room there: it would overlap ${who}. Pick another spot or move ${who}.`;
  }
  if (c === "providerNotConfigured" && /text-to-3D|ASSET_PROVIDER/i.test(msg)) return "This server can't make custom 3D models right now. Nothing in your world changed.";
  if (c === "providerNotConfigured" || c === "ai_not_configured" || c === "agentUnavailable") return "No AI provider is available on this server right now. Nothing in your world changed.";
  if (c === "dependencyMissing") {
    const m = /^nothing tagged '(\w+)' exists/.exec(msg);
    return m ? `There's no ${m[1]} here yet and nobody is building one. Nothing in your world changed.` : GENERIC_FAILURE;
  }
  if (c === "needsClarification") return "I still couldn't tell what to build. Try describing it differently.";
  if (c.startsWith("check_")) return "I built it, but it didn't pass its check, so I didn't add it. Nothing in your world changed.";
  if (c === "workerLost") return "My workshop dropped out and couldn't pick the job up again. Nothing in your world changed.";
  if (c === "permissionDenied") return "Your role can't ask the agent to change this world any more.";
  if (c === "highCostConfirmationRequired") {
    const est = estimateFromMessage(msg);
    const what = !est || est.generations > 1 ? "several costly generations" : "a costly generation";
    const cost = est && est.estimatedUsd > 0 ? ` (about $${est.estimatedUsd.toFixed(2)})` : "";
    return `This needs ${what}${cost}, so I stopped to ask first. Choose Retry to confirm. Nothing was spent.`;
  }
  if (c === "deadlineExceeded") return "That took too long, so I stopped. Nothing in your world changed.";
  if (c === "dailySpendUser" || c === "dailySpendGlobal") return "Today's building budget is used up. Try again tomorrow. Nothing in your world changed.";
  if (c === "noSelection") return "Select something first, then ask again.";
  if (c === "noHitPoint") return "Mark a spot on the ground first, then ask again.";
  if (c === "nothingToUndo") return "There's nothing of yours to undo here.";
  return GENERIC_FAILURE;
}

/** The parsed high-cost estimate from the gate's message, when no event carried it. */
export function estimateFromMessage(message: string): { generations: number; estimatedUsd: number } | null {
  const m = /start (\d+) expensive generations?(?: \(about \$(\d+(?:\.\d+)?)\))?/i.exec(message);
  return m ? { generations: Number(m[1]), estimatedUsd: m[2] ? Number(m[2]) : 0 } : null;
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
