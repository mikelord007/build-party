/**
 * Ambience and continuous voices (spec 10.9): a soft, heavily low-passed wind bed that slowly
 * breathes, gentle water lapping only near water, sparse birds by day and sparse cricket chirps at
 * night, and the engine hum of a kart whose pitch follows speed. All levels are deliberately low:
 * ambience sits well under the music.
 *
 * Replaces the old bed that read as "static": a 2 s pink-noise loop (clicking at every loop point)
 * through a 450 Hz band-pass, always on, plus a 4.5 kHz sine chopped by a square LFO for crickets
 * (a continuous buzz, never actually silent between chirps).
 */
import type { AudioEngine } from "./engine";

/** Flat (no resonant bump) Q for lowpass filters; Web Audio gives lowpass Q in dB. */
const FLAT_Q = -3.0103;

export interface AmbienceScene {
  timeOfDay: number;
  weather: string;
  /** 0..1 how close the listener is to open water. */
  water: number;
  /** 0..1 extra wind (flying high, a dragon ride). */
  altitude: number;
}

interface Loop {
  gain: GainNode;
  stop: () => void;
}

const isNight = (h: number) => h < 5.5 || h >= 20.5;
const isDay = (h: number) => h >= 6 && h < 19.5;

export class Ambience {
  private wind: Loop | null = null;
  private water: Loop | null = null;
  private engineHum: { osc: OscillatorNode; sub: OscillatorNode; gain: GainNode; filter: BiquadFilterNode } | null = null;
  private critterTimer: ReturnType<typeof setTimeout> | null = null;
  private scene: AmbienceScene = { timeOfDay: 12, weather: "clear", water: 0, altitude: 0 };
  private disposed = false;

  constructor(private readonly engine: AudioEngine) {}

  /** Looping noise through two cascaded low-passes (24 dB/oct: no hiss), into a gain at 0. */
  private noiseLoop(cutoff: number): { gain: GainNode; f1: BiquadFilterNode; f2: BiquadFilterNode; stop: () => void } | null {
    const c = this.engine.ctx;
    const buf = this.engine.noiseBuffer();
    const bus = this.engine.bus("ambience");
    if (!c || !buf || !bus) return null;
    const s = c.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    const f1 = c.createBiquadFilter();
    const f2 = c.createBiquadFilter();
    for (const f of [f1, f2]) {
      f.type = "lowpass";
      f.frequency.value = cutoff;
      // Q is in dB for a lowpass: 0.5 was a +1.6 dB bump per filter (+3.2 dB cascaded) that made
      // the swept cutoff audible as a faint whistle. Flat Butterworth instead.
      f.Q.value = FLAT_Q;
    }
    const g = c.createGain();
    g.gain.value = 0;
    s.connect(f1).connect(f2).connect(g).connect(bus);
    s.start(c.currentTime, Math.random() * buf.duration);
    const nodes: AudioNode[] = [s, f1, f2, g];
    return {
      gain: g,
      f1,
      f2,
      stop: () => {
        safeStop(s);
        for (const n of nodes) n.disconnect();
      },
    };
  }

  private lfo(freq: number, depth: number, ...targets: AudioParam[]): { stop: () => void } {
    const c = this.engine.ctx as AudioContext;
    const o = c.createOscillator();
    const g = c.createGain();
    o.frequency.value = freq;
    g.gain.value = depth;
    o.connect(g);
    for (const t of targets) g.connect(t);
    o.start();
    return {
      stop: () => {
        safeStop(o);
        o.disconnect();
        g.disconnect();
      },
    };
  }

  private ensureLoops(): void {
    const c = this.engine.ctx;
    if (!c) return;
    if (!this.wind) {
      const w = this.noiseLoop(380);
      if (w) {
        // Two slow, incommensurate LFOs: the cutoff drifts 230..530 Hz and the level breathes.
        const amp = c.createGain();
        amp.gain.value = 0.75;
        w.gain.disconnect();
        w.gain.connect(amp).connect(this.engine.bus("ambience") as GainNode);
        const l1 = this.lfo(0.047, 150, w.f1.frequency, w.f2.frequency);
        const l2 = this.lfo(0.11, 0.25, amp.gain);
        this.wind = { gain: w.gain, stop: () => (w.stop(), l1.stop(), l2.stop(), amp.disconnect()) };
      }
    }
    if (!this.water) {
      const w = this.noiseLoop(320);
      if (w) {
        // Lapping: a slow swell (0.23 Hz) on a low, dark bed.
        const amp = c.createGain();
        amp.gain.value = 0.6;
        w.gain.disconnect();
        w.gain.connect(amp).connect(this.engine.bus("ambience") as GainNode);
        const l1 = this.lfo(0.23, 0.4, amp.gain);
        const l2 = this.lfo(0.07, 120, w.f1.frequency);
        this.water = { gain: w.gain, stop: () => (w.stop(), l1.stop(), l2.stop(), amp.disconnect()) };
      }
    }
  }

