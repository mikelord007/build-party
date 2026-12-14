/**
 * Anthropic adapter (@anthropic-ai/sdk 1.20.0, Messages API via client.beta.messages).
 *
 * Why the beta namespace: server-side refusal fallback (`fallbacks: "default"` +
 * `server-side-fallback-2026-07-01`) only exists on the beta params. Everything else used here
 * (output_config.format, strict tools, cache_control, effort, adaptive thinking) is GA and is
 * sent identically on both namespaces. Set `refusalFallback: "off"` to send no beta header.
 *
 * Why a manual loop instead of the SDK tool runner: we need per-call permission gating, a hard
 * tool-call budget, a wall-clock deadline across tools + requests, transcript capture and a
 * custom transport for doc-derived replay tests.
 */
import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaContentBlock,
  BetaMessage,
  BetaMessageParam,
  BetaTool,
  BetaToolResultBlockParam,
  BetaToolUseBlock,
  MessageCreateParamsStreaming,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import {
  AgentError,
  type AgentProvider,
  type AgentTurnRequest,
  type AgentTurnResult,
  type Effort,
  type ToolCallRecord,
  type TokenUsage,
  type TranscriptEntry,
  addUsage,
  assertToolSet,
  emptyUsage,
  executeToolCalls,
  imagePlaceholder,
  parseFinalOutput,
  renderUserTurn,
  turnImage,
  turnSignal,
} from "./provider.js";
import { supportsRefusalFallback } from "./models.js";
import { checkAnthropicRequestBudget, toAnthropicSchema } from "./schema.js";

/** Current default: Claude Opus 5.5 (see docs/probes/ai.md#model-ids). Server config: AI_MODEL / AI_FAST_MODEL. */
export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
export const REFUSAL_FALLBACK_BETA = "server-side-fallback-2026-07-01";
const MAX_PAUSE_RESUMES = 5;

export type { Effort };

export interface AnthropicProviderOptions {
  apiKey?: string;
  model?: string;
  /** Opus 5.5 defaults to `medium` when omitted; we always send it explicitly. */
  effort?: Effort;
  /** Per-HTTP-request timeout (ms). The turn deadline still applies on top. SDK default: 10 min. */
  timeoutMs?: number;
  /** SDK-level retries for 408/409/429/5xx/connection errors. SDK default: 2. */
  maxRetries?: number;
  /** Server-side refusal fallback. Default "default" (server picks the fallback model by refusal category). */
  refusalFallback?: "default" | "off";
  /** Prompt-cache TTL for the stable tools+system prefix. */
  cacheTtl?: "5m" | "1h";
  baseURL?: string;
  fetch?: typeof fetch;
}

export class AnthropicProvider implements AgentProvider {
  readonly id = "anthropic" as const;
  readonly model: string;
  private readonly client: Anthropic;
  private readonly opts: Required<Pick<AnthropicProviderOptions, "effort" | "timeoutMs" | "refusalFallback" | "cacheTtl">>;

