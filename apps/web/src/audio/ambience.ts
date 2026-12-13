/**
 * Ambience and continuous voices (spec 10.9): wind (pink noise through a slowly swept band-pass),
 * water lapping near the lake, night crickets, sunset birds, and the engine hum of a kart whose
 * pitch follows speed. Loops start lazily, crossfade on changes and stop with the engine.
 */
import type { AudioEngine } from "./engine";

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

export class Ambience {
  private wind: Loop | null = null;
  private water: Loop | null = null;
  private crickets: Loop | null = null;
  private engineHum: { osc: OscillatorNode; sub: OscillatorNode; gain: GainNode; filter: BiquadFilterNode } | null = null;
  private birdTimer: ReturnType<typeof setTimeout> | null = null;
  private scene: AmbienceScene = { timeOfDay: 12, weather: "clear", water: 0, altitude: 0 };

  constructor(private readonly engine: AudioEngine) {}

  private noiseLoop(filter: BiquadFilterType, freq: number, q: number): { gain: GainNode; filter: BiquadFilterNode; stop: () => void } | null {
    const c = this.engine.ctx;
    const buf = this.engine.noiseBuffer();
    const bus = this.engine.bus("ambience");
    if (!c || !buf || !bus) return null;
    const s = c.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    const f = c.createBiquadFilter();
    f.type = filter;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = c.createGain();
    g.gain.value = 0;
    s.connect(f).connect(g).connect(bus);
    s.start();
    return { gain: g, filter: f, stop: () => safeStop(s) };
  }

  private ensureLoops(): void {
    const c = this.engine.ctx;
    if (!c) return;
    if (!this.wind) {
      const w = this.noiseLoop("bandpass", 450, 0.9);
      if (w) {
        // 0.1 Hz sweep 200..800 Hz.
        const lfo = c.createOscillator();
        const depth = c.createGain();
        lfo.frequency.value = 0.1;
        depth.gain.value = 300;
        lfo.connect(depth).connect(w.filter.frequency);
        lfo.start();
        this.wind = { gain: w.gain, stop: () => (w.stop(), safeStop(lfo)) };
      }
    }
    if (!this.water) {
      const w = this.noiseLoop("lowpass", 500, 0.7);
      if (w) {
        const lfo = c.createOscillator();
        const depth = c.createGain();
        lfo.frequency.value = 0.35;
        depth.gain.value = 0.5;
        const amp = c.createGain();
        amp.gain.value = 0.5;
        w.gain.disconnect();
        const bus = this.engine.bus("ambience") as GainNode;
        w.gain.connect(amp).connect(bus);
        lfo.connect(depth).connect(amp.gain);
        lfo.start();
        this.water = { gain: w.gain, stop: () => (w.stop(), safeStop(lfo)) };
      }
    }
    if (!this.crickets) {
      const bus = this.engine.bus("ambience");
      if (bus) {
        const o = c.createOscillator();
        o.frequency.value = 4500;
        const chirp = c.createGain();
        chirp.gain.value = 0;
        const lfo = c.createOscillator();
        lfo.type = "square";
        lfo.frequency.value = 7;
        const depth = c.createGain();
        depth.gain.value = 0.5;
        lfo.connect(depth).connect(chirp.gain);
        const g = c.createGain();
        g.gain.value = 0;
        o.connect(chirp).connect(g).connect(bus);
        o.start();
        lfo.start();
        this.crickets = { gain: g, stop: () => (safeStop(o), safeStop(lfo)) };
      }
    }
  }

  /** Update the ambience for the current scene (cheap; call a few times per second). */
  update(scene: AmbienceScene): void {
    this.scene = scene;
    const c = this.engine.ctx;
    if (!c) return;
    this.ensureLoops();
    const t = c.currentTime;
    const h = scene.timeOfDay;
    const night = h < 5.5 || h > 20.5 ? 1 : 0;
    const sunset = h > 17 && h <= 20.5 ? 1 : 0;
    const snow = scene.weather === "snow";
    const windLevel = (snow ? 0.1 : 0.06) + (scene.weather === "rain" ? 0.05 : 0) + scene.altitude * 0.25;
    this.wind?.gain.gain.setTargetAtTime(windLevel, t, 0.8);
    this.water?.gain.gain.setTargetAtTime(snow ? 0 : 0.12 * scene.water, t, 0.8);
    this.crickets?.gain.gain.setTargetAtTime(night && !snow ? 0.012 : 0, t, 1.5);
    if (sunset && !snow && !this.birdTimer) this.scheduleBird();
  }

  private scheduleBird(): void {
    this.birdTimer = setTimeout(
      () => {
        this.birdTimer = null;
        const c = this.engine.ctx;
        const bus = this.engine.bus("ambience");
        const h = this.scene.timeOfDay;
        if (!c || !bus || !(h > 17 && h <= 20.5) || this.scene.weather === "snow") return;
        const t = c.currentTime;
        const n = 2 + Math.floor(Math.random() * 3);
        for (let i = 0; i < n; i++) {
          const o = c.createOscillator();
          const g = c.createGain();
          const f = 2200 + Math.random() * 1400;
          o.frequency.setValueAtTime(f, t + i * 0.12);
          o.frequency.exponentialRampToValueAtTime(f * 1.4, t + i * 0.12 + 0.08);
          g.gain.setValueAtTime(0.0001, t + i * 0.12);
          g.gain.linearRampToValueAtTime(0.03, t + i * 0.12 + 0.01);
          g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.12 + 0.1);
          o.connect(g).connect(bus);
          o.start(t + i * 0.12);
          o.stop(t + i * 0.12 + 0.12);
        }
        this.scheduleBird();
      },
      3000 + Math.random() * 5000,
    );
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
    if (this.birdTimer) clearTimeout(this.birdTimer);
    this.birdTimer = null;
    for (const l of [this.wind, this.water, this.crickets]) l?.stop();
    this.wind = this.water = this.crickets = null;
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
