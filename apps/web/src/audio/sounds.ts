/**
 * Synthesised sound bank (spec 10.9): every sound is built from oscillators and noise at play time,
 * no files. Tonal cues use the C major pentatonic so overlapping sounds never clash. Each recipe
 * schedules its nodes on `out` starting at `t` and returns when the last one stops (seconds).
 */

export type Bus = "effects" | "ui" | "ambience" | "music";

export interface Voice {
  ctx: BaseAudioContext;
  out: AudioNode;
  t: number;
  vol: number;
  /** Reduced motion: no pitch sweeps / wobble. */
  calm: boolean;
  noise: AudioBuffer;
  /** Count of nodes created (diagnostics). */
  made: { n: number };
}

const NOTE: Record<string, number> = { C4: 261.63, D4: 293.66, E4: 329.63, G4: 392.0, A4: 440.0, C5: 523.25, D5: 587.33, E5: 659.25, G5: 783.99, A5: 880.0, C6: 1046.5, E6: 1318.5 };

/**
 * Pink-ish noise (Paul Kellet's economy filter), deterministic seed, normalised to RMS 0.35 (as before, so SFX keep their level) with the
 * DC removed. Long (10 s) and loop-safe: the last `fade` seconds are generated past the end and
 * equal-power crossfaded into the head, so a looping source has no click or audible 2 s cycle.
 * (The old 2 s buffer started from a zero filter state and ended mid-waveform: looping it clicked
 * every 2 s, which together with the band-passed wind loop was the "static" in the world.)
 */
export function noiseBuffer(ctx: BaseAudioContext, seconds = 10, fade = 0.5): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * seconds);
  const fl = Math.floor(ctx.sampleRate * fade);
  const warm = 4096;
  const raw = new Float32Array(len + fl + warm);
  let seed = 1234567;
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < raw.length; i++) {
    // Math.imul: a plain `seed * 1103515245` exceeds 2^53, drops low bits, and the generator then
    // falls into a 419-sample cycle after ~16k samples -- the "noise" became a 114.6 Hz buzz
    // (harmonics 229 / 343 Hz) that the wind / water low-passes turned into a steady hum.
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    const w = (seed / 0xffffffff) * 2 - 1;
    b0 = 0.99765 * b0 + w * 0.099046;
    b1 = 0.963 * b1 + w * 0.2965164;
    b2 = 0.57 * b2 + w * 1.0526913;
    raw[i] = b0 + b1 + b2 + w * 0.1848;
  }
  const src = raw.subarray(warm);
  let mean = 0;
  for (let i = 0; i < len; i++) mean += src[i] as number;
  mean /= len;
  const b = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = b.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (src[i] as number) - mean;
  // Seamless loop: blend the tail continuation (samples len..len+fl) into the head.
  for (let i = 0; i < fl; i++) {
    const x = i / fl;
    d[i] = ((src[i] as number) - mean) * Math.sin((x * Math.PI) / 2) + ((src[len + i] as number) - mean) * Math.cos((x * Math.PI) / 2);
  }
  let ss = 0;
  for (let i = 0; i < len; i++) ss += (d[i] as number) ** 2;
  const k = 0.35 / Math.max(1e-9, Math.sqrt(ss / len));
  for (let i = 0; i < len; i++) d[i] = (d[i] as number) * k;
  return b;
}

