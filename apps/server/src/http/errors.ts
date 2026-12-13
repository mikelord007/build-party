import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";

/** Machine-readable error codes returned in `{ error: { code, message, details? } }`. */
export type ApiErrorCode =
  | "invalidRequest"
  | "invalidJson"
  | "unsupportedMediaType"
  | "payloadTooLarge"
  | "unauthenticated"
  | "sessionExpired"
  | "forbidden"
  | "notFound"
  | "worldNotFound"
  | "releaseNotFound"
  | "memberNotFound"
  | "inviteNotFound"
  | "inviteExpired"
  | "inviteRevoked"
  | "inviteUsedUp"
  | "recoveryLinkInvalid"
  | "recoveryLinkUsed"
  | "recoveryLinkExpired"
  | "notAnOwner"
  | "ownerCannotBeChanged"
  | "conflict"
  | "originNotAllowed"
  | "csrfOriginRequired"
  | "rateLimited"
  | "guestsDisabled"
  | "storageUnavailable"
  | "worldBusy"
  | "roomUnavailable"
  | "revisionNotFound"
  | "integrityError"
  | "internal";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly details?: unknown,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const notFound = (code: ApiErrorCode = "notFound", message = "Not found") => new ApiError(404, code, message);

/** Wrap an async handler so rejections reach the error middleware (Express 5 does this too; kept explicit). */
export function asyncHandler(fn: (...args: Parameters<RequestHandler>) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

/** Uniform error responses; never includes stack traces or internal messages. */
export function errorHandler(): ErrorRequestHandler {
  return (err, req, res, _next) => {
    let status = 500;
    let body: { code: ApiErrorCode; message: string; details?: unknown };
    let headers: Record<string, string> | undefined;
    if (err instanceof ApiError) {
      status = err.status;
      body = { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) };
      headers = err.headers;
    } else if (err instanceof ZodError) {
      status = 400;
      body = {
        code: "invalidRequest",
        message: "The request is not valid.",
        details: err.issues.slice(0, 20).map((i) => ({ path: i.path.map(String).join("."), message: i.message })),
      };
    } else if (typeof err === "object" && err !== null && "type" in err && (err as { type: unknown }).type === "entity.too.large") {
      status = 413;
      body = { code: "payloadTooLarge", message: "The request body is too large." };
    } else if (typeof err === "object" && err !== null && "type" in err && (err as { type: unknown }).type === "entity.parse.failed") {
      status = 400;
      body = { code: "invalidJson", message: "The request body is not valid JSON." };
    } else {
      req.log?.error("unhandled error", { err });
      body = { code: "internal", message: "Something went wrong on our side." };
    }
    if (status >= 400 && status < 500) req.log?.debug("request rejected", { status, errorCode: body.code });
    if (res.headersSent) return;
    if (headers) for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.status(status).json({ error: body });
  };
}
