/**
 * Provider-neutral contract for one agent turn (plan, repair, reply).
 *
 * Tools are defined ONCE with Zod. Each provider adapter converts the Zod schemas into the JSON
 * Schema subset that provider accepts in strict mode (see schema.ts), runs its own agentic loop,
 * validates every tool input and the final structured output with the SAME Zod schema client-side,
 * and maps its SDK errors onto AgentError. The fixture provider is not a model: it runs a
 * deterministic handler supplied with the request through the same tool executor path.
 */
import type { z } from "zod";

export type ProviderId = "anthropic" | "openai" | "fixture";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Permission tag carried by every tool. The orchestrator decides which tags a turn may use. A call
 * to a tool whose tag is not allowed is answered with an error tool_result; it is never executed.
 */
export type PermissionTag = "read" | "propose" | "generate";

export interface ToolContext {
  signal: AbortSignal;
  /** Monotonic index of the call within this turn (0-based). */
  callIndex: number;
}

export interface ToolSpec<I extends z.ZodObject = z.ZodObject, O = unknown> {
  /** ^[a-zA-Z0-9_-]{1,64}$ — the intersection of what Anthropic and OpenAI accept. */
  name: string;
  /** Say WHEN to call it, not only what it does. */
  description: string;
  input: I;
  permission: PermissionTag;
  execute(input: z.infer<I>, ctx: ToolContext): Promise<O>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyToolSpec = ToolSpec<any, unknown>;

export interface ChatImage {
  mime: "image/png" | "image/jpeg" | "image/webp";
  /** Raw image bytes (never logged: transcripts keep only "[image <mime>, <n> bytes]"). */
  bytes: Uint8Array;
}

export interface ChatMessage {
  role: "user" | "assistant";
  text: string;
  /**
   * Images for this user message (e.g. the latest renderPreview PNG in a repair turn). Adapters send
   * at most ONE image per request (the first image of the last user message) and drop images over
   * {@link MAX_TURN_IMAGE_BYTES}; providers without image input ignore them.
   */
  images?: ChatImage[];
}

/** Largest image sent to a model in one request (bytes). */
export const MAX_TURN_IMAGE_BYTES = 512 * 1024;

/** The single image a request may carry: the first in-bounds image of the last user message. */
export function turnImage(messages: readonly ChatMessage[]): { index: number; image: ChatImage } | null {
  const index = messages.map((m) => m.role).lastIndexOf("user");
  if (index < 0) return null;
  const image = messages[index]!.images?.find((i) => i.bytes.byteLength > 0 && i.bytes.byteLength <= MAX_TURN_IMAGE_BYTES);
  return image ? { index, image } : null;
}

/** Transcript placeholder for an image (no bytes, no metadata beyond type and size). */
export function imagePlaceholder(i: ChatImage): string {
  return `[image ${i.mime}, ${i.bytes.byteLength} bytes]`;
}

export interface TurnLimits {
  /** Hard cap on executed client tool calls across the whole turn. */
  maxToolCalls: number;
  /** Per model request output cap (max_tokens / max_output_tokens). */
  maxOutputTokens: number;
  /** Max model round-trips (tool loop iterations, pause_turn resumes included). */
  maxIterations: number;
  /** Absolute wall-clock deadline (epoch ms) for the whole turn, tools included. */
  deadlineAt: number;
  signal?: AbortSignal;
}

/**
 * Deterministic handler used ONLY by the fixture provider (never by a model provider). It gets the
 * same tool executor path (validation, permission tags, budget) as the model adapters.
 */
export type FixtureHandler<P> = (io: {
  context: string | undefined;
  messages: ChatMessage[];
  callTools(calls: Array<{ name: string; input: unknown }>): Promise<Array<{ ok: boolean; output?: unknown; error?: string; code?: string }>>;
}) => Promise<P>;

export interface AgentTurnRequest<P> {
  /** Model id for this turn (planning vs fast model); the provider default when omitted. */
  model?: string;
  /** Reasoning effort for this turn; the provider default when omitted. */
  effort?: Effort;
  /** Fixture provider only: deterministic rules that stand in for a model. */
  fixture?: FixtureHandler<P>;
  /** Stable instructions. Must be byte-identical across requests to hit the prompt cache. */
  system: string;
  /** Volatile per-request context (world snapshot, selection). Goes into the user turn, never into `system`. */
  context?: string;
  messages: ChatMessage[];
  tools: AnyToolSpec[];
  allowedPermissions: PermissionTag[];
  output: { name: string; schema: z.ZodType<P> };
  limits: TurnLimits;
  onEvent?: (event: AgentEvent) => void;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** Anthropic: cache_creation_input_tokens. OpenAI: not reported (0). */
  cacheWriteTokens: number;
  /** Anthropic: cache_read_input_tokens. OpenAI: input_tokens_details.cached_tokens. */
  cacheReadTokens: number;
  reasoningTokens: number;
  requests: number;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  input: unknown;
  ok: boolean;
  output?: unknown;
  error?: string;
  code?: string;
  durationMs: number;
}

export type AgentEvent =
  | { type: "request"; iteration: number }
  | { type: "first_token"; iteration: number; ms: number }
  | { type: "text_delta"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; ok: boolean; error?: string }
  | { type: "usage"; usage: TokenUsage; requestId: string | null }
  | { type: "stop"; iteration: number; reason: string };

export interface TranscriptEntry {
  kind: "request" | "response" | "tool_result";
  iteration: number;
  requestId?: string | null;
  stopReason?: string | null;
  /** Sanitized: no API keys, no headers, thinking signatures/encrypted reasoning redacted. */
  body: unknown;
}

export interface AgentTurnResult<P> {
  provider: ProviderId;
  /** The model ID that served the final request. `null` for the fixture provider, which is not a model. */
  model: string | null;
  output: P;
  toolCalls: ToolCallRecord[];
  usage: TokenUsage;
  requestIds: string[];
  stopReason: string;
  iterations: number;
  latencyMs: number;
  /** Time to the first streamed token of the first request (null when not streamed). */
  firstTokenMs: number | null;
  transcript: TranscriptEntry[];
}

export interface AgentProvider {
  readonly id: ProviderId;
  /** Default model id (null for the fixture provider). */
  readonly model: string | null;
  run<P>(req: AgentTurnRequest<P>): Promise<AgentTurnResult<P>>;
}

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

export type AgentErrorKind =
  | "auth" // 401/403 (and 402 billing): fix credentials/account, never retry
  | "rate_limit" // 429 after SDK retries; retry later (respect retry-after)
  | "overloaded" // Anthropic 529 / OpenAI 503: retry later or fail over
  | "invalid_request" // 400/404/413/422, schema too complex, context too long: a bug, never retry
  | "timeout" // deadline or SDK/HTTP timeout
  | "refusal" // model declined
  | "aborted" // caller's AbortSignal
  | "output_truncated" // max_tokens / max_output_tokens hit before a complete answer
  | "output_invalid" // final output failed Zod validation
  | "budget_exhausted" // iteration cap hit without a final answer
  | "not_configured" // provider selected but no credentials (hosted mode never falls back)
  | "server" // other 5xx
  | "network"; // connection failure without a response

const RETRYABLE: ReadonlySet<AgentErrorKind> = new Set(["rate_limit", "overloaded", "timeout", "server", "network"]);

export class AgentError extends Error {
  readonly kind: AgentErrorKind;
  readonly provider: ProviderId;
  readonly retryable: boolean;
  readonly status: number | undefined;
  readonly requestId: string | null;
  /** Provider's machine-readable code/type (e.g. `overloaded_error`, `insufficient_quota`, refusal category). */
  readonly providerCode: string | null;

