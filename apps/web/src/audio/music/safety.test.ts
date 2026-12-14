/**
 * Regression tests for the "ringing, then a flatline tone" bug: the FDN reverb self-oscillated at
 * ~2 kHz (loop gain > 1 through resonant in-loop low-passes) and the shared noise buffer collapsed
 * into a 419-sample cycle (a 114.6 Hz buzz under the wind). Plus the watchdog decision logic.
 */
import { describe, expect, it } from "vitest";
import { noiseBuffer } from "../sounds";
import { MusicWatchdog } from "./player";
import { BUTTERWORTH, createReverb, REVERB_FEEDBACK, VoiceRegistry } from "./synth";

interface FakeNode {
  kind: string;
  type?: string;
  gain: { value: number };
  Q: { value: number };
  frequency: { value: number };
  delayTime: { value: number };
  out: FakeNode[];
  connect(n: FakeNode): FakeNode;
}

function fakeCtx() {
  const all: FakeNode[] = [];
  const mk = (kind: string): FakeNode => {
    const n: FakeNode = {
      kind,
      gain: { value: 1 },
      Q: { value: 1 },
      frequency: { value: 350 },
      delayTime: { value: 0 },
      out: [],
      connect(t: FakeNode) {
        n.out.push(t);
        return t;
      },
    };
    all.push(n);
    return n;
  };
  const ctx = {
    sampleRate: 48000,
    createGain: () => mk("gain"),
    createDelay: () => mk("delay"),
    createBiquadFilter: () => mk("biquad"),
    createChannelMerger: () => mk("merger"),
    createBuffer: (_ch: number, len: number) => {
      const d = new Float32Array(len);
      return { duration: len / 48000, getChannelData: () => d };
    },
  };
  return { ctx: ctx as unknown as BaseAudioContext, all };
}

describe("music safety", () => {
  it("reverb feedback network cannot self-oscillate", () => {
    expect(REVERB_FEEDBACK).toBeLessThan(0.7);
    const { ctx, all } = fakeCtx();
    createReverb(ctx, 5); // even an absurd request is clamped
    const delays = all.filter((n) => n.kind === "delay" && n.delayTime.value > 0.05);
    expect(delays).toHaveLength(4);
    // Every node reachable from a delay line before re-entering a delay line is in the loop.
    for (const d of delays) {
      const seen = new Set<FakeNode>();
      const stack = [...d.out];
      let maxPath = 0;
      while (stack.length) {
        const n = stack.pop() as FakeNode;
        if (seen.has(n) || n.kind === "delay" || n.kind === "merger") continue;
        seen.add(n);
        if (n.kind === "biquad") {
          // Lowpass / highpass Q is in dB: must be flat (no resonant gain above 1).
          expect(n.Q.value).toBeLessThanOrEqual(BUTTERWORTH + 1e-6);
        }
        if (n.kind === "gain" && n.out.some((o) => delays.includes(o))) maxPath = Math.max(maxPath, Math.abs(n.gain.value));
        stack.push(...n.out);
      }
      expect([...seen].some((n) => n.type === "highpass" || n.kind === "biquad")).toBe(true);
      expect(maxPath).toBeGreaterThan(0);
      expect(maxPath).toBeLessThanOrEqual(0.35);
    }
  });

  it("noise buffer is real noise, not a short repeating cycle", () => {
    const { ctx } = fakeCtx();
    const b = noiseBuffer(ctx, 2, 0.1);
    const d = b.getChannelData(0);
    // The old float-overflowing LCG repeated every 419 samples after ~16k samples.
    for (const period of [419, 838, 1000, 4096]) {
      let same = 0;
      for (let i = 30000; i < 31000; i++) if (Math.abs((d[i] as number) - (d[i + period] as number)) < 1e-6) same++;
      expect(same).toBeLessThan(10);
    }
  });

  it("watchdog trips on runaway, ringing, orphan sound and NaN, not on normal music", () => {
    const w = new MusicWatchdog();
    for (let t = 0; t < 10; t += 0.25) expect(w.feed(t, 0.25, 0.08, 12)).toBe(false);
    // Sound with no voices scheduled: tolerated for 2 s (release tails), then a trip.
    for (let t = 10; t < 11.9; t += 0.25) expect(w.feed(t, 0.02, 0.01, 0)).toBe(false);
    let tripped = false;
    for (let t = 12; t < 16 && !tripped; t += 0.25) tripped = w.feed(t, 0.02, 0.01, 0);
    expect(tripped).toBe(true);
    expect(w.lastReason).toBe("sound without notes");
    tripped = false;
    for (let t = 20; t < 22 && !tripped; t += 0.25) tripped = w.feed(t, 0.3, 0.5, 10);
    expect(w.lastReason).toBe("reverb ringing");
    tripped = false;
    for (let t = 30; t < 32 && !tripped; t += 0.25) tripped = w.feed(t, 0.9, 0.1, 10);
    expect(w.lastReason).toBe("runaway level");
    expect(w.feed(40, Number.NaN, 0, 10)).toBe(true);
    expect(w.lastReason).toBe("non-finite");
    expect(w.trips).toBe(4);
  });

  it("voice registry tracks and stops every voice", () => {
    const reg = new VoiceRegistry();
    const stopped: number[] = [];
    const gain = { gain: { value: 0.5, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} } } as unknown as GainNode;
    const src = { stop: (t: number) => stopped.push(t) } as unknown as AudioScheduledSourceNode;
    const v = reg.add([src], gain, 5);
    reg.add([src], gain, 1);
    expect(reg.activeAt(2)).toBe(1);
    reg.remove(v);
    expect(reg.size).toBe(1);
    reg.stopAll({ currentTime: 3 } as BaseAudioContext);
    expect(reg.size).toBe(0);
    expect(stopped).toHaveLength(1);
  });
});
