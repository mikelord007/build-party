/**
 * Behaviour compilation seam. Behaviours are attached by content hash (`behaviour.attach` with
 * `ref = sha256:<hex>` of an immutable behaviour document stored as a `behaviour` blob).
 *
 * The real compiler belongs to the game SDK (`packages/game-sdk`, owned by another team): it will
 * turn a validated behaviour description into its document. Until it lands, the injectable
 * {@link PassThroughBehaviourCompiler} accepts builtin behaviours (procgen BUILTIN_BEHAVIOURS) and
 * opaque, size-bounded JSON documents that pass a strict structural check; it never evaluates code.
 */
import { BUILTIN_BEHAVIOURS, type BuiltinBehaviour, builtinBehaviourDoc } from "@buildparty/procgen";
import { canonicalJson, utf8Encode } from "@buildparty/protocol";
import { contentHash } from "@buildparty/archil";
import { ToolError } from "../ai/provider.js";

export interface BehaviourSpec {
  kind: string;
  params: Record<string, string | number | boolean>;
  /** Opaque behaviour document (game-sdk format); validated JSON only, never executed here. */
  document?: unknown;
}

export interface CompiledBehaviour {
  ref: string;
  bytes: Uint8Array;
  builtin: boolean;
}

export interface BehaviourCompiler {
  readonly id: string;
  compile(spec: BehaviourSpec): Promise<CompiledBehaviour>;
}

const MAX_DOC_BYTES = 64 * 1024;

function checkJson(v: unknown, depth = 0): void {
  if (depth > 16) throw new ToolError("behaviourInvalid", "behaviour document is nested too deeply");
  if (v === null || typeof v === "boolean" || typeof v === "string") return;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new ToolError("behaviourInvalid", "behaviour document has a non-finite number");
    return;
  }
  if (Array.isArray(v)) return v.forEach((x) => checkJson(x, depth + 1));
  if (typeof v === "object") {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") throw new ToolError("behaviourInvalid", `forbidden key ${k}`);
      checkJson(x, depth + 1);
    }
    return;
  }
  throw new ToolError("behaviourInvalid", `unsupported JSON value of type ${typeof v}`);
}

export class PassThroughBehaviourCompiler implements BehaviourCompiler {
  readonly id = "passthrough";

  async compile(spec: BehaviourSpec): Promise<CompiledBehaviour> {
    if ((BUILTIN_BEHAVIOURS as readonly string[]).includes(spec.kind) && spec.document === undefined) {
      const bytes = utf8Encode(canonicalJson(builtinBehaviourDoc(spec.kind as BuiltinBehaviour)));
      return { ref: contentHash(bytes), bytes, builtin: true };
    }
    if (spec.document === undefined) {
      throw new ToolError("behaviourUnknown", `no builtin behaviour '${spec.kind}' and no behaviour document given`, { hint: `builtins: ${BUILTIN_BEHAVIOURS.join(", ")}` });
    }
    checkJson(spec.document);
    const doc = { schemaVersion: 1, kind: "behaviour", name: spec.kind, format: "opaque-json", document: spec.document };
    const bytes = utf8Encode(canonicalJson(doc));
    if (bytes.byteLength > MAX_DOC_BYTES) throw new ToolError("behaviourInvalid", `behaviour document is ${bytes.byteLength} bytes (max ${MAX_DOC_BYTES})`);
    return { ref: contentHash(bytes), bytes, builtin: false };
  }
}
