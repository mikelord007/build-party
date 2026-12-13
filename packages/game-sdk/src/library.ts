/**
 * Behaviour resolution by content hash: built-in hooks, documents registered in memory and
 * documents loaded from world storage. Each document is validated + compiled once and cached by
 * hash; invalid documents resolve to diagnostics (the instance is disabled, builders are told).
 */
import { canonicalJson, utf8Encode } from "@buildparty/protocol";
import { builtinRef, builtinTable, BUILTIN_NAMES, builtinDescriptor, type BuiltinName } from "./builtins.js";
import { compileBehaviour, type CompileLimits, type Program } from "./compiler.js";
import { type Diagnostic, diag } from "./errors.js";
import { contentHashOfJson, type ContentHashString, sha256Hex } from "./hash.js";
import type { ResolvedBehaviour } from "./session.js";

// Built against the plain ES lib (no DOM/node types); TextDecoder exists in every runtime we target.
declare const TextDecoder: new () => { decode(bytes: Uint8Array): string };

/** Unwrap storage envelopes: the orchestrator's pass-through wrapper `{ format: "opaque-json", document }`. */
export function unwrapDocument(value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    if (o.format === "opaque-json" && "document" in o) return o.document;
  }
  return value;
}

export class BehaviourLibrary {
  private cache = new Map<string, ResolvedBehaviour>();
  private readonly limits: Partial<CompileLimits> | undefined;

  constructor(opts: { limits?: Partial<CompileLimits> } = {}) {
    this.limits = opts.limits;
    for (const [ref, b] of builtinTable()) {
      const r = compileBehaviour(b.doc, this.limits ? { limits: this.limits } : {});
      if (!r.ok) throw new Error(`built-in behaviour ${b.name} does not compile: ${JSON.stringify(r.diagnostics)}`);
      this.cache.set(ref, { ok: true, program: r.program });
    }
  }

  has(ref: string): boolean {
    return this.cache.has(ref);
  }

  /** Synchronous resolution (unknown refs resolve to an `unknownBehaviour` diagnostic). */
  resolve = (ref: string): ResolvedBehaviour => {
    return this.cache.get(ref) ?? { ok: false, diagnostics: [diag("unknownBehaviour", "", `behaviour ${ref} is not loaded`, "commit the behaviour document as an asset")] };
  };

  /** Register a document (already parsed JSON) under its content hash; returns the hash + result. */
  register(document: unknown, expectedRef?: string): { ref: ContentHashString; result: ResolvedBehaviour } {
    const ref = contentHashOfJson(document);
    if (expectedRef !== undefined && expectedRef !== ref) {
      const result: ResolvedBehaviour = { ok: false, diagnostics: [diag("schema", "", `content hash mismatch (expected ${expectedRef}, got ${ref})`)] };
      this.cache.set(expectedRef, result);
      return { ref, result };
    }
    const cached = this.cache.get(ref);
    if (cached) return { ref, result: cached };
    const inner = unwrapDocument(document);
    const r = compileBehaviour(inner, this.limits ? { limits: this.limits } : {});
    const result: ResolvedBehaviour = r.ok ? { ok: true, program: r.program } : { ok: false, diagnostics: r.diagnostics };
    this.cache.set(ref, result);
    return { ref, result };
  }

  /** Register raw stored bytes (UTF-8 canonical JSON) for `ref`. */
  registerBytes(ref: string, bytes: Uint8Array): ResolvedBehaviour {
    const cached = this.cache.get(ref);
    if (cached) return cached;
    const actual = `sha256:${sha256Hex(bytes)}`;
    if (actual !== ref) {
      const bad: ResolvedBehaviour = { ok: false, diagnostics: [diag("schema", "", `stored behaviour bytes do not match ${ref}`)] };
      this.cache.set(ref, bad);
      return bad;
    }
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      const bad: ResolvedBehaviour = { ok: false, diagnostics: [diag("schema", "", "behaviour blob is not JSON")] };
      this.cache.set(ref, bad);
      return bad;
    }
    const inner = unwrapDocument(value);
    const r = compileBehaviour(inner, this.limits ? { limits: this.limits } : {});
    const result: ResolvedBehaviour = r.ok ? { ok: true, program: r.program } : { ok: false, diagnostics: r.diagnostics };
    this.cache.set(ref, result);
    return result;
  }

  /** Load every ref not yet cached via an async loader (e.g. world disk). Missing blobs stay unresolved. */
  async preload(refs: Iterable<string>, load: (ref: string) => Promise<Uint8Array | null>): Promise<string[]> {
    const loaded: string[] = [];
    for (const ref of [...new Set(refs)].sort()) {
      if (this.cache.has(ref)) continue;
      const bytes = await load(ref).catch(() => null);
      if (!bytes) continue;
      this.registerBytes(ref, bytes);
      loaded.push(ref);
    }
    return loaded;
  }

  /** Forget a cached failure so a later preload can retry (e.g. the blob arrived after a commit). */
  forgetFailures(): void {
    for (const [k, v] of [...this.cache]) if (!v.ok && v.diagnostics.some((d) => d.code === "unknownBehaviour")) this.cache.delete(k);
  }
}

