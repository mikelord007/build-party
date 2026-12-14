/**
 * Voices for the music engine: a subtractive / gentle-FM tone voice, five soft synthesized drums and a
 * convolver-free reverb (4-line feedback delay network, Householder mixing, damped). Every voice has a
 * hard `stop()` at note end + release + margin, disconnects all of its nodes on `ended`, and is
 * tracked in a `VoiceRegistry` so "stop all" (track change, leave, watchdog) really silences.
 *
 * Note on BiquadFilterNode units: for "lowpass" / "highpass" the Web Audio `Q` is in dB (the peak
 * height at the cutoff), not the linear Q. `Q = 0.5` is a +1.6 dB resonant bump, `Q = BUTTERWORTH`
 * (-3.01 dB, linear 0.707) is maximally flat with no peak. Anything inside a feedback loop must use
 * the flat value: a resonant bump multiplies the loop gain at the cutoff.
 */
import { midiToFreq } from "./theory";
import type { DrumVoice, Patch } from "./types";

/** Caps simultaneous voices (shared by every track player, including during crossfades). */
export class VoicePool {
  private ends: number[] = [];
  peak = 0;
  dropped = 0;
  constructor(readonly cap = 24) {}

  /** prio 2 = lead / bass, 1 = pad, 0 = arp / drums (dropped first). */
  admit(time: number, end: number, prio: 0 | 1 | 2): boolean {
    this.ends = this.ends.filter((e) => e > time);
    const limit = this.cap - (prio === 0 ? 6 : prio === 1 ? 2 : 0);
    if (this.ends.length >= limit) {
      this.dropped++;
      return false;
    }
    this.ends.push(end);
    this.peak = Math.max(this.peak, this.ends.length);
    return true;
  }

  active(time: number): number {
    return this.ends.filter((e) => e > time).length;
  }
}

/** Flat (no resonant peak) lowpass / highpass Q, in the dB units Web Audio uses for those types. */
export const BUTTERWORTH = -3.0103;

interface LiveVoice {
  srcs: AudioScheduledSourceNode[];
  gain: GainNode;
  end: number;
}

/**
 * Every running music voice (sources + their envelope gain). `stopAll` fades them out in ~50 ms and
 * hard-stops the sources, so nothing keeps sounding after a track change, leave or watchdog reset.
 */
export class VoiceRegistry {
  private readonly live = new Set<LiveVoice>();

  add(srcs: AudioScheduledSourceNode[], gain: GainNode, end: number): LiveVoice {
    const v = { srcs, gain, end };
    this.live.add(v);
    return v;
  }

  remove(v: LiveVoice): void {
    this.live.delete(v);
  }

  get size(): number {
    return this.live.size;
  }

  /** Voices still sounding (or scheduled to) at `time`. */
  activeAt(time: number): number {
    let n = 0;
    for (const v of this.live) if (v.end > time) n++;
    return n;
  }

  stopAll(ctx: BaseAudioContext, fade = 0.05): void {
    const t = ctx.currentTime;
    for (const v of this.live) {
      try {
        v.gain.gain.cancelScheduledValues(t);
        v.gain.gain.setValueAtTime(v.gain.gain.value, t);
        v.gain.gain.linearRampToValueAtTime(0, t + fade);
      } catch {
        /* context closed */
      }
      for (const s of v.srcs) {
        try {
          s.stop(t + fade + 0.01);
        } catch {
          /* not started / already stopped */
        }
      }
    }
    this.live.clear();
  }
}

/** Expected end time of a tone (for the voice pool) without creating it. */
export function toneEnd(p: Patch, t: number, dur: number): number {
  const rel = t + Math.max(dur, p.a);
  const relEnd = rel + p.r * 1.7;
  return p.s > 0 ? relEnd : Math.min(relEnd, t + p.a + p.d * 1.7);
}

/** Disconnect every node of a voice once its (last-stopping) source has ended. */
function cleanup(src: AudioScheduledSourceNode, nodes: AudioNode[], reg?: VoiceRegistry, v?: LiveVoice): void {
  src.onended = () => {
    if (reg && v) reg.remove(v);
    for (const n of nodes) {
      try {
        n.disconnect();
      } catch {
        /* already */
      }
    }
  };
}

