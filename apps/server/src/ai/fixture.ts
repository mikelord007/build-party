/**
 * FIXTURE provider — deterministic, rule-based, NOT a language model.
 *
 * Each request carries its own deterministic handler (`req.fixture`, written by the orchestrator
 * for plans, repairs and replies). The handler calls tools through the SAME executor path as the
 * model adapters (validation, permission tags, tool budget). Results are labelled
 * `provider: "fixture"`, `model: null`, usage is zero. Never surface its output as "AI".
 */
import {
  AgentError,
  type AgentProvider,
  type AgentTurnRequest,
  type AgentTurnResult,
  type ToolCallRecord,
  emptyUsage,
  executeToolCalls,
  turnSignal,
} from "./provider.js";

export const FIXTURE_LABEL = "fixture (deterministic rules, not a model)";

export class FixtureProvider implements AgentProvider {
  readonly id = "fixture" as const;
  readonly model = null;

  async run<P>(req: AgentTurnRequest<P>): Promise<AgentTurnResult<P>> {
    const started = Date.now();
    if (!req.fixture) throw new AgentError("invalid_request", "fixture", "fixture provider needs a deterministic handler for this turn");
    const toolCalls: ToolCallRecord[] = [];
    const turn = turnSignal(req.limits);
    let used = 0;
    try {
      const raw = await req.fixture({
        context: req.context,
        messages: req.messages,
        callTools: async (calls) => {
          const executed = await executeToolCalls(
            calls.map((c, i) => ({ id: `fx_${toolCalls.length + i}`, name: c.name, input: c.input })),
            req.tools,
            { allowed: req.allowedPermissions, budgetRemaining: req.limits.maxToolCalls - used, signal: turn.signal, startIndex: toolCalls.length, ...(req.onEvent ? { onEvent: req.onEvent } : {}) },
          );
          used += calls.length;
          for (const e of executed) toolCalls.push(e.record);
          return executed.map((e) => ({
            ok: e.ok,
            ...(e.ok ? { output: e.record.output } : { error: e.record.error ?? "error", ...(e.record.code ? { code: e.record.code } : {}) }),
          }));
        },
      });
      if (turn.signal.aborted) throw new AgentError(turn.deadlineHit() ? "timeout" : "aborted", "fixture", "fixture turn aborted");
      const parsed = req.output.schema.safeParse(raw);
      if (!parsed.success) {
        throw new AgentError("output_invalid", "fixture", `fixture output failed validation: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
      }
      return {
        provider: "fixture",
        model: null,
        output: parsed.data,
        toolCalls,
        usage: emptyUsage(),
        requestIds: [],
        stopReason: "fixture",
        iterations: 1,
        latencyMs: Date.now() - started,
        firstTokenMs: null,
        transcript: [],
      };
    } finally {
      turn.dispose();
    }
  }
}
