/**
 * Behaviour compilation seam. Behaviours are attached by content hash (`behaviour.attach` with
 * `ref = sha256:<hex>` of an immutable behaviour document stored as a `behaviour` blob).
 *
 * The implementation is `GameSdkBehaviourCompiler` (`src/gameplay/behaviour-compiler.ts`): built-in
 * hook kinds map to their descriptor ref; documents (nested SDK form or the strict flat tool form)
 * are validated and compiled by `@buildparty/game-sdk` and stored as canonical JSON. Invalid
 * documents throw `ToolError("behaviourInvalid")` carrying the SDK diagnostics for the repair loop.
 * The interface stays injectable for tests.
 */
export interface BehaviourSpec {
  kind: string;
  params: Record<string, string | number | boolean>;
  /** Behaviour document: nested game-sdk form or the strict flat tool form (`nodes`). */
  document?: unknown;
}

export interface CompiledBehaviour {
  ref: string;
  bytes: Uint8Array;
  builtin: boolean;
}

export interface BehaviourCompiler {
  readonly id: string;
  compile(spec: BehaviourSpec): Promise<CompiledBehaviour>;
}
