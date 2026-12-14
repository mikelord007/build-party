/**
 * Server-sent events read from a fetch body (for POST streams, which EventSource can't make).
 * Follows the WHATWG parsing rules that matter here: `event:`, `data:` (multi-line joined with
 * "\n"), `id:`, comment lines (": ping"), CRLF / LF / CR line ends, and a blank line dispatching.
 */
export interface SseEvent {
  event: string;
  data: string;
  id: string | null;
}

export interface SseParser {
  /** Feed decoded text; complete events are passed to `onEvent`. */
  push(chunk: string): void;
  /** End of stream: a trailing event without its blank line is dropped (as the spec says). */
  end(): void;
}

export function createSseParser(onEvent: (e: SseEvent) => void): SseParser {
  let buf = "";
  let event = "";
  let data: string[] = [];
  let id: string | null = null;
  let sawCr = false;
  const line = (l: string) => {
    if (l === "") {
      if (data.length) onEvent({ event: event || "message", data: data.join("\n"), id });
      event = "";
      data = [];
      return;
    }
    if (l.startsWith(":")) return;
    const i = l.indexOf(":");
    const field = i < 0 ? l : l.slice(0, i);
    let value = i < 0 ? "" : l.slice(i + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    else if (field === "id" && !value.includes("\0")) id = value;
  };
  return {
    push(chunk) {
      // A CRLF split across chunks: skip the LF that completes a CR already handled.
      if (sawCr && chunk.startsWith("\n")) chunk = chunk.slice(1);
      sawCr = false;
      buf += chunk;
      for (;;) {
        const m = /\r\n|\r|\n/.exec(buf);
        if (!m) break;
        // A lone CR at the very end may be the first half of CRLF.
        if (m[0] === "\r" && m.index === buf.length - 1) {
          line(buf.slice(0, m.index));
          buf = "";
          sawCr = true;
          break;
        }
        line(buf.slice(0, m.index));
        buf = buf.slice(m.index + m[0].length);
      }
    },
    end() {
      buf = "";
      data = [];
      event = "";
    },
  };
}

/** Read a fetch body as SSE until it ends. */
export async function readSse(body: ReadableStream<Uint8Array>, onEvent: (e: SseEvent) => void): Promise<void> {
  const parser = createSseParser(onEvent);
  const reader = body.getReader();
  const dec = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.push(dec.decode(value, { stream: true }));
    }
    parser.push(dec.decode());
  } finally {
    parser.end();
    reader.releaseLock();
  }
}