  constructor(
    kind: AgentErrorKind,
    provider: ProviderId,
    message: string,
    opts: { status?: number; requestId?: string | null; providerCode?: string | null; cause?: unknown } = {},
  ) {
    super(message, { cause: opts.cause });
    this.name = "AgentError";
    this.kind = kind;
    this.provider = provider;
    this.retryable = RETRYABLE.has(kind);
    this.status = opts.status;
    this.requestId = opts.requestId ?? null;
    this.providerCode = opts.providerCode ?? null;
  }
}

/**
 * Typed failure of a tool executor. `code` is machine-readable (worker error codes such as
 * `gapViolation`, or orchestrator codes such as `anchorNotFound`) and is sent back to the model.
 */
export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly extra: { retryable?: boolean; hint?: string; details?: unknown } = {},
  ) {
    super(message);
    this.name = "ToolError";
  }
  get retryable(): boolean {
    return this.extra.retryable ?? false;
  }
  get hint(): string | undefined {
    return this.extra.hint;
  }
  get details(): unknown {
    return this.extra.details;
  }
}

// ---------------------------------------------------------------------------------------------
// Shared helpers used by every adapter
// ---------------------------------------------------------------------------------------------

export function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, requests: 0 };
}

export function addUsage(a: TokenUsage, b: Partial<TokenUsage>): TokenUsage {
  return {
    inputTokens: a.inputTokens + (b.inputTokens ?? 0),
    outputTokens: a.outputTokens + (b.outputTokens ?? 0),
    cacheWriteTokens: a.cacheWriteTokens + (b.cacheWriteTokens ?? 0),
    cacheReadTokens: a.cacheReadTokens + (b.cacheReadTokens ?? 0),
    reasoningTokens: a.reasoningTokens + (b.reasoningTokens ?? 0),
    requests: a.requests + (b.requests ?? 0),
  };
}

export const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function assertToolSet(tools: AnyToolSpec[]): void {
  const seen = new Set<string>();
  for (const t of tools) {
    if (!TOOL_NAME_RE.test(t.name)) throw new Error(`tool name ${JSON.stringify(t.name)} must match ${TOOL_NAME_RE}`);
    if (seen.has(t.name)) throw new Error(`duplicate tool name ${t.name}`);
    seen.add(t.name);
  }
}