  /** Update the ambience for the current scene (cheap; call a few times per second). */
  update(scene: AmbienceScene): void {
    this.scene = scene;
    const c = this.engine.ctx;
    if (!c || this.disposed) return;
    this.ensureLoops();
    const t = c.currentTime;
    const snow = scene.weather === "snow";
    // Noise RMS is 0.35, pink, so most of it survives the 24 dB/oct low-pass. Measured offline
    // (default volumes, after the master chain): wind alone about -48 dBFS, wind + water about
    // -46 dBFS -- a breath, not a hiss, well under the music (about -21 dBFS).
    const windLevel = 0.028 + (snow ? 0.012 : 0) + (scene.weather === "rain" ? 0.012 : 0) + scene.altitude * 0.1;
    this.wind?.gain.gain.setTargetAtTime(windLevel, t, 1.2);
    this.water?.gain.gain.setTargetAtTime(snow ? 0 : 0.035 * scene.water, t, 1.2);
    if (!this.critterTimer) this.scheduleCritters();
  }

  /** Sparse birds (day) / crickets (night), only in clear-ish weather. */
  private scheduleCritters(): void {
    if (this.disposed) return;
    this.critterTimer = setTimeout(
      () => {
        this.critterTimer = null;
        const c = this.engine.ctx;
        const bus = this.engine.bus("ambience");
        const s = this.scene;
        if (!c || !bus || this.disposed) return;
        const calmWeather = s.weather === "clear" || s.weather === "fog";
        if (calmWeather && isDay(s.timeOfDay)) this.bird(c, bus);
        else if (calmWeather && isNight(s.timeOfDay)) this.crickets(c, bus);
        this.scheduleCritters();
      },
      5000 + Math.random() * 9000,
    );
  }

  private bird(c: AudioContext, bus: AudioNode): void {
    const t = c.currentTime + 0.05;
    const n = 2 + Math.floor(Math.random() * 3);
    const base = 2400 + Math.random() * 900;
    for (let i = 0; i < n; i++) {
      const at = t + i * (0.13 + Math.random() * 0.05);
      const o = c.createOscillator();
      const g = c.createGain();
      const f = base * (1 + (i % 2) * 0.12);
      o.frequency.setValueAtTime(f, at);
      o.frequency.exponentialRampToValueAtTime(f * 1.25, at + 0.07);
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(0.012, at + 0.015);
      g.gain.setTargetAtTime(0, at + 0.03, 0.025);
      o.connect(g).connect(bus);
      o.start(at);
      o.stop(at + 0.2);
      o.onended = () => (o.disconnect(), g.disconnect());
    }
  }

  private crickets(c: AudioContext, bus: AudioNode): void {
    const t = c.currentTime + 0.05;
    const groups = 2 + Math.floor(Math.random() * 3);
    const f = 4000 + Math.random() * 400;
    const o = c.createOscillator();
    const g = c.createGain();
    o.frequency.value = f;
    g.gain.setValueAtTime(0, t);
    let end = t;
    for (let k = 0; k < groups; k++) {
      const gs = t + k * 0.45;
      for (let i = 0; i < 3; i++) {
        const p = gs + i * 0.05;
        g.gain.setValueAtTime(0, p);
        g.gain.linearRampToValueAtTime(0.004, p + 0.008);
        g.gain.linearRampToValueAtTime(0, p + 0.035);
        end = p + 0.04;
      }
    }
    o.connect(g).connect(bus);
    o.start(t);
    o.stop(end + 0.05);
    o.onended = () => (o.disconnect(), g.disconnect());
  }

  /** Kart engine: pitch by speed (null = engine off). */
  setEngine(speed: number | null): void {
    const c = this.engine.ctx;
    const bus = this.engine.bus("effects");
    if (!c || !bus) return;
    const t = c.currentTime;
    if (speed === null) {
      if (this.engineHum) {
        const e = this.engineHum;
        e.gain.gain.setTargetAtTime(0, t, 0.08);
        this.engineHum = null;
        setTimeout(() => (safeStop(e.osc), safeStop(e.sub)), 400);
      }
      return;
    }
    if (!this.engineHum) {
      const osc = c.createOscillator();
      osc.type = "sawtooth";
      const sub = c.createOscillator();
      sub.type = "square";
      const filter = c.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.value = 700;
      const gain = c.createGain();
      gain.gain.value = 0;
      osc.connect(filter);
      sub.connect(filter);
      filter.connect(gain).connect(bus);
      osc.start();
      sub.start();
      this.engineHum = { osc, sub, gain, filter };
    }
    const s = Math.min(1, Math.abs(speed) / 20);
    const f = 55 + s * 110;
    this.engineHum.osc.frequency.setTargetAtTime(f, t, 0.08);
    this.engineHum.sub.frequency.setTargetAtTime(f / 2, t, 0.08);
    this.engineHum.filter.frequency.setTargetAtTime(500 + s * 1400, t, 0.1);
    this.engineHum.gain.gain.setTargetAtTime(0.05 + s * 0.07, t, 0.1);
  }

  get engineOn(): boolean {
    return this.engineHum !== null;
  }

  dispose(): void {
    this.disposed = true;
    if (this.critterTimer) clearTimeout(this.critterTimer);
    this.critterTimer = null;
    for (const l of [this.wind, this.water]) l?.stop();
    this.wind = this.water = null;
    if (this.engineHum) {
      safeStop(this.engineHum.osc);
      safeStop(this.engineHum.sub);
      this.engineHum = null;
    }
  }
}

function safeStop(n: AudioScheduledSourceNode): void {
  try {
    n.stop();
  } catch {
    /* already stopped */
  }
}
