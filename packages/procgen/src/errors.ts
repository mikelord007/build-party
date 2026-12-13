/** Typed errors thrown by recipe builds. */

export class ProcgenError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ProcgenError";
    this.code = code;
  }
}

export class RecipeValidationError extends ProcgenError {
  readonly issues: { path: string; message: string }[];
  constructor(kind: string, issues: { path: string; message: string }[]) {
    super("invalidRecipe", `invalid '${kind}' recipe: ${issues.map((i) => `${i.path || "(root)"}: ${i.message}`).join("; ")}`);
    this.name = "RecipeValidationError";
    this.issues = issues;
  }
}

export class UnknownRecipeError extends ProcgenError {
  constructor(kind: string) {
    super("unknownRecipe", `unknown recipe kind '${kind}'`);
    this.name = "UnknownRecipeError";
  }
}

export type BudgetKind = "trianglesPerAsset" | "instancesPerBatch" | "entities" | "hierarchyDepth" | "worldExtent" | "glbBytes";

export class BudgetExceededError extends ProcgenError {
  readonly budget: BudgetKind;
  readonly actual: number;
  readonly limit: number;
  constructor(budget: BudgetKind, actual: number, limit: number, detail = "") {
    super("budgetExceeded", `${budget} budget exceeded: ${actual} > ${limit}${detail ? ` (${detail})` : ""}`);
    this.name = "BudgetExceededError";
    this.budget = budget;
    this.actual = actual;
    this.limit = limit;
  }
}

export class InvalidMeshError extends ProcgenError {
  constructor(part: string, message: string) {
    super("invalidMesh", `part '${part}': ${message}`);
    this.name = "InvalidMeshError";
  }
}
