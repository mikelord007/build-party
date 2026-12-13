import { createRedactor, type Redactor } from "./redact.js";

export type LogLevel = "debug" | "info" | "warn" | "error";
const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  /** Logger with extra bound fields (e.g. requestId). */
  child(fields: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  level?: LogLevel;
  redactor?: Redactor;
  /** Where JSON lines go (default: stdout / stderr for warn+). */
  sink?: (line: string, level: LogLevel) => void;
  base?: Record<string, unknown>;
  now?: () => Date;
}

/** Structured JSON-lines logger. Every field and message passes through the redactor. */
export function createLogger(options: LoggerOptions = {}): Logger {
  const min = LEVELS[options.level ?? "info"];
  const redactor = options.redactor ?? createRedactor();
  const sink =
    options.sink ??
    ((line: string, level: LogLevel) => {
      (level === "warn" || level === "error" ? process.stderr : process.stdout).write(`${line}\n`);
    });
  const now = options.now ?? (() => new Date());

  function make(bound: Record<string, unknown>): Logger {
    const emit = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => {
      if (LEVELS[level] < min) return;
      const record = redactor.redact({ ...bound, ...(fields ?? {}) }) as Record<string, unknown>;
      let line: string;
      try {
        line = JSON.stringify({ t: now().toISOString(), level, msg: redactor.redactString(msg), ...record });
      } catch {
        line = JSON.stringify({ t: now().toISOString(), level, msg: redactor.redactString(msg), note: "unserialisable fields dropped" });
      }
      sink(line, level);
    };
    return {
      debug: (m, f) => emit("debug", m, f),
      info: (m, f) => emit("info", m, f),
      warn: (m, f) => emit("warn", m, f),
      error: (m, f) => emit("error", m, f),
      child: (fields) => make({ ...bound, ...fields }),
    };
  }
  return make(options.base ?? {});
}

/** Logger that drops everything (tests). */
export const silentLogger: Logger = createLogger({ sink: () => {} , level: "error" });

/** Logger that records lines in memory (tests). */
export function createMemoryLogger(options: Omit<LoggerOptions, "sink"> = {}): Logger & { lines: string[] } {
  const lines: string[] = [];
  const logger = createLogger({ ...options, level: options.level ?? "debug", sink: (l) => lines.push(l) });
  return Object.assign(logger, { lines });
}
