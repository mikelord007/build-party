/**
 * OpenAI adapter (openai 7.74.0, Responses API).
 *
 * Same tool contracts as the Anthropic adapter: tools are the shared Zod ToolSpecs converted
 * with the SDK's own strict converter (`zodResponsesFunction` -> parameters), the final output
 * uses `text.format = {type:"json_schema", strict:true}` built by `zodTextFormat`.
 *
 * Stateless mode: `store:false` + `include:["reasoning.encrypted_content"]`, and every turn we
 * send back ALL output items (reasoning items included, as the function-calling guide requires)
 * followed by one `function_call_output` per call.
 */
import OpenAI from "openai";
import type {
  FunctionTool,
  Response,
  ResponseCreateParamsStreaming,
  ResponseFunctionToolCall,
  ResponseInputItem,
  ResponseOutputItem,
} from "openai/resources/responses/responses";
import {
  AgentError,
  type AgentProvider,
  type AgentTurnRequest,
  type AgentTurnResult,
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
import { toOpenAIFunctionParameters, toOpenAITextSchema } from "./schema.js";
import { createHash } from "node:crypto";

/** Docs (developers.openai.com structured-outputs / function-calling, Dec 2026) start new projects on gpt-6.3-astra. */
export const DEFAULT_OPENAI_MODEL = "gpt-6.3-astra";

export interface OpenAIProviderOptions {
  apiKey?: string;
  model?: string;
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  timeoutMs?: number;
  maxRetries?: number;
  baseURL?: string;
  fetch?: typeof fetch;
}

export class OpenAIProvider implements AgentProvider {
  readonly id = "openai" as const;
  readonly model: string;
  private readonly client: OpenAI;
  private readonly timeoutMs: number;
  private readonly effort: NonNullable<OpenAIProviderOptions["reasoningEffort"]>;

  constructor(options: OpenAIProviderOptions = {}) {
    this.model = options.model ?? DEFAULT_OPENAI_MODEL;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.effort = options.reasoningEffort ?? "medium";
    this.client = new OpenAI({
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      maxRetries: options.maxRetries ?? 2,
      timeout: this.timeoutMs,
      ...(options.baseURL ? { baseURL: options.baseURL } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  async run<P>(req: AgentTurnRequest<P>): Promise<AgentTurnResult<P>> {
    const started = Date.now();
    assertToolSet(req.tools);
    const tools: FunctionTool[] = req.tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: toOpenAIFunctionParameters(t.input, t.name),
      strict: true,
    }));
    const textSchema = toOpenAITextSchema(req.output.schema, req.output.name);
    // Stable cache routing key: same tools+instructions -> same key (OpenAI caches prefixes automatically).
    const promptCacheKey = "bp-" + createHash("sha256").update(req.system).update(JSON.stringify(tools)).digest("hex").slice(0, 32);

    const lastUser = req.messages.map((m) => m.role).lastIndexOf("user");
    // At most one image per request (the first in-bounds image of the last user message).
    const img = turnImage(req.messages);
    const toInput = (redact: boolean): ResponseInputItem[] =>
      req.messages.map((m, i) => {
        const text = i === lastUser ? renderUserTurn(req.context, m.text) : m.text;
        if (!img || i !== img.index) return { role: m.role, content: text };
        const image = redact
          ? { type: "input_text" as const, text: imagePlaceholder(img.image) }
          : { type: "input_image" as const, detail: "auto" as const, image_url: `data:${img.image.mime};base64,${Buffer.from(img.image.bytes).toString("base64")}` };
        return { role: "user" as const, content: [image, { type: "input_text" as const, text }] };
      });
    const input: ResponseInputItem[] = toInput(false);

    const transcript: TranscriptEntry[] = [
      // Images become a "[image <mime>, <n> bytes]" placeholder: transcripts never hold image data.
      { kind: "request", iteration: 0, body: { model: req.model ?? this.model, instructions: req.system, tools: tools.map((t) => t.name), output: req.output.name, input: toInput(true) } },
    ];
    const toolCalls: ToolCallRecord[] = [];
    const requestIds: string[] = [];
    let usage: TokenUsage = emptyUsage();
    let budgetUsed = 0;
    let toolsExhausted = false;
    const turn = turnSignal(req.limits);
    const model = req.model ?? this.model;
    const effort = req.effort ?? this.effort;
    let firstTokenMs: number | null = null;

    try {
      for (let iteration = 0; iteration < req.limits.maxIterations; iteration++) {
        const remaining = req.limits.deadlineAt - Date.now();
        if (remaining <= 0) throw new AgentError("timeout", "openai", "turn deadline exceeded before request");
        req.onEvent?.({ type: "request", iteration });

        const params: ResponseCreateParamsStreaming = {
          model,
          instructions: req.system,
          input,
          ...(tools.length ? { tools, tool_choice: toolsExhausted ? ("none" as const) : ("auto" as const), parallel_tool_calls: true } : {}),
          max_output_tokens: req.limits.maxOutputTokens,
          reasoning: { effort },
          text: { format: { type: "json_schema", name: req.output.name, schema: textSchema, strict: true } },
          store: false,
          include: ["reasoning.encrypted_content"],
          prompt_cache_key: promptCacheKey,
          stream: true,
        };

        let response: Response | undefined;
        let requestId: string | null = null;
        try {
          const { data: stream, request_id } = await this.client.responses
            .create(params, { signal: turn.signal, timeout: Math.max(1, Math.min(this.timeoutMs, remaining)) })
            .withResponse();
          requestId = request_id;
          for await (const event of stream) {
            if (firstTokenMs === null) firstTokenMs = Date.now() - started;
            switch (event.type) {
              case "response.output_text.delta":
                req.onEvent?.({ type: "text_delta", text: event.delta });
                break;
              case "response.completed":
              case "response.incomplete":
              case "response.failed":
                response = event.response;
                break;
              case "error":
                throw new AgentError(event.code === "rate_limit_exceeded" ? "rate_limit" : "server", "openai", event.message, { requestId, providerCode: event.code });
              default:
                break;
            }
          }
        } catch (err) {
          throw mapOpenAIError(err, turn.deadlineHit(), requestId);
        }
        if (!response) throw new AgentError("server", "openai", "stream ended without a terminal response event", { requestId });
        if (requestId) requestIds.push(requestId);

        usage = addUsage(usage, usageFrom(response));
        req.onEvent?.({ type: "usage", usage, requestId });
        req.onEvent?.({ type: "stop", iteration, reason: response.status ?? "unknown" });
        transcript.push({ kind: "response", iteration, requestId, stopReason: response.status ?? null, body: { model: response.model, output: sanitizeOutput(response.output), usage: response.usage } });

        if (response.status === "failed") {
          throw new AgentError("server", "openai", response.error?.message ?? "response failed", { requestId, providerCode: response.error?.code ?? null });
        }
        const refusal = findRefusal(response.output);
        if (refusal !== null) throw new AgentError("refusal", "openai", `model refused: ${refusal}`, { requestId, providerCode: "refusal" });
        if (response.status === "incomplete") {
          const reason = response.incomplete_details?.reason ?? "unknown";
          if (reason === "content_filter") throw new AgentError("refusal", "openai", "content filter", { requestId, providerCode: reason });
          throw new AgentError("output_truncated", "openai", `incomplete: ${reason}`, { requestId, providerCode: reason });
        }

        const calls = response.output.filter((o): o is ResponseFunctionToolCall => o.type === "function_call");
        if (calls.length > 0) {
          // Send back every output item (reasoning + function_call) unchanged, then the outputs.
          input.push(...(response.output as ResponseInputItem[]));
          const budgetRemaining = req.limits.maxToolCalls - budgetUsed;
          const executed = await executeToolCalls(
            calls.map((c) => ({ id: c.call_id, name: c.name, input: safeJson(c.arguments) })),
            req.tools,
            { allowed: req.allowedPermissions, budgetRemaining, signal: turn.signal, startIndex: toolCalls.length, ...(req.onEvent ? { onEvent: req.onEvent } : {}) },
          );
          for (const e of executed) toolCalls.push(e.record);
          budgetUsed += Math.min(calls.length, Math.max(0, budgetRemaining));
          if (budgetUsed >= req.limits.maxToolCalls) toolsExhausted = true;
          const outputs: ResponseInputItem[] = executed.map((e) => ({ type: "function_call_output", call_id: e.call.id, output: e.content }));
          input.push(...outputs);
          transcript.push({ kind: "tool_result", iteration, body: outputs });
          if (turn.signal.aborted) throw turn.deadlineHit() ? new AgentError("timeout", "openai", "turn deadline exceeded during tools") : new AgentError("aborted", "openai", "aborted");
          continue;
        }

        const output = parseFinalOutput("openai", req.output.schema, response.output_text || outputText(response.output), requestId);
        return {
          provider: "openai",
          model: response.model,
          output,
          toolCalls,
          usage,
          requestIds,
          stopReason: response.status ?? "completed",
          iterations: iteration + 1,
          latencyMs: Date.now() - started,
          firstTokenMs,
          transcript,
        };
      }
      throw new AgentError("budget_exhausted", "openai", `no final answer after ${req.limits.maxIterations} iterations`);
    } finally {
      turn.dispose();
    }
  }
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return { __unparseable_arguments: s };
  }
}

function outputText(output: ResponseOutputItem[]): string {
  let text = "";
  for (const item of output) if (item.type === "message") for (const c of item.content) if (c.type === "output_text") text += c.text;
  return text;
}

function findRefusal(output: ResponseOutputItem[]): string | null {
  for (const item of output) if (item.type === "message") for (const c of item.content) if (c.type === "refusal") return c.refusal;
  return null;
}

function usageFrom(r: Response): Partial<TokenUsage> {
  const u = r.usage;
  return {
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cacheReadTokens: u?.input_tokens_details?.cached_tokens ?? 0,
    reasoningTokens: u?.output_tokens_details?.reasoning_tokens ?? 0,
    requests: 1,
  };
}

function sanitizeOutput(output: ResponseOutputItem[]): unknown[] {
  return output.map((o) => (o.type === "reasoning" ? { ...o, encrypted_content: o.encrypted_content ? "[redacted]" : o.encrypted_content } : o));
}

/** SDK error -> AgentError. APIConnectionTimeoutError extends APIConnectionError; all extend APIError. */
export function mapOpenAIError(err: unknown, deadlineHit: boolean, requestId: string | null = null): AgentError {
  if (err instanceof AgentError) return err;
  const P = "openai" as const;
  if (err instanceof OpenAI.APIUserAbortError) {
    return deadlineHit ? new AgentError("timeout", P, "turn deadline exceeded", { cause: err }) : new AgentError("aborted", P, "aborted by caller", { cause: err });
  }
  if (err instanceof OpenAI.APIConnectionTimeoutError) return new AgentError("timeout", P, err.message, { cause: err });
  if (err instanceof OpenAI.APIConnectionError) return new AgentError("network", P, err.message, { cause: err });
  if (err instanceof OpenAI.APIError) {
    const base = { status: err.status, requestId: err.requestID ?? requestId, providerCode: err.code ?? err.type ?? null, cause: err };
    if (err instanceof OpenAI.AuthenticationError || err instanceof OpenAI.PermissionDeniedError) return new AgentError("auth", P, err.message, base);
    if (err instanceof OpenAI.RateLimitError) {
      // insufficient_quota is a billing state, not a transient limit.
      return err.code === "insufficient_quota" ? new AgentError("auth", P, err.message, base) : new AgentError("rate_limit", P, err.message, base);
    }
    if (err instanceof OpenAI.BadRequestError || err instanceof OpenAI.NotFoundError || err instanceof OpenAI.UnprocessableEntityError || err instanceof OpenAI.ConflictError) {
      return new AgentError("invalid_request", P, err.message, base);
    }
    if (err instanceof OpenAI.InternalServerError) {
      if (err.status === 503) return new AgentError("overloaded", P, err.message, base);
      if (err.status === 504) return new AgentError("timeout", P, err.message, base);
      return new AgentError("server", P, err.message, base);
    }
    return new AgentError("server", P, err.message, base);
  }
  return new AgentError("server", P, err instanceof Error ? err.message : String(err), { cause: err });
}
