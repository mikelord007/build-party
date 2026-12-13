/**
 * Mocked transports that REPLAY response shapes copied from the official docs.
 * These are DOC-DERIVED FIXTURES, not live results:
 *  - Anthropic SSE event sequence: platform.claude.com/docs/en/build-with-claude/streaming
 *    (message_start -> content_block_start/delta/stop -> message_delta -> message_stop;
 *     text_delta, input_json_delta, thinking_delta, signature_delta).
 *  - Anthropic error body: {"type":"error","error":{"type":...,"message":...},"request_id":...}
 *    (docs/en/api/errors).
 *  - OpenAI Responses streaming events: response.created, response.output_text.delta,
 *    response.function_call_arguments.delta, response.completed / response.incomplete
 *    (developers.openai.com/api/docs/guides/streaming-responses + installed openai types).
 */

export type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "tool_use"; id: string; name: string; input: unknown };

export interface MockMessage {
  content: Block[];
  stop_reason: string;
  stop_details?: unknown;
  usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
  model?: string;
}

export interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: any;
}

function sse(events: Array<{ event?: string; data: unknown }>): string {
  return events.map((e) => (e.event ? `event: ${e.event}\n` : "") + `data: ${JSON.stringify(e.data)}\n\n`).join("");
}

export function anthropicSse(m: MockMessage, id = "msg_01Mock"): string {
  const u = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, ...m.usage };
  const ev: Array<{ event: string; data: unknown }> = [];
  ev.push({
    event: "message_start",
    data: {
      type: "message_start",
      message: { id, type: "message", role: "assistant", model: m.model ?? "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, stop_details: null, container: null, usage: { ...u, output_tokens: 1 } },
    },
  });
  m.content.forEach((b, index) => {
    if (b.type === "text") {
      ev.push({ event: "content_block_start", data: { type: "content_block_start", index, content_block: { type: "text", text: "", citations: null } } });
      // split into two deltas to exercise accumulation
      const half = Math.ceil(b.text.length / 2);
      for (const part of [b.text.slice(0, half), b.text.slice(half)]) {
        if (part) ev.push({ event: "content_block_delta", data: { type: "content_block_delta", index, delta: { type: "text_delta", text: part } } });
      }
    } else if (b.type === "thinking") {
      ev.push({ event: "content_block_start", data: { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } } });
      ev.push({ event: "content_block_delta", data: { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: b.thinking } } });
      ev.push({ event: "content_block_delta", data: { type: "content_block_delta", index, delta: { type: "signature_delta", signature: b.signature } } });
    } else {
      ev.push({ event: "content_block_start", data: { type: "content_block_start", index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } } });
      ev.push({ event: "content_block_delta", data: { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } } });
    }
    ev.push({ event: "content_block_stop", data: { type: "content_block_stop", index } });
  });
  ev.push({
    event: "message_delta",
    data: { type: "message_delta", delta: { stop_reason: m.stop_reason, stop_sequence: null, stop_details: m.stop_details ?? null }, usage: { ...u } },
  });
  ev.push({ event: "message_stop", data: { type: "message_stop" } });
  return sse(ev);
}

export type Reply = { status: number; body: string; headers?: Record<string, string> };

export function anthropicError(status: number, type: string, message = "mock error"): Reply {
  return {
    status,
    body: JSON.stringify({ type: "error", error: { type, message }, request_id: `req_err_${status}` }),
    headers: { "content-type": "application/json", "request-id": `req_err_${status}` },
  };
}

/** A fetch that answers each call with the next scripted reply and records the request body. */
export function scriptedFetch(replies: Array<Reply | ((req: RecordedRequest) => Reply)>, opts: { contentType?: string } = {}) {
  const requests: RecordedRequest[] = [];
  let i = 0;
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    const req = { url, headers, body };
    requests.push(req);
    const next = replies[i++];
    if (!next) throw new Error(`unexpected request #${i}: ${url}`);
    const r = typeof next === "function" ? next(req) : next;
    if (init?.signal?.aborted) throw init.signal.reason ?? new DOMException("aborted", "AbortError");
    return new Response(r.body, {
      status: r.status,
      headers: { "content-type": opts.contentType ?? "text/event-stream", "request-id": `req_mock_${i}`, "x-request-id": `req_mock_${i}`, ...r.headers },
    });
  }) as typeof fetch;
  return { fetch: f, requests };
}

export function sseReply(body: string): Reply {
  return { status: 200, body };
}

// ---------------- OpenAI Responses ----------------

export function openaiSse(response: Record<string, unknown>, opts: { textDeltas?: string[]; terminal?: "response.completed" | "response.incomplete" | "response.failed" } = {}): string {
  let seq = 0;
  const base = { id: "resp_mock", object: "response", created_at: 1765600000, model: "gpt-6.3-astra", status: "in_progress", output: [], ...response };
  const ev: Array<{ event: string; data: unknown }> = [
    { event: "response.created", data: { type: "response.created", sequence_number: seq++, response: { ...base, status: "in_progress", output: [] } } },
  ];
  for (const d of opts.textDeltas ?? []) {
    ev.push({ event: "response.output_text.delta", data: { type: "response.output_text.delta", sequence_number: seq++, item_id: "msg_1", output_index: 0, content_index: 0, delta: d, logprobs: [] } });
  }
  const terminal = opts.terminal ?? "response.completed";
  ev.push({ event: terminal, data: { type: terminal, sequence_number: seq++, response: base } });
  return sse(ev);
}

export function openaiError(status: number, code: string | null, type: string, message = "mock error"): Reply {
  return {
    status,
    body: JSON.stringify({ error: { message, type, param: null, code } }),
    headers: { "content-type": "application/json", "x-request-id": `req_err_${status}` },
  };
}
