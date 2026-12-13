/**
 * Typed diagnostics. Codes are stable strings so an AI repair loop can branch on them; `path` is a
 * JSON-pointer-like dotted path into the document (`rules[2].do[0].target`).
 */
export const DIAGNOSTIC_CODES = [
  "schema",
  "unsupportedSchemaVersion",
  "unsupportedSdkVersion",
  "duplicateName",
  "unknownParam",
  "paramType",
  "paramRange",
  "unknownVar",
  "varType",
  "unknownTimer",
  "typeMismatch",
  "unknownEntity",
  "unknownTag",
  "unknownChild",
  "unknownAnchor",
  "unknownPrefab",
  "budgetNodes",
  "budgetRules",
  "budgetTimers",
  "budgetSpawns",
  "budgetRepeat",
  "budgetDepth",
  "unboundedLoop",
  "invalidValue",
  "runtimeBudget",
  "runtimeThreads",
  "runtimeSpawns",
  "runtimeError",
  "unknownBehaviour",
  "disabled",
] as const;
export type DiagnosticCode = (typeof DIAGNOSTIC_CODES)[number];

export interface Diagnostic {
  code: DiagnosticCode;
  severity: "error" | "warning";
  message: string;
  /** Dotted path into the behaviour document ("" = whole document). */
  path: string;
  /** Short fix suggestion for authors / the AI repair loop. */
  hint?: string;
}

export function diag(code: DiagnosticCode, path: string, message: string, hint?: string, severity: "error" | "warning" = "error"): Diagnostic {
  return hint === undefined ? { code, severity, message, path } : { code, severity, message, path, hint };
}

export function pathOf(parts: readonly (string | number)[]): string {
  let s = "";
  for (const p of parts) s += typeof p === "number" ? `[${p}]` : s === "" ? p : `.${p}`;
  return s;
}

export function hasErrors(d: readonly Diagnostic[]): boolean {
  return d.some((x) => x.severity === "error");
}

/** Compact, model-friendly rendering ("code at path: message (hint)"). */
export function formatDiagnostics(d: readonly Diagnostic[]): string {
  return d.map((x) => `${x.severity} ${x.code} at ${x.path || "<root>"}: ${x.message}${x.hint ? ` (${x.hint})` : ""}`).join("\n");
}
