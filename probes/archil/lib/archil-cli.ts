/**
 * Checkpoint creation through the Linux `archil` CLI, run inside an Archil
 * sandbox.
 *
 * Why this exists: in `disk` 1.20.0 there is NO SDK method and NO REST route
 * for creating a checkpoint (the OpenAPI types in @archildata/api-types list
 * `POST /api/disks/{id}/branches` and `GET /api/disks/{id}/checkpoints/{from}/diff/{to}`
 * but nothing that creates one). The only documented way is
 *
 *     archil checkpoints create <MOUNTPOINT> <CHECKPOINT_NAME>
 *
 * on a disk mounted by the Linux client (https://docs.archil.com/concepts/branches-and-checkpoints,
 * https://docs.archil.com/reference/archil-cli). The Linux client needs FUSE and
 * root (https://docs.archil.com/mounting/linux); Windows is not supported, so a
 * Windows dev box has to delegate this to a Linux machine — here, a sandbox.
 *
 * Whether the CLI is preinstalled in sandbox images, and whether FUSE mounts
 * work inside a sandbox guest, is NOT documented. Every step below is recorded
 * so a live run answers both questions.
 */
import type { Disk, Sandbox, SandboxProcessResult } from "disk";
import type { Recorder } from "./report.ts";
import { Unsupported, registerSecret } from "./report.ts";

/** Documented installer (https://docs.archil.com/mounting/linux). */
export const ARCHIL_INSTALL = "curl -s https://archil.com/install | sh";

export interface CliCheckpointOptions {
  rec: Recorder;
  step: string;
  sandbox: Sandbox;
  disk: Disk;
  region: string;
  checkpointName: string;
  /** Take the checkpoint on this branch (`archil mount --branch`); omit for the root disk. */
  branch?: string;
  /** Guest directory for the CLI's own FUSE mount. Must not collide with platform mounts. */
  mountPath?: string;
  runId: string;
}

export interface CliCheckpointResult {
  checkpointName: string;
  cliVersion: string;
  cliWasPreinstalled: boolean;
  devFuse: boolean;
}

async function sh(
  o: CliCheckpointOptions,
  op: string,
  api: string,
  command: string,
  env?: Record<string, string>,
  timeoutSeconds = 300,
): Promise<SandboxProcessResult> {
  return o.rec.op(
    o.step,
    op,
    "cli-in-sandbox",
    api,
    () => o.sandbox.exec(command, { env, timeoutSeconds }),
    (r) => ({ status: r.status, exitCode: r.exitCode, stdoutTail: r.stdout.slice(-300), stderrTail: r.stderr.slice(-300) }),
  );
}

export async function createCheckpointViaSandboxCli(o: CliCheckpointOptions): Promise<CliCheckpointResult> {
  const mountPath = o.mountPath ?? "/mnt/bp-ckpt";

  const probe = await sh(o, "detect archil CLI", "sandbox.exec(command -v archil)", "command -v archil || true");
  const preinstalled = probe.stdout.trim().length > 0;
  if (!preinstalled) {
    const inst = await sh(o, "install archil CLI", `sandbox.exec(${ARCHIL_INSTALL})`, ARCHIL_INSTALL, undefined, 600);
    if (inst.exitCode !== 0) throw new Unsupported(`archil CLI install failed in sandbox (exit ${inst.exitCode}): ${inst.stderr.slice(-300)}`);
  }
  const ver = await sh(o, "archil version", "archil version", "archil version");
  const fuse = await sh(o, "check /dev/fuse", "sandbox.exec(test -e /dev/fuse)", "test -e /dev/fuse && echo yes || echo no");
  const devFuse = fuse.stdout.trim() === "yes";
  if (!devFuse) throw new Unsupported("/dev/fuse is not present in the sandbox guest; the Linux archil client cannot mount, so `archil checkpoints create` cannot run here");

  // Purpose-scoped mount token: one use, 30 minutes (TokenUser.oneUse / ttl in @archildata/api-types).
  const user = await o.rec.op(
    o.step,
    "mint one-use mount token",
    "sdk",
    "disk.addUser({type:'token', ttl:'30m', oneUse:true})",
    () => o.disk.addUser({ type: "token", nickname: `bp-probe-ckpt-${o.runId}`, ttl: "30m", oneUse: true }),
    (u) => ({ type: u.type, oneUse: u.oneUse, expiresAt: u.expiresAt, hasToken: Boolean(u.token) }),
  );
  if (!user.token || !user.identifier) throw new Error("addUser did not return a generated token");
  registerSecret(user.token);
  try {
    // Token goes in the process environment, never on the command line
    // (docs recommend keeping ARCHIL_MOUNT_TOKEN out of `ps aux`).
    const mount = await sh(
      o,
      "archil mount (CLI, shared)",
      `archil mount <org>/<disk> <mnt> --region <region>${o.branch ? " --branch <branch>" : ""}`,
      `mkdir -p ${mountPath} && archil mount "$BP_DISK" ${mountPath} --region "$BP_REGION"${o.branch ? ' --branch "$BP_BRANCH"' : ""}`,
      {
        ARCHIL_MOUNT_TOKEN: user.token,
        BP_DISK: `${o.disk.organization}/${o.disk.name}`,
        BP_REGION: o.region,
        ...(o.branch ? { BP_BRANCH: o.branch } : {}),
      },
    );
    if (mount.exitCode !== 0) throw new Unsupported(`archil mount failed inside the sandbox (exit ${mount.exitCode}): ${mount.stderr.slice(-300)}`);
    try {
      await sh(o, "archil sync", "archil sync <mnt>", `archil sync ${mountPath}`);
      const ck = await sh(
        o,
        "archil checkpoints create",
        "archil checkpoints create <mnt> <name>",
        `archil checkpoints create ${mountPath} "$BP_CKPT"`,
        { BP_CKPT: o.checkpointName },
      );
      if (ck.exitCode !== 0) throw new Error(`archil checkpoints create failed (exit ${ck.exitCode}): ${ck.stderr.slice(-300)}`);
    } finally {
      await o.rec.tryOp(o.step, "archil unmount", "cli-in-sandbox", "archil unmount <mnt>", () =>
        o.sandbox.exec(`archil unmount ${mountPath}`, { timeoutSeconds: 120 }),
      );
    }
  } finally {
    await o.rec.tryOp(o.step, "revoke mount token", "sdk", "disk.removeTokenUser(identifier)", () =>
      o.disk.removeTokenUser(user.identifier!),
    );
  }
  return { checkpointName: o.checkpointName, cliVersion: ver.stdout.trim(), cliWasPreinstalled: preinstalled, devFuse };
}