function env(v: Voice, g: GainNode, t: number, peak: number, attack: number, decay: number): number {
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(Math.max(0.0001, peak * v.vol), t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  return t + attack + decay;
}

function tone(v: Voice, type: OscillatorType, freq: number, t: number, peak: number, attack: number, decay: number, to?: number, dest: AudioNode = v.out): number {
  const o = v.ctx.createOscillator();
  const g = v.ctx.createGain();
  v.made.n += 2;
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  if (to !== undefined && !v.calm) o.frequency.exponentialRampToValueAtTime(Math.max(20, to), t + attack + decay);
  o.connect(g).connect(dest);
  const end = env(v, g, t, peak, attack, decay);
  o.start(t);
  o.stop(end + 0.02);
  return end;
}

function noise(v: Voice, t: number, peak: number, attack: number, decay: number, filter: BiquadFilterType, freq: number, q = 1, sweepTo?: number, dest: AudioNode = v.out): number {
  const s = v.ctx.createBufferSource();
  s.buffer = v.noise;
  const f = v.ctx.createBiquadFilter();
  const g = v.ctx.createGain();
  v.made.n += 3;
  f.type = filter;
  f.frequency.setValueAtTime(freq, t);
  if (sweepTo !== undefined && !v.calm) f.frequency.exponentialRampToValueAtTime(sweepTo, t + attack + decay);
  f.Q.value = q;
  s.connect(f).connect(g).connect(dest);
  const end = env(v, g, t, peak, attack, decay);
  s.start(t, Math.random() * 1.5);
  s.stop(end + 0.02);
  return end;
}

/** FM bell (score, coin). */
function bell(v: Voice, freq: number, t: number, peak: number, decay: number): number {
  const car = v.ctx.createOscillator();
  const mod = v.ctx.createOscillator();
  const mg = v.ctx.createGain();
  const g = v.ctx.createGain();
  v.made.n += 4;
  car.frequency.value = freq;
  mod.frequency.value = freq * 3.5;
  mg.gain.setValueAtTime(freq * 1.2, t);
  mg.gain.exponentialRampToValueAtTime(1, t + decay);
  mod.connect(mg).connect(car.frequency);
  car.connect(g).connect(v.out);
  const end = env(v, g, t, peak, 0.004, decay);
  car.start(t);
  mod.start(t);
  car.stop(end + 0.02);
  mod.stop(end + 0.02);
  return end;
}

function chord(v: Voice, notes: string[], t: number, peak: number, decay: number, type: OscillatorType = "triangle", spread = 0): number {
  let end = t;
  notes.forEach((n, i) => (end = Math.max(end, tone(v, type, NOTE[n] ?? 440, t + i * spread, peak / Math.sqrt(notes.length), 0.01, decay))));
  return end;
}

const STEP_FILTER: Record<string, { type: BiquadFilterType; f: number; q: number; d: number }> = {
  grass: { type: "bandpass", f: 500, q: 0.8, d: 0.07 },
  sand: { type: "bandpass", f: 700, q: 0.6, d: 0.08 },
  stone: { type: "bandpass", f: 1500, q: 1.5, d: 0.05 },
  wood: { type: "bandpass", f: 900, q: 3, d: 0.06 },
  snow: { type: "lowpass", f: 300, q: 0.7, d: 0.12 },
  ice: { type: "highpass", f: 2800, q: 0.7, d: 0.04 },
  water: { type: "lowpass", f: 1200, q: 0.5, d: 0.15 },
};

/** All named sounds the bank can play. Unknown names fall back to a soft blip. */
export const SOUND_NAMES = [
  "click", "select", "toggle", "place", "commit", "error", "tick", "go", "coin", "chest-open", "pickup", "checkpoint", "finish", "fanfare",
  "jump", "land", "step", "flap", "hoof", "splash", "slide", "bridge-raise", "bridge-lower", "chains", "bonk", "boing", "mount", "dismount",
  "power-boost", "power-slick", "power-shield", "plant", "harvest", "quest-complete", "wind-gust",
] as const;

export function playRecipe(name: string, v: Voice, opts: { surface?: string } = {}): number {
  const t = v.t;
  switch (name) {
    case "click":
    case "tap":
      return tone(v, "sine", 880, t, 0.25, 0.002, 0.04);
    case "select":
    case "toggle":
      tone(v, "triangle", NOTE["C5"]!, t, 0.2, 0.004, 0.06);
      return tone(v, "triangle", NOTE["E5"]!, t + 0.06, 0.2, 0.004, 0.08);
    case "place":
    case "commit":
    case "snap":
      tone(v, "sine", NOTE["G4"]!, t, 0.3, 0.002, 0.08);
      return noise(v, t, 0.2, 0.001, 0.05, "bandpass", 1800, 4);
    case "error":
      return tone(v, "square", 233, t, 0.12, 0.005, 0.18, 175, lowpass(v, 1200));
    case "tick":
      tone(v, "sine", NOTE["G4"]!, t, 0.35, 0.001, 0.08);
      return noise(v, t, 0.35, 0.001, 0.06, "bandpass", 800, 12);
    case "go":
      return chord(v, ["C4", "G4", "C5", "E5"], t, 0.6, 0.6);
    case "coin":
      bell(v, NOTE["E6"]!, t, 0.25, 0.35);
      return bell(v, NOTE["A5"]! * 2, t + 0.07, 0.2, 0.45);
    case "chest-open":
      tone(v, "sawtooth", 140, t, 0.08, 0.05, 0.35, 95, lowpass(v, 600));
      bell(v, NOTE["C6"]!, t + 0.3, 0.2, 0.4);
      return bell(v, NOTE["E6"]!, t + 0.38, 0.2, 0.5);
    case "pickup":
      tone(v, "triangle", NOTE["G5"]!, t, 0.2, 0.003, 0.06);
      return tone(v, "triangle", NOTE["C6"]!, t + 0.05, 0.2, 0.003, 0.1);
    case "checkpoint":
      return chord(v, ["C5", "E5", "G5"], t, 0.45, 0.25, "triangle", 0.06);
    case "finish":
      return chord(v, ["C4", "E4", "G4", "C5"], t, 0.55, 0.8, "triangle", 0.09);
    case "fanfare": {
      let end = t;
      (["C4", "E4", "G4", "A4", "C5"] as const).forEach((n, i) => (end = tone(v, "sawtooth", NOTE[n]!, t + i * 0.16, 0.12, 0.02, i === 4 ? 0.6 : 0.16, undefined, lowpass(v, 2200))));
      chord(v, ["C4", "G4", "C5", "E5"], t + 0.64, 0.4, 0.6);
      return end;
    }
    case "jump":
      return tone(v, "sine", 220, t, 0.25, 0.005, 0.085, 440);
    case "land":
      tone(v, "sine", 100, t, 0.4, 0.003, 0.12, 60);
      return noise(v, t, 0.15, 0.002, 0.08, "lowpass", 400);
    case "step": {
      const f = STEP_FILTER[opts.surface ?? "grass"] ?? STEP_FILTER["grass"]!;
      return noise(v, t, 0.18, 0.004, f.d, f.type, f.f, f.q);
    }
    case "slide":
      return noise(v, t, 0.12, 0.03, 0.3, "highpass", 2200, 0.7);
    case "flap":
      return noise(v, t, 0.3, 0.06, 0.22, "lowpass", 600, 0.8, 250);
    case "hoof":
      tone(v, "sine", 160, t, 0.3, 0.002, 0.06, 110);
      return noise(v, t, 0.12, 0.001, 0.03, "bandpass", 1200, 2);
    case "splash":
      return noise(v, t, 0.35, 0.01, 0.45, "lowpass", 1400, 0.6, 400);
    case "bridge-raise":
    case "bridge-lower":
    case "chains": {
      let end = t;
      for (let i = 0; i < 14; i++) end = noise(v, t + i * 0.17 + (i % 3) * 0.02, 0.18, 0.001, 0.05, "bandpass", 2400 + (i % 4) * 300, 8);
      tone(v, "sawtooth", name === "bridge-raise" ? 70 : 90, t, 0.06, 0.3, 2.2, name === "bridge-raise" ? 90 : 60, lowpass(v, 300));
      return end;
    }
    case "bonk":
      return tone(v, "square", 180, t, 0.2, 0.002, 0.12, 90, lowpass(v, 900));
    case "boing":
      return tone(v, "sine", 300, t, 0.3, 0.005, 0.3, 700);
    case "mount":
      noise(v, t, 0.2, 0.05, 0.2, "bandpass", 700, 1, 1400);
      return tone(v, "triangle", NOTE["G4"]!, t + 0.18, 0.2, 0.005, 0.12);
    case "dismount":
      noise(v, t, 0.2, 0.04, 0.2, "bandpass", 1200, 1, 500);
      return tone(v, "sine", 110, t + 0.18, 0.3, 0.003, 0.1, 70);
    case "power-boost":
      return tone(v, "sawtooth", 200, t, 0.15, 0.02, 0.5, 900, lowpass(v, 2400));
    case "power-slick":
      return tone(v, "sine", 500, t, 0.2, 0.02, 0.6, 180);
    case "power-shield":
      bell(v, NOTE["C6"]!, t, 0.2, 0.6);
      return bell(v, NOTE["G5"]!, t + 0.1, 0.15, 0.7);
    case "plant":
      return noise(v, t, 0.2, 0.01, 0.15, "lowpass", 500);
    case "harvest":
      noise(v, t, 0.2, 0.005, 0.1, "bandpass", 900, 2);
      return tone(v, "triangle", NOTE["E5"]!, t + 0.08, 0.2, 0.005, 0.15);
    case "quest-complete":
      return chord(v, ["G4", "C5", "E5", "G5"], t, 0.45, 0.5, "triangle", 0.08);
    case "wind-gust":
      return noise(v, t, 0.15, 0.5, 1.2, "bandpass", 400, 0.8, 900);
    default:
      return tone(v, "sine", NOTE["E5"]!, t, 0.15, 0.003, 0.08);
  }
}

function lowpass(v: Voice, f: number): AudioNode {
  const n = v.ctx.createBiquadFilter();
  v.made.n++;
  n.type = "lowpass";
  n.frequency.value = f;
  n.connect(v.out);
  return n;
}
