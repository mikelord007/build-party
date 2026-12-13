import { beforeAll, describe, expect, it } from "vitest";
import {
  type CharacterState,
  ErrorSmoother,
  InputBuffer,
  PredictedCharacter,
  type SequencedInput,
  SnapshotInterpolator,
  createCharacterState,
  createRng,
  initPhysics,
  stepCharacter,
  type PhysicsWorld,
} from "../src/index.js";
import { DT, addBox, flatWorld, input, settle } from "./physics-helpers.js";

beforeAll(async () => {
  await initPhysics();
});

async function arena(): Promise<PhysicsWorld> {
  const w = await flatWorld();
  addBox(w, "wall", { position: [0, 1.5, 12], half: [6, 1.5, 0.25] });
  addBox(w, "step", { position: [-4, 0.125, 4], half: [2, 0.125, 2] });
  addBox(w, "crate", { position: [5, 0.5, 6], half: [0.5, 0.5, 0.5], yaw: 30 });
  addBox(w, "ice", { position: [0, 0.05, -8], half: [4, 0.05, 4], friction: 0.05 });
  return w;
}

function scriptedInput(tick: number, rng: ReturnType<typeof createRng>) {
  return input({
    move: [rng.range(-1, 1), rng.range(-0.2, 1)],
    yawDeg: (tick * 3) % 360 - 180,
    jump: tick % 23 < 2,
    sprint: tick % 40 > 25,
  });
}

describe("prediction and reconciliation", () => {
  it("input buffer keeps unacknowledged inputs in seq order", () => {
    const b = new InputBuffer<SequencedInput>(4);
    for (let i = 1; i <= 6; i++) b.push({ ...input(), seq: i, dt: DT });
    expect(b.size).toBe(4);
    expect(b.pending().map((x) => x.seq)).toEqual([3, 4, 5, 6]);
    b.acknowledge(4);
    expect(b.pending().map((x) => x.seq)).toEqual([5, 6]);
    expect(() => b.push({ ...input(), seq: 6, dt: DT })).toThrow();
    expect(b.get(5)?.seq).toBe(5);
  });

  it("client replay reproduces the server exactly under latency, and converges after a server correction", async () => {
    const server = await arena();
    const client = await arena();
    const spawn = settle(server, createCharacterState([0, 0, 0]));
    let serverState: CharacterState = spawn;
    let serverSeq = 0;
    const predicted = new PredictedCharacter(client, spawn);
    const upLatency = 4;
    const downLatency = 3;
    const toServer: { at: number; inp: SequencedInput }[] = [];
    const toClient: { at: number; state: CharacterState; seq: number }[] = [];
    const rng = createRng(42);
    const errors: number[] = [];
    let correctionTick = -1;
    for (let tick = 0; tick < 240; tick++) {
      // Client: predict and send.
      client.step();
      if (tick < 200) {
        const sent = predicted.applyInput(scriptedInput(tick, rng), DT);
        toServer.push({ at: tick + upLatency, inp: sent });
      }
      // Server: authoritative step with inputs that have arrived.
      server.step();
      while (toServer.length && (toServer[0] as { at: number }).at <= tick) {
        const { inp } = toServer.shift() as { inp: SequencedInput };
        serverState = stepCharacter(server, serverState, inp, inp.dt);
        serverSeq = inp.seq;
        if (inp.seq === 100) {
          // Server-only correction (knockback the client cannot predict).
          serverState = { ...serverState, velocity: [6, 7, -4], grounded: false };
          correctionTick = tick;
        }
      }
      toClient.push({ at: tick + downLatency, state: serverState, seq: serverSeq });
      // Client: reconcile with snapshots that have arrived.
      while (toClient.length && (toClient[0] as { at: number }).at <= tick) {
        const snap = toClient.shift() as { state: CharacterState; seq: number };
        const r = predicted.reconcile(snap.state, snap.seq);
        errors.push(r.error);
      }
    }
    expect(correctionTick).toBeGreaterThan(0);
    // Exactly one correction is visible (every other snapshot matched the prediction bit-for-bit).
    const nonZero = errors.filter((e) => e > 0);
    expect(nonZero.length).toBe(1);
    expect(nonZero[0]).toBeGreaterThan(0.1);
    // Final client state equals the server's.
    expect(predicted.state).toEqual(serverState);
    expect(predicted.buffer.size).toBe(0);
    // Render smoothing decays the correction offset.
    predicted.renderPosition(1);
    expect(predicted.renderPosition(1)).toEqual(predicted.state.position);
  });

  it("error smoother hides small corrections and snaps large ones", () => {
    const s = new ErrorSmoother(0.1, 4);
    s.add([0.5, 0, 0]);
    expect(s.update(0.1)[0]).toBeCloseTo(0.25, 6);
    expect(s.update(0.1)[0]).toBeCloseTo(0.125, 6);
    s.add([10, 0, 0]);
    expect(s.offset).toEqual([0, 0, 0]);
  });
});

describe("remote snapshot interpolation", () => {
  it("is smooth, takes the shortest yaw path, caps extrapolation and detects teleports", () => {
    const interp = new SnapshotInterpolator({ delay: 0.1, maxExtrapolation: 0.25, teleportDistance: 6 });
    const rng = createRng(7);
    let teleports = 0;
    const posAt = (t: number) => (t < 1 ? 5 * t : 50 + 5 * t);
    for (let k = 0; k <= 30; k++) {
      const t = k * 0.05;
      if (t >= 1 && teleports === 0) teleports = 1;
      // Deliver with jitter / out of order.
      interp.push({ time: t, position: [posAt(t), 0, 0], yaw: 170 + 20 * t, teleports });
      if (rng.bool()) interp.push({ time: t, position: [posAt(t), 0, 0], yaw: 170 + 20 * t, teleports }); // duplicate
    }
    const xs: number[] = [];
    let sawTeleport = false;
    let prevYaw: number | null = null;
    for (let f = 0; f < 90; f++) {
      const now = 0.15 + f / 60;
      const p = interp.sample(now)!;
      if (p.teleported) sawTeleport = true;
      if (!p.teleported && !p.extrapolated && xs.length) {
        const dx = p.position[0] - (xs[xs.length - 1] as number);
        if (dx < 40) expect(dx).toBeLessThan((5 / 60) * 1.5 + 1e-9);
        expect(dx).toBeGreaterThanOrEqual(-1e-9);
      }
      // Never smeared across the teleport gap.
      expect(p.position[0] > 5.2 && p.position[0] < 54.8).toBe(false);
      if (prevYaw !== null) expect(Math.abs(((p.yaw - prevYaw + 540) % 360) - 180)).toBeLessThan(2);
      prevYaw = p.yaw;
      xs.push(p.position[0]);
    }
    expect(sawTeleport).toBe(true);
    // Extrapolation is capped.
    const last = posAt(1.5);
    const far = interp.sample(10)!;
    expect(far.extrapolated).toBe(true);
    expect(far.position[0]).toBeLessThanOrEqual(last + 5 * 0.25 + 1e-6);
  });
});