/** The program for a built-in hook. */
export function builtinProgram(name: BuiltinName): Program {
  const r = new BehaviourLibrary().resolve(builtinRef(name));
  if (!r.ok) throw new Error(`builtin ${name} missing`);
  return r.program;
}

// ---------------------------------------------------------------------------------------------
// BehaviourCompiler (orchestrator `attachBehaviour` seam)
// ---------------------------------------------------------------------------------------------

export interface BehaviourSpec {
  kind: string;
  params: Record<string, string | number | boolean>;
  /** Behaviour document (SDK format, or the flat tool form with `nodes`). */
  document?: unknown;
}

export interface CompiledBehaviourBlob {
  /** `sha256:<hex>` of `bytes` (= `behaviour.attach` ref). */
  ref: string;
  /** UTF-8 canonical JSON to store as a `behaviour` asset. */
  bytes: Uint8Array;
  builtin: boolean;
  /** Warnings (errors throw). */
  diagnostics: Diagnostic[];
}

/** Thrown for invalid documents; `diagnostics` carry codes + paths for an AI repair loop. */
export class BehaviourCompileError extends Error {
  readonly code = "behaviourInvalid" as const;
  constructor(
    message: string,
    readonly diagnostics: Diagnostic[],
    readonly hint?: string,
  ) {
    super(message);
    this.name = "BehaviourCompileError";
  }
}

export interface BehaviourCompiler {
  readonly id: string;
  compile(spec: BehaviourSpec): Promise<CompiledBehaviourBlob>;
}

const MAX_DOC_BYTES = 64 * 1024;

/**
 * Real compiler for the orchestrator seam: built-in hook kinds without a document map to the
 * procgen descriptor (same ref procgen writes); documents (nested SDK form, or the flat strict tool
 * form) are validated + compiled; the canonical document bytes are returned for storage.
 */
export function createBehaviourCompiler(opts: { fromToolForm?: (v: unknown) => { ok: true; doc: unknown } | { ok: false; diagnostics: Diagnostic[] } } = {}): BehaviourCompiler {
  return {
    id: "game-sdk",
    async compile(spec: BehaviourSpec): Promise<CompiledBehaviourBlob> {
      if (spec.document === undefined) {
        if ((BUILTIN_NAMES as readonly string[]).includes(spec.kind)) {
          const bytes = utf8Encode(canonicalJson(builtinDescriptor(spec.kind as BuiltinName)));
          return { ref: `sha256:${sha256Hex(bytes)}`, bytes, builtin: true, diagnostics: [] };
        }
        throw new BehaviourCompileError(`no built-in behaviour '${spec.kind}' and no behaviour document given`, [diag("unknownBehaviour", "", `unknown kind ${spec.kind}`)], `built-ins: ${BUILTIN_NAMES.join(", ")}`);
      }
      let document = unwrapDocument(spec.document);
      if (document && typeof document === "object" && "nodes" in (document as object) && opts.fromToolForm) {
        const conv = opts.fromToolForm(document);
        if (!conv.ok) throw new BehaviourCompileError("behaviour tool form is invalid", conv.diagnostics);
        document = conv.doc;
      }
      const r = compileBehaviour(document);
      if (!r.ok) throw new BehaviourCompileError(`behaviour document is invalid (${r.diagnostics.length} problem(s))`, r.diagnostics, r.diagnostics[0]?.hint);
      const bytes = utf8Encode(canonicalJson(r.program.doc));
      if (bytes.byteLength > MAX_DOC_BYTES) throw new BehaviourCompileError(`behaviour document is ${bytes.byteLength} bytes (max ${MAX_DOC_BYTES})`, [diag("budgetNodes", "", "document too large")]);
      return { ref: `sha256:${sha256Hex(bytes)}`, bytes, builtin: false, diagnostics: r.diagnostics };
    },
  };
}