  constructor(options: AnthropicProviderOptions = {}) {
    this.model = options.model ?? DEFAULT_ANTHROPIC_MODEL;
    this.opts = {
      effort: options.effort ?? "high",
      timeoutMs: options.timeoutMs ?? 120_000,
      refusalFallback: options.refusalFallback ?? "default",
      cacheTtl: options.cacheTtl ?? "5m",
    };
    this.client = new Anthropic({
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      maxRetries: options.maxRetries ?? 2,
      timeout: this.opts.timeoutMs,
      ...(options.baseURL ? { baseURL: options.baseURL } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  /** Build the stable prefix (tools + system) exactly once per turn so it is byte-identical every iteration. */
  buildPrefix<P>(req: AgentTurnRequest<P>): {
    tools: BetaTool[];
    system: Array<{ type: "text"; text: string; cache_control: { type: "ephemeral"; ttl: "5m" | "1h" } }>;
    outputSchema: Record<string, unknown>;
  } {
    assertToolSet(req.tools);
    const tools: BetaTool[] = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: toAnthropicSchema(t.input) as BetaTool.InputSchema,
      strict: true,
    }));
    const outputSchema = toAnthropicSchema(req.output.schema);
    const budget = checkAnthropicRequestBudget(
      tools.map((t) => t.input_schema as Record<string, unknown>),
      outputSchema,
    );
    if (budget.length) throw new AgentError("invalid_request", "anthropic", `schema complexity over Anthropic limits: ${budget.join("; ")}`);
    // Render order is tools -> system -> messages, so one breakpoint on the last system block
    // caches tools + system together. Minimum cacheable prefix on Opus 5.5 is 512 tokens.
    const system = [{ type: "text" as const, text: req.system, cache_control: { type: "ephemeral" as const, ttl: this.opts.cacheTtl } }];
    return { tools, system, outputSchema };
  }

  async countInputTokens<P>(req: AgentTurnRequest<P>): Promise<number> {
    const { tools, system, outputSchema } = this.buildPrefix(req);
    const res = await this.client.beta.messages.countTokens({
      model: req.model ?? this.model,
      system,
      ...(tools.length ? { tools } : {}),
      messages: toMessages(req),
      output_config: { format: { type: "json_schema", schema: outputSchema } },
    });
    return res.input_tokens;
  }

  async run<P>(req: AgentTurnRequest<P>): Promise<AgentTurnResult<P>> {
    const started = Date.now();
    const { tools, system, outputSchema } = this.buildPrefix(req);
    const messages: BetaMessageParam[] = toMessages(req);
    const transcript: TranscriptEntry[] = [];
    const toolCalls: ToolCallRecord[] = [];
    const requestIds: string[] = [];
    let usage: TokenUsage = emptyUsage();
    let toolsExhausted = false;
    let budgetUsed = 0;
    let pauseResumes = 0;
    const turn = turnSignal(req.limits);
    const model = req.model ?? this.model;
    const effort = req.effort ?? this.opts.effort;
    let firstTokenMs: number | null = null;

    transcript.push({
      kind: "request",
      iteration: 0,
      // Images are replaced by a "[image <mime>, <n> bytes]" placeholder: transcripts never hold image data.
      body: { model, effort, system: req.system, tools: tools.map((t) => t.name), output: req.output.name, messages: toMessages(req, { redactImages: true }) },
    });

    try {
      for (let iteration = 0; iteration < req.limits.maxIterations; iteration++) {
        const remaining = req.limits.deadlineAt - Date.now();
        if (remaining <= 0) throw new AgentError("timeout", "anthropic", "turn deadline exceeded before request");
        req.onEvent?.({ type: "request", iteration });

        const params: MessageCreateParamsStreaming = {
          model,
          max_tokens: req.limits.maxOutputTokens,
          system,
          // A turn with no tools (e.g. world planning) sends neither tools nor tool_choice.
          ...(tools.length ? { tools } : {}),
          messages,
          stream: true,
          // Adaptive thinking is always on for Opus 5.5 (sending `disabled` or `budget_tokens` is a 400);
          // depth is controlled by effort. Structured output constrains only the final text, not tool calls.
          output_config: { effort, format: { type: "json_schema", schema: outputSchema } },
          // Automatic caching of the growing conversation (second breakpoint; max 4 per request).
          cache_control: { type: "ephemeral" },
          // Forced tool_choice (any/tool) is a 400 on Opus 5.5; only auto/none are used.
          ...(tools.length ? { tool_choice: toolsExhausted ? ({ type: "none" } as const) : ({ type: "auto" } as const) } : {}),
          ...(this.opts.refusalFallback === "default" && supportsRefusalFallback(model) ? { betas: [REFUSAL_FALLBACK_BETA], fallbacks: "default" as const } : {}),
        };

        let message: BetaMessage;
        let requestId: string | null = null;
        const stream = this.client.beta.messages.stream(params, {
          signal: turn.signal,
          timeout: Math.max(1, Math.min(this.opts.timeoutMs, remaining)),
        });
        const reqStarted = Date.now();
        stream.on("streamEvent", () => {
          if (firstTokenMs === null) {
            firstTokenMs = Date.now() - started;
            req.onEvent?.({ type: "first_token", iteration, ms: Date.now() - reqStarted });
          }
        });
        stream.on("text", (delta) => req.onEvent?.({ type: "text_delta", text: delta }));
        try {
          message = await stream.finalMessage();
          requestId = stream.request_id ?? null;
        } catch (err) {
          throw mapAnthropicError(err, turn.deadlineHit(), stream.request_id ?? null);
        }
        if (requestId) requestIds.push(requestId);

        const turnUsage = usageFrom(message);
        usage = addUsage(usage, turnUsage);
        req.onEvent?.({ type: "usage", usage, requestId });
        req.onEvent?.({ type: "stop", iteration, reason: message.stop_reason ?? "null" });
        transcript.push({ kind: "response", iteration, requestId, stopReason: message.stop_reason, body: { model: message.model, content: sanitizeContent(message.content), usage: message.usage } });

        switch (message.stop_reason) {
          case "refusal":
            throw new AgentError("refusal", "anthropic", `model declined: ${message.stop_details?.explanation ?? "no explanation"}`, {
              requestId,
              providerCode: message.stop_details?.category ?? null,
            });
          case "max_tokens":
            // A tool_use cut off at max_tokens usually still parses; never run it.
            throw new AgentError("output_truncated", "anthropic", `hit max_tokens=${req.limits.maxOutputTokens}`, { requestId, providerCode: "max_tokens" });
          case "model_context_window_exceeded":
            throw new AgentError("invalid_request", "anthropic", "context window exceeded", { requestId, providerCode: "model_context_window_exceeded" });
          case "pause_turn": {
            // Server-side loop paused: send the assistant turn back unchanged, no extra user text.
            if (++pauseResumes > MAX_PAUSE_RESUMES) throw new AgentError("budget_exhausted", "anthropic", "too many pause_turn resumes", { requestId });
            messages.push({ role: "assistant", content: message.content });
            continue;
          }
          case "tool_use": {
            const uses = message.content.filter((b): b is BetaToolUseBlock => b.type === "tool_use");
            // Append the FULL assistant content (thinking blocks, fallback blocks, text, tool_use) unchanged.
            messages.push({ role: "assistant", content: message.content });
            const budgetRemaining = req.limits.maxToolCalls - budgetUsed;
            const executed = await executeToolCalls(
              uses.map((u) => ({ id: u.id, name: u.name, input: u.input })),
              req.tools,
              { allowed: req.allowedPermissions, budgetRemaining, signal: turn.signal, startIndex: toolCalls.length, ...(req.onEvent ? { onEvent: req.onEvent } : {}) },
            );
            for (const e of executed) toolCalls.push(e.record);
            budgetUsed += Math.min(uses.length, Math.max(0, budgetRemaining));
            // Out of budget: next request uses tool_choice none so the model must answer with the plan.
            if (budgetUsed >= req.limits.maxToolCalls) toolsExhausted = true;
            // ALL results for one assistant turn go back in ONE user message (keeps parallel calling healthy).
            const results: BetaToolResultBlockParam[] = executed.map((e) => ({
              type: "tool_result",
              tool_use_id: e.call.id,
              content: e.content,
              ...(e.ok ? {} : { is_error: true }),
            }));
            messages.push({ role: "user", content: results });
            transcript.push({ kind: "tool_result", iteration, body: results });
            if (turn.signal.aborted) throw turn.deadlineHit() ? new AgentError("timeout", "anthropic", "turn deadline exceeded during tools") : new AgentError("aborted", "anthropic", "aborted");
            continue;
          }
          case "end_turn":
          case "stop_sequence":
          case null:
          default: {
            const text = message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
            const output = parseFinalOutput("anthropic", req.output.schema, text, requestId);
            return {
              provider: "anthropic",
              model: message.model,
              output,
              toolCalls,
              usage,
              requestIds,
              stopReason: message.stop_reason ?? "null",
              iterations: iteration + 1,
              latencyMs: Date.now() - started,
              firstTokenMs,
              transcript,
            };
          }
        }
      }
      throw new AgentError("budget_exhausted", "anthropic", `no final answer after ${req.limits.maxIterations} iterations`);
    } finally {
      turn.dispose();
    }
  }
}

function toMessages<P>(req: AgentTurnRequest<P>, o: { redactImages?: boolean } = {}): BetaMessageParam[] {
  const lastUser = req.messages.map((m) => m.role).lastIndexOf("user");
  // At most one image per request: the first in-bounds image of the last user message.
  const img = turnImage(req.messages);
  return req.messages.map((m, i) => {
    const text = i === lastUser ? renderUserTurn(req.context, m.text) : m.text;
    if (!img || i !== img.index) return { role: m.role, content: text };
    const image = o.redactImages
      ? { type: "text" as const, text: imagePlaceholder(img.image) }
      : { type: "image" as const, source: { type: "base64" as const, media_type: img.image.mime, data: Buffer.from(img.image.bytes).toString("base64") } };
    return { role: m.role, content: [image, { type: "text" as const, text }] };
  });
}

function usageFrom(message: BetaMessage): Partial<TokenUsage> {
  const u = message.usage;
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    reasoningTokens: u.output_tokens_details?.thinking_tokens ?? 0,
    requests: 1,
  };
}

