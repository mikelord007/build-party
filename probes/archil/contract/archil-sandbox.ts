/**
 * Archil-backed SandboxProvider over the `disk` 1.20.0 SDK (types:
 * node_modules/disk/dist/archil-*.d.mts, classes `Sandboxes`, `Sandbox`,
 * `SandboxProcess`, `SandboxFiles`). Compile-checked; not yet run live.
 */
import { Archil, type Sandbox, type SandboxMountSpec } from "disk";
import type { ExecOutcome, ExecRequest, SandboxHandle, SandboxProvider, SandboxSpec, SandboxState } from "./types.ts";

const handle = (s: Sandbox): SandboxHandle => ({ id: s.id, name: s.name, state: s.status as SandboxState });

export class ArchilSandboxProvider implements SandboxProvider {
  readonly client: Archil;

  constructor(opts: { apiKey: string; region: string } | { client: Archil }) {
    this.client = "client" in opts ? opts.client : new Archil({ apiKey: opts.apiKey, region: opts.region });
  }

  private sb(id: string): Promise<Sandbox> {
    return this.client.sandboxes.get(id);
  }

  /** Reattach by ID: archil.sandboxes.get(id) / archil.getSandbox(id). */
  async get(id: string): Promise<SandboxHandle> {
    return handle(await this.sb(id));
  }

  async create(spec: SandboxSpec): Promise<SandboxHandle> {
    const mounts: SandboxMountSpec[] | undefined = spec.mounts?.map((m) => ({
      disk: m.diskId,
      path: m.path,
      ...(m.subdirectory ? { subdirectory: m.subdirectory } : {}),
      ...(m.readOnly ? { readOnly: true } : {}),
      ...(m.conditional ? { conditional: true } : {}),
    }));
    const s = await this.client.sandboxes.create({
      name: spec.name,
      ...(spec.image ? { baseImage: spec.image } : {}),
      ...(spec.vcpu ? { vcpuCount: spec.vcpu } : {}),
      ...(spec.memoryMiB ? { memSizeMiB: spec.memoryMiB } : {}),
      ...(spec.env ? { env: spec.env } : {}),
      ...(mounts ? { mounts } : {}),
      ...(spec.maxTtlSeconds !== undefined ? { maxTtlSeconds: spec.maxTtlSeconds } : {}),
      ...(spec.idleTtlSeconds !== undefined ? { idleTtlSeconds: spec.idleTtlSeconds } : {}),
      ...(spec.onTimeout ? { onTimeout: spec.onTimeout } : {}),
      ...(spec.labels ? { labels: spec.labels } : {}),
    });
    return handle(s);
  }

  /**
   * Streamed, bounded exec: `sandbox.run()` + `output` iterator. Kills the
   * process when `maxOutputBytes` is exceeded. `timeoutSeconds` is enforced by
   * the runtime (`SandboxProcessStartOptions.timeoutSeconds` → status "timed_out").
   */
  async exec(id: string, req: ExecRequest): Promise<ExecOutcome> {
    const t0 = performance.now();
    const sb = await this.sb(id);
    const proc = await sb.run(req.command, {
      cwd: req.cwd,
      env: req.env,
      timeoutSeconds: req.timeoutSeconds,
      collectOutput: false,
    });
    const dec = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    const text = { stdout: "", stderr: "" };
    let total = 0;
    let truncated = false;
    for await (const chunk of proc.output) {
      req.onChunk?.(chunk.stream, chunk.data);
      const room = req.maxOutputBytes - total;
      if (room <= 0) {
        truncated = true;
        break;
      }
      const part = chunk.data.byteLength > room ? chunk.data.subarray(0, room) : chunk.data;
      total += part.byteLength;
      text[chunk.stream] += dec[chunk.stream].decode(part, { stream: true });
      if (part.byteLength < chunk.data.byteLength) {
        truncated = true;
        break;
      }
    }
    if (truncated) {
      await proc.kill().catch(() => undefined);
      return { status: "output_limit", stdout: text.stdout, stderr: text.stderr, truncated, ms: Math.round(performance.now() - t0) };
    }
    const r = await proc.wait();
    return {
      status: r.status,
      exitCode: r.exitCode,
      stdout: text.stdout,
      stderr: text.stderr,
      truncated: false,
      ms: Math.round(performance.now() - t0),
    };
  }

  async upload(id: string, data: Uint8Array, guestPath: string, mode?: number): Promise<void> {
    const sb = await this.sb(id);
    await sb.files.uploadFile(data, guestPath, mode !== undefined ? { mode } : undefined);
  }

  async download(id: string, guestPath: string, maxBytes: number): Promise<Uint8Array> {
    const sb = await this.sb(id);
    const chunks: Uint8Array[] = [];
    let total = 0;
    await sb.files.downloadFile(guestPath, (chunk) => {
      total += chunk.byteLength;
      if (total > maxBytes) throw new Error(`download exceeds ${maxBytes} bytes`);
      chunks.push(chunk);
    });
    return new Uint8Array(Buffer.concat(chunks));
  }

  async pause(id: string): Promise<SandboxHandle> {
    return handle(await (await this.sb(id)).pause());
  }
  async resume(id: string): Promise<SandboxHandle> {
    return handle(await (await this.sb(id)).resume());
  }
  async stop(id: string): Promise<SandboxHandle> {
    return handle(await (await this.sb(id)).stop());
  }
  async start(id: string): Promise<SandboxHandle> {
    return handle(await (await this.sb(id)).start());
  }
  async fork(id: string, name?: string): Promise<SandboxHandle> {
    const sb = await this.sb(id);
    if (sb.mounts.length > 0 && sb.status !== "stopped") {
      throw new Error("Archil: a sandbox with mounts must be stopped before it is forked (sandbox_fork_mounted)");
    }
    return handle(await sb.fork(name ? { name } : {}));
  }
  async destroy(id: string): Promise<void> {
    const sb = await this.sb(id);
    if (!["stopped", "exited", "failed", "deleted", "deleting"].includes(sb.status)) await sb.stop();
    if (sb.status !== "deleted" && sb.status !== "deleting") await sb.delete();
  }
}

