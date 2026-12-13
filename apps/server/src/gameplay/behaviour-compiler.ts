/**
 * Real behaviour compiler for the orchestrator's `attachBehaviour` seam
 * (`src/orchestrator/behaviour.ts` `BehaviourCompiler`): built-in hook kinds map to the procgen
 * descriptor ref; behaviour documents (nested SDK form or the flat strict tool form) are validated
 * and compiled by `@buildparty/game-sdk`, and the canonical document bytes are returned for storage
 * as a `behaviour` blob. Invalid documents throw `ToolError("behaviourInvalid")` whose `details`
 * carry the typed diagnostics (code, path, message, hint) for the AI repair loop.
 */
import { BehaviourCompileError, createBehaviourCompiler, formatDiagnostics, fromToolForm } from "@buildparty/game-sdk";
import { ToolError } from "../ai/provider.js";
import type { BehaviourCompiler, BehaviourSpec, CompiledBehaviour } from "../orchestrator/behaviour.js";

export class GameSdkBehaviourCompiler implements BehaviourCompiler {
  readonly id = "game-sdk";
  private readonly inner = createBehaviourCompiler({ fromToolForm });

  async compile(spec: BehaviourSpec): Promise<CompiledBehaviour> {
    try {
      const r = await this.inner.compile(spec);
      return { ref: r.ref, bytes: r.bytes, builtin: r.builtin };
    } catch (err) {
      if (err instanceof BehaviourCompileError) {
        const unknown = err.diagnostics.some((d) => d.code === "unknownBehaviour");
        throw new ToolError(unknown ? "behaviourUnknown" : "behaviourInvalid", `${err.message}: ${formatDiagnostics(err.diagnostics).slice(0, 1500)}`, {
          ...(err.hint ? { hint: err.hint } : {}),
          details: { diagnostics: err.diagnostics.slice(0, 50) },
        });
      }
      throw err;
    }
  }
}