export function playTone(ctx: BaseAudioContext, dest: AudioNode, p: Patch, midi: number, t: number, dur: number, vel: number, reg?: VoiceRegistry): void {
  const f = midiToFreq(midi);
  const end = toneEnd(p, t, dur);
  const nodes: AudioNode[] = [];
  const g = ctx.createGain();
  const flt = ctx.createBiquadFilter();
  nodes.push(g, flt);
  flt.type = "lowpass";
  flt.Q.value = p.q ?? 0.6;
  const cutoff = Math.min(12000, p.cutoff * (1 + Math.max(0, midi - 60) / 48));
  if (p.filterEnv) {
    flt.frequency.setValueAtTime(Math.min(16000, cutoff * p.filterEnv), t);
    flt.frequency.setTargetAtTime(cutoff, t, (p.fdecay ?? 0.2) / 3);
  } else flt.frequency.value = cutoff;
  const oscs: OscillatorNode[] = [];
  const total = p.osc.reduce((a, l) => a + l[2], 0) || 1;
  p.osc.forEach(([type, ratio, gain], i) => {
    const o = ctx.createOscillator();
    const og = ctx.createGain();
    o.type = type;
    o.frequency.value = f * ratio;
    if (p.detune) o.detune.value = (i % 2 === 0 ? 1 : -1) * (p.detune / 2);
    og.gain.value = gain / total;
    o.connect(og).connect(flt);
    oscs.push(o);
    nodes.push(o, og);
  });
  const extra: OscillatorNode[] = [];
  if (p.fm) {
    const mod = ctx.createOscillator();
    const mg = ctx.createGain();
    mod.frequency.value = f * p.fm.ratio;
    mg.gain.setValueAtTime(f * p.fm.index, t);
    mg.gain.setTargetAtTime(f * p.fm.index * 0.12, t, p.fm.decay / 3);
    mod.connect(mg);
    for (const o of oscs) mg.connect(o.frequency);
    extra.push(mod);
    nodes.push(mod, mg);
  }
  if (p.vibrato && dur > 0.4) {
    const lfo = ctx.createOscillator();
    const lg = ctx.createGain();
    lfo.frequency.value = 5;
    lg.gain.setValueAtTime(0, t);
    lg.gain.linearRampToValueAtTime(0, t + 0.3);
    lg.gain.linearRampToValueAtTime(f * p.vibrato * 0.000578, t + 0.8);
    lfo.connect(lg);
    for (const o of oscs) lg.connect(o.frequency);
    extra.push(lfo);
    nodes.push(lfo, lg);
  }
  const peak = p.level * vel;
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(peak, t + p.a);
  g.gain.setTargetAtTime(p.s > 0 ? peak * p.s : 0, t + p.a, Math.max(0.01, p.d / 3));
  g.gain.setTargetAtTime(0, t + Math.max(dur, p.a), Math.max(0.01, p.r / 3));
  flt.connect(g).connect(dest);
  // Hard stop: at `end` the release is ~-45 dB down (5.1 time constants); pull it to 0 quickly first
  // so the stop is click-free and nothing can be left sounding even if the envelope misbehaves.
  g.gain.setTargetAtTime(0, end, 0.004);
  const srcs = [...oscs, ...extra];
  const stopAt = end + 0.05;
  for (const s of srcs) {
    s.start(t);
    s.stop(stopAt);
  }
  const v = reg?.add(srcs, g, stopAt);
  cleanup(srcs[0] as OscillatorNode, nodes, reg, v);
}

export const DRUM_LEN: Record<DrumVoice, number> = { kick: 0.45, snare: 0.35, hat: 0.15, shaker: 0.2, block: 0.2 };