/** Redact opaque/sensitive fields before writing transcripts to disk. */
function sanitizeContent(content: BetaContentBlock[]): unknown[] {
  return content.map((b) => {
    if (b.type === "thinking") return { type: "thinking", thinking: b.thinking ? "[redacted]" : "", signature: "[redacted]" };
    if (b.type === "redacted_thinking") return { type: "redacted_thinking", data: "[redacted]" };
    return b;
  });
}

/**
 * SDK error -> AgentError. Order matters: OverloadedError and GatewayTimeoutError extend
 * InternalServerError; APIConnectionTimeoutError extends APIConnectionError; everything
 * extends APIError. Errors raised mid-stream arrive as a plain APIError (status undefined or
 * 200), so fall back to `err.type` (e.g. "overloaded_error").
 */
export function mapAnthropicError(err: unknown, deadlineHit: boolean, streamRequestId: string | null = null): AgentError {
  if (err instanceof AgentError) return err;
  const P = "anthropic" as const;
  if (err instanceof Anthropic.APIUserAbortError) {
    return deadlineHit ? new AgentError("timeout", P, "turn deadline exceeded", { cause: err }) : new AgentError("aborted", P, "aborted by caller", { cause: err });
  }
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new AgentError("timeout", P, err.message, { cause: err });
  if (err instanceof Anthropic.APIConnectionError) return new AgentError("network", P, err.message, { cause: err });
  if (err instanceof Anthropic.APIError) {
    const base = { status: err.status, requestId: err.requestID ?? streamRequestId, providerCode: err.errorCode ?? err.type ?? null, cause: err };
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError || err instanceof Anthropic.PaymentRequiredError) {
      return new AgentError("auth", P, err.message, base);
    }
    if (err instanceof Anthropic.RateLimitError) return new AgentError("rate_limit", P, err.message, base);
    if (err instanceof Anthropic.OverloadedError) return new AgentError("overloaded", P, err.message, base);
    if (err instanceof Anthropic.GatewayTimeoutError || err instanceof Anthropic.RequestTimeoutError) return new AgentError("timeout", P, err.message, base);
    if (
      err instanceof Anthropic.BadRequestError ||
      err instanceof Anthropic.NotFoundError ||
      err instanceof Anthropic.ContentTooLargeError ||
      err instanceof Anthropic.UnprocessableEntityError
    ) {
      return new AgentError("invalid_request", P, err.message, base);
    }
    if (err instanceof Anthropic.InternalServerError) return new AgentError("server", P, err.message, base);
    switch (err.type) {
      case "overloaded_error":
        return new AgentError("overloaded", P, err.message, base);
      case "rate_limit_error":
        return new AgentError("rate_limit", P, err.message, base);
      case "authentication_error":
      case "permission_error":
      case "billing_error":
        return new AgentError("auth", P, err.message, base);
      case "invalid_request_error":
      case "not_found_error":
        return new AgentError("invalid_request", P, err.message, base);
      case "timeout_error":
        return new AgentError("timeout", P, err.message, base);
      default:
        return new AgentError("server", P, err.message, base);
    }
  }
  if (err instanceof Anthropic.AnthropicError) return new AgentError("server", P, err.message, { cause: err });
  return new AgentError("server", P, err instanceof Error ? err.message : String(err), { cause: err });
}