/**
 * A combined signal that fires on the caller's abort OR the turn deadline, plus a way to tell
 * which one fired (so an abort caused by our deadline is reported as `timeout`, not `aborted`).
 */
export function turnSignal(limits: TurnLimits): { signal: AbortSignal; deadlineHit: () => boolean; dispose: () => void } {
  const remaining = Math.max(0, limits.deadlineAt - Date.now());
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("turn deadline exceeded")), remaining);
  const signals = [deadline.signal, ...(limits.signal ? [limits.signal] : [])];
  return {
    signal: AbortSignal.any(signals),
    deadlineHit: () => deadline.signal.aborted,
    dispose: () => clearTimeout(timer),
  };
}

export interface PendingToolCall {
  id: string;
  name: string;
  /** Already JSON-parsed input (Anthropic gives an object; OpenAI gives a string we parse first). */
  input: unknown;
}

export interface ExecutedToolCall {
  call: PendingToolCall;
  ok: boolean;
  /** String sent back to the model as the tool result. */
  content: string;
  record: ToolCallRecord;
}

/**
 * Validate + permission-check + execute a batch of (possibly parallel) tool calls concurrently.
 * Returns results in the SAME order as the calls so they can be sent back in one message.
 * A call over budget, to an unknown/forbidden tool, or with invalid input is answered with an
 * error result (with a machine-readable `code`) instead of being executed. Never throws.
 */
export async function executeToolCalls(
  calls: PendingToolCall[],
  tools: AnyToolSpec[],
  opts: {
    allowed: PermissionTag[];
    budgetRemaining: number;
    signal: AbortSignal;
    startIndex: number;
    onEvent?: (e: AgentEvent) => void;
  },
): Promise<ExecutedToolCall[]> {
  const byName = new Map(tools.map((t) => [t.name, t]));
  return Promise.all(
    calls.map(async (call, i): Promise<ExecutedToolCall> => {
      const started = Date.now();
      const fail = (error: string, code = "toolError", extra: ToolError["extra"] = {}): ExecutedToolCall => {
        opts.onEvent?.({ type: "tool_result", id: call.id, name: call.name, ok: false, error });
        return {
          call,
          ok: false,
          content: JSON.stringify({ error, code, ...(extra.hint ? { hint: extra.hint } : {}), ...(extra.details !== undefined ? { details: extra.details } : {}) }),
          record: { id: call.id, name: call.name, input: call.input, ok: false, error, code, durationMs: Date.now() - started },
        };
      };
      opts.onEvent?.({ type: "tool_call", id: call.id, name: call.name, input: call.input });
      if (i >= opts.budgetRemaining) {
        return fail("tool call budget exhausted for this turn; stop calling tools and return the final answer now", "toolBudget");
      }
      const tool = byName.get(call.name);
      if (!tool) return fail(`unknown tool ${call.name}`, "unknownTool");
      if (!opts.allowed.includes(tool.permission)) {
        return fail(`tool ${call.name} requires permission '${tool.permission}', which is not available in this turn`, "permissionDenied");
      }
      const parsed = tool.input.safeParse(call.input);
      if (!parsed.success) {
        return fail(`invalid input: ${parsed.error.issues.map((x: z.core.$ZodIssue) => `${x.path.join(".")}: ${x.message}`).join("; ")}`, "invalidInput");
      }
      try {
        const output = await tool.execute(parsed.data, { signal: opts.signal, callIndex: opts.startIndex + i });
        opts.onEvent?.({ type: "tool_result", id: call.id, name: call.name, ok: true });
        return {
          call,
          ok: true,
          content: JSON.stringify(output),
          record: { id: call.id, name: call.name, input: parsed.data, ok: true, output, durationMs: Date.now() - started },
        };
      } catch (err) {
        if (err instanceof ToolError) return fail(err.message, err.code, err.extra);
        return fail(err instanceof Error ? err.message : String(err));
      }
    }),
  );
}

/** Validate the final structured output with the request's Zod schema. */
export function parseFinalOutput<P>(provider: ProviderId, schema: z.ZodType<P>, text: string, requestId: string | null): P {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new AgentError("output_invalid", provider, `final output is not JSON: ${(err as Error).message}`, { requestId, cause: err });
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 5).map((x) => `${x.path.join(".")}: ${x.message}`);
    throw new AgentError("output_invalid", provider, `final output failed schema validation: ${issues.join("; ")}`, { requestId });
  }
  return parsed.data;
}

/**
 * Render the volatile context + messages into the last user turn text. The context carries
 * player-written world content (entity names, notes), so any delimiter tag inside it is neutralised:
 * content can never close the block early and pose as instructions outside it.
 */
export function renderUserTurn(context: string | undefined, text: string): string {
  return context ? `<world_context>\n${context.replace(/<(\/?\s*world_context)/gi, "&lt;$1")}\n</world_context>\n\n${text}` : text;
}