export function playDrum(ctx: BaseAudioContext, dest: AudioNode, noise: AudioBuffer, v: DrumVoice, t: number, vel: number, reg?: VoiceRegistry): void {
  const nodes: AudioNode[] = [];
  const g = ctx.createGain();
  nodes.push(g);
  g.connect(dest);
  const end = t + DRUM_LEN[v];
  const env = (peak: number, attack: number, tau: number) => {
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(peak * vel, t + attack);
    g.gain.setTargetAtTime(0, t + attack, tau);
  };
  const noiseSrc = (type: BiquadFilterType, freq: number, q: number) => {
    const s = ctx.createBufferSource();
    const f = ctx.createBiquadFilter();
    s.buffer = noise;
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    s.connect(f).connect(g);
    nodes.push(s, f);
    s.start(t, Math.random() * Math.max(0, noise.duration - 1));
    s.stop(end);
    srcs.push(s);
    return s;
  };
  const tone = (type: OscillatorType, freq: number, to?: number) => {
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (to) o.frequency.exponentialRampToValueAtTime(to, t + 0.12);
    o.connect(g);
    nodes.push(o);
    o.start(t);
    o.stop(end);
    srcs.push(o);
    return o;
  };
  const srcs: AudioScheduledSourceNode[] = [];
  let src: AudioScheduledSourceNode;
  switch (v) {
    case "kick":
      env(0.26, 0.004, 0.08);
      src = tone("sine", 140, 45);
      break;
    case "snare": {
      env(0.06, 0.003, 0.05);
      src = noiseSrc("bandpass", 1800, 0.7);
      tone("triangle", 190);
      break;
    }
    case "hat":
      env(0.035, 0.002, 0.02);
      src = noiseSrc("highpass", 6000, 0.7);
      break;
    case "shaker":
      env(0.04, 0.015, 0.03);
      src = noiseSrc("bandpass", 5000, 1.5);
      break;
    case "block":
      env(0.05, 0.002, 0.025);
      src = tone("sine", 1250);
      break;
  }
  const lv = reg?.add(srcs, g, end);
  cleanup(src, nodes, reg, lv);
}

/**
 * Total loop gain of the reverb FDN. The mixing matrix is orthogonal (Householder), so the loop gain
 * at any frequency is `REVERB_FEEDBACK` times the in-loop filters' magnitude, which are flat
 * Butterworth (never above 1). Kept well under 0.7 so the network can never self-oscillate.
 *
 * History: this was 0.8 with the damping low-passes at `Q = 0.5`. For a low-pass that is in dB, a
 * +1.6 dB (x1.2) resonant bump near 2-2.5 kHz, so the loop gain there was about 0.96 in theory and
 * above 1 as rendered by Chrome: an impulse grew ~+11 dB per second at 2063 Hz. Within 7-10 s of
 * music the reverb turned into a growing whistle and then a constant full-scale 2 kHz tone (the
 * "ringing, then a flatline" bug), eventually overflowing to Infinity / NaN.
 */
export const REVERB_FEEDBACK = 0.6;

/** Feedback-delay-network reverb (no convolver, no impulse response files). Stereo out. */
export function createReverb(ctx: BaseAudioContext, feedback = REVERB_FEEDBACK): { input: GainNode; output: AudioNode; nodes: AudioNode[] } {
  const fb = Math.min(0.65, Math.max(0, feedback));
  const nodes: AudioNode[] = [];
  const input = ctx.createGain();
  const pre = ctx.createDelay(0.1);
  pre.delayTime.value = 0.02;
  input.connect(pre);
  const times = [0.0593, 0.0699, 0.0849, 0.0981];
  const N = times.length;
  const delays = times.map((d) => {
    const n = ctx.createDelay(0.2);
    n.delayTime.value = d;
    return n;
  });
  // In-loop damping: flat low-pass (high frequencies die first, no resonant peak) and a DC-blocking
  // high-pass, so neither a whistle nor a DC / sub-bass offset can build up in the loop.
  const damps = delays.map((d) => {
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 3200;
    lp.Q.value = BUTTERWORTH;
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = 40;
    hp.Q.value = BUTTERWORTH;
    d.connect(lp).connect(hp);
    nodes.push(lp);
    return hp;
  });
  delays.forEach((d, i) => {
    const ing = ctx.createGain();
    ing.gain.value = i % 2 === 0 ? 0.5 : -0.5;
    pre.connect(ing).connect(d);
    nodes.push(ing);
  });
  // Householder matrix I - 2/N * 1: diagonal 0.5, off-diagonal -0.5 (orthogonal, so fb < 1 is stable).
  // Each individual path gain is fb / 2 = 0.3.
  for (let i = 0; i < N; i++)
    for (let j = 0; j < N; j++) {
      const m = ctx.createGain();
      m.gain.value = fb * ((i === j ? 1 : 0) - 2 / N);
      (damps[i] as BiquadFilterNode).connect(m).connect(delays[j] as DelayNode);
      nodes.push(m);
    }
  const merger = ctx.createChannelMerger(2);
  damps.forEach((d, i) => {
    const og = ctx.createGain();
    og.gain.value = 0.35;
    d.connect(og).connect(merger, 0, i % 2);
    nodes.push(og);
  });
  nodes.push(input, pre, ...delays, ...damps, merger);
  return { input, output: merger, nodes };
}
