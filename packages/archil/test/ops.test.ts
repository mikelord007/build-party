import { describe, expect, it } from "vitest";
import { ConflictError, TransientError, createOperationLog, recordOperations, sanitizeId } from "../src/index.js";
import { genericError, runOp } from "../src/core/ops.js";
import { archilErrorMapper, mapHttpStatus, scrubMessage } from "../src/archil/errors.js";

const base = (log = createOperationLog()) => ({
  op: "storage.test",
  target: "t",
  provider: "local" as const,
  log,
  mapError: genericError("local"),
  retry: { retries: 2, baseDelayMs: 1, maxDelayMs: 5 },
});

describe("runOp", () => {
  it("retries Transient errors on idempotent operations, with bounded attempts", async () => {
    const log = createOperationLog();
    const rec = recordOperations(log);
    let n = 0;
    const out = await runOp({ ...base(log), idempotent: true }, async () => {
      if (++n < 3) throw new TransientError("blip");
      return "ok";
    });
    expect(out).toBe("ok");
    expect(rec.events).toHaveLength(1);
    expect(rec.events[0]).toMatchObject({ ok: true, attempts: 3 });
    let m = 0;
    await expect(runOp({ ...base(), idempotent: true }, async () => { m++; throw new TransientError("down"); })).rejects.toMatchObject({ code: "Transient" });
    expect(m).toBe(3);
  });

  it("never retries non-idempotent operations or non-transient errors", async () => {
    let n = 0;
    await expect(runOp({ ...base(), idempotent: false }, async () => { n++; throw new TransientError("blip"); })).rejects.toBeTruthy();
    expect(n).toBe(1);
    let m = 0;
    await expect(runOp({ ...base(), idempotent: true }, async () => { m++; throw new ConflictError("no"); })).rejects.toMatchObject({ code: "Conflict" });
    expect(m).toBe(1);
  });

  it("times out and aborts with typed errors, and logs failures", async () => {
    const log = createOperationLog();
    const rec = recordOperations(log);
    await expect(runOp({ ...base(log), idempotent: false, timeoutMs: 20 }, () => new Promise(() => undefined))).rejects.toMatchObject({ code: "Timeout" });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 10);
    await expect(runOp({ ...base(log), idempotent: false, signal: ac.signal }, () => new Promise(() => undefined))).rejects.toMatchObject({ code: "Aborted" });
    expect(rec.events.map((e) => [e.ok, e.error])).toEqual([[false, "Timeout"], [false, "Aborted"]]);
  });

  it("a throwing listener never breaks an operation", async () => {
    const log = createOperationLog();
    log.subscribe(() => { throw new Error("bad listener"); });
    await expect(runOp({ ...base(log), idempotent: true }, async () => 1)).resolves.toBe(1);
  });
});

describe("Archil error mapping", () => {
  it("maps statuses onto typed errors", () => {
    expect(mapHttpStatus(401, "x").code).toBe("Auth");
    expect(mapHttpStatus(404, "x").code).toBe("NotFound");
    expect(mapHttpStatus(409, "x")).toMatchObject({ code: "Conflict", ambiguous: true });
    expect(mapHttpStatus(409, "x", "sandbox_fork_mounted")).toMatchObject({ code: "Conflict", ambiguous: false });
    expect(mapHttpStatus(412, "x").code).toBe("AlreadyExists");
    expect(mapHttpStatus(429, "x").code).toBe("Transient");
    expect(mapHttpStatus(503, "x").code).toBe("Transient");
    expect(mapHttpStatus(402, "x").code).toBe("QuotaExceeded");
    expect(mapHttpStatus(400, "x", "disk_quota_exceeded").code).toBe("QuotaExceeded");
  });

  it("treats connection_closed as transient and scrubs credentials from messages", () => {
    const map = archilErrorMapper(["key-supersecretvalue123"]);
    expect(map(new Error("connection_closed: Process connection closed before exit")).code).toBe("Transient");
    const e = map(Object.assign(new Error("denied for key-supersecretvalue123 Bearer abc.def"), { status: 403 }));
    expect(e.message).not.toContain("supersecret");
    expect(e.message).not.toContain("abc.def");
    expect(scrubMessage("Authorization: Bearer key-AAAAAAAAAAAA")).not.toContain("AAAAAAAA");
  });

  it("sanitises ids for the operation log", () => {
    expect(sanitizeId("dsk-0123456789abcdef")).toBe("dsk-…cdef");
    expect(sanitizeId("local-0123456789abcdef")).toBe("local-…cdef");
    expect(sanitizeId("main")).toBe("main");
  });
});
