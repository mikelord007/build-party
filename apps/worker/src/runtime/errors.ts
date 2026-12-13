/**
 * Typed worker errors. Every failure the runner reports carries a machine-readable `code` the
 * agent's repair loop can switch on, an exit code class, optional structured `details` and a short
 * `hint` saying what to change. Messages never include file contents or asset metadata verbatim
 * beyond short, sanitised excerpts.
 */

export const EXIT = {
  ok: 0,
  /** Unhandled crash (should not happen; reported by Node itself). */
  crash: 1,
  invalidInput: 2,
  budgetExceeded: 3,
  toolFailure: 4,
  cancelled: 5,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export type ErrorClass = "invalidInput" | "budgetExceeded" | "toolFailure" | "cancelled";

/** Stable error codes (camelCase, <= 60 chars to fit protocol `JobError.code`). */
export const WORKER_ERROR_CODES = [
  // invalid input (exit 2)
  "invalidInput",
  "unknownTool",
  "toolVersionMismatch",
  "schemaVersionMismatch",
  "pathForbidden",
  "inputMissing",
  "worldUnavailable",
  "worldIntegrity",
  // budget (exit 3)
  "budgetExceeded",
  "budgetTriangles",
  "budgetInstances",
  "budgetOutputBytes",
  "budgetFiles",
  "budgetTime",
  "budgetInputBytes",
  "budgetEntities",
  "budgetHierarchy",
  "glbTooLarge",
  // tool failure (exit 4)
  "recipeInvalid",
  "recipeUnknown",
  "prefabUnknown",
  "placementFailed",
  "gapViolation",
  "glbInvalid",
  "glbExternalUri",
  "glbTruncated",
  "glbAccessorOutOfBounds",
  "glbUnsupported",
  "glbEmpty",
  "textureTooLarge",
  "decimationFailed",
  "blenderFailed",
  "entityTreeInvalid",
  "simulationSetupFailed",
  "toolFailed",
  "internal",
  // cancelled (exit 5)
  "cancelled",
] as const;
export type WorkerErrorCode = (typeof WORKER_ERROR_CODES)[number];

const CLASS_OF: Record<WorkerErrorCode, ErrorClass> = {
  invalidInput: "invalidInput",
  unknownTool: "invalidInput",
  toolVersionMismatch: "invalidInput",
  schemaVersionMismatch: "invalidInput",
  pathForbidden: "invalidInput",
  inputMissing: "invalidInput",
  worldUnavailable: "invalidInput",
  worldIntegrity: "invalidInput",
  budgetExceeded: "budgetExceeded",
  budgetTriangles: "budgetExceeded",
  budgetInstances: "budgetExceeded",
  budgetOutputBytes: "budgetExceeded",
  budgetFiles: "budgetExceeded",
  budgetTime: "budgetExceeded",
  budgetInputBytes: "budgetExceeded",
  budgetEntities: "budgetExceeded",
  budgetHierarchy: "budgetExceeded",
  glbTooLarge: "budgetExceeded",
  recipeInvalid: "toolFailure",
  recipeUnknown: "toolFailure",
  prefabUnknown: "toolFailure",
  placementFailed: "toolFailure",
  gapViolation: "toolFailure",
  glbInvalid: "toolFailure",
  glbExternalUri: "toolFailure",
  glbTruncated: "toolFailure",
  glbAccessorOutOfBounds: "toolFailure",
  glbUnsupported: "toolFailure",
  glbEmpty: "toolFailure",
  textureTooLarge: "toolFailure",
  decimationFailed: "toolFailure",
  blenderFailed: "toolFailure",
  entityTreeInvalid: "toolFailure",
  simulationSetupFailed: "toolFailure",
  toolFailed: "toolFailure",
  internal: "toolFailure",
  cancelled: "cancelled",
};

export function exitCodeFor(code: WorkerErrorCode): ExitCode {
  return EXIT[CLASS_OF[code]];
}

export function errorClassOf(code: WorkerErrorCode): ErrorClass {
  return CLASS_OF[code];
}

export interface WorkerErrorInit {
  details?: Record<string, unknown>;
  hint?: string;
  retryable?: boolean;
}

export class WorkerError extends Error {
  readonly code: WorkerErrorCode;
  readonly details: Record<string, unknown> | undefined;
  readonly hint: string | undefined;
  readonly retryable: boolean;
  constructor(code: WorkerErrorCode, message: string, init: WorkerErrorInit = {}) {
    super(message.length > 500 ? `${message.slice(0, 497)}...` : message);
    this.name = "WorkerError";
    this.code = code;
    this.details = init.details;
    this.hint = init.hint;
    this.retryable = init.retryable ?? false;
  }
  get exitCode(): ExitCode {
    return exitCodeFor(this.code);
  }
}

/** Thrown at a cancellation checkpoint (SIGTERM / SIGINT / `<jobDir>/cancel`). */
export class CancelledError extends WorkerError {
  constructor(reason: string) {
    super("cancelled", `job cancelled (${reason})`, { retryable: true });
    this.name = "CancelledError";
  }
}

/** Test-only fault injection: simulates a worker crash right after a step was committed. */
export class SimulatedCrash extends Error {
  constructor(readonly afterStep: string) {
    super(`simulated crash after step ${afterStep}`);
    this.name = "SimulatedCrash";
  }
}

/** Short, single-line, printable excerpt of untrusted text (asset names, extension ids, ...). */
export function excerpt(value: unknown, max = 60): string {
  const s = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  // eslint-disable-next-line no-control-regex
  const clean = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}
