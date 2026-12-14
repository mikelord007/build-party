/**
 * Small WebAudio engine (spec 10.9). Nothing is created until the first user gesture (browsers
 * require it, and a world must never start making noise on its own); the context is suspended while
 * the tab is hidden and closed on dispose (route exit).
 *
 * Graph: voices -> bus gain (effects / ui / ambience / music) -> master gain -> DC-blocking
 * high-pass 25 Hz -> compressor -> lowpass 6 kHz -> limiter (-6 dBFS threshold, peaks stay under
 * -3 dBFS) -> destination, with an analyser tapped after master for the
 * level meter and tests. Positional voices go through an equal-power PannerNode relative to the
 * listener (the local player, facing the camera yaw).
 */
import { playRecipe, noiseBuffer, type Bus } from "./sounds";

export interface AudioLevels {
  muted: boolean;
  volume: number;
  effects: number;
  ambience: number;
  music: number;
  reduceSound: boolean;
  reducedMotion: boolean;
}

/** Process-wide counters (leak test via `window.__bpDebug.audio()`). */
export const audioCounters = { contexts: 0, created: 0, closed: 0, engines: 0, played: 0, dropped: 0, merged: 0, listeners: 0 };

declare global {
  interface Window {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  }
}

if (typeof window !== "undefined") {
  const dbg = (window.__bpDebug ?? {}) as unknown as Record<string, unknown>;
  if (window.__bpDebug) dbg["audio"] = () => ({ ...audioCounters });
}

const UI_RATE_PER_S = 6;
const MERGE_MS = 60;
/** Sounds that may play while "Reduce sound" is on (essential feedback only). */
const ESSENTIAL = new Set(["error", "tick", "go", "coin", "checkpoint", "finish", "fanfare", "click", "select"]);

export class AudioEngine {
  ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private readonly buses = new Map<Bus, GainNode>();
  private noise: AudioBuffer | null = null;
  private levels: AudioLevels = { muted: false, volume: 0.8, effects: 0.8, ambience: 0.5, music: 0.5, reduceSound: false, reducedMotion: false };
  private listener: { position: [number, number, number]; yawDeg: number } = { position: [0, 0, 0], yawDeg: 0 };
  private readonly recent = new Map<string, number>();
  private uiTimes: number[] = [];
  private readonly offs: (() => void)[] = [];
  private disposed = false;
  private readonly unlockListeners = new Set<() => void>();
  readonly made = { n: 0 };
  /** Per-name play counts (tests spy on cues reaching the graph). */
  readonly playedByName = new Map<string, number>();

  constructor() {
    audioCounters.engines++;
    if (typeof window === "undefined") return;
    const unlock = () => this.unlock();
    for (const type of ["pointerdown", "keydown", "touchstart"] as const) {
      window.addEventListener(type, unlock, { capture: true, passive: true });
      audioCounters.listeners++;
      this.offs.push(() => {
        window.removeEventListener(type, unlock, { capture: true });
        audioCounters.listeners--;
      });
    }
    const vis = () => {
      if (!this.ctx) return;
      if (document.hidden) void this.ctx.suspend().catch(() => undefined);
      else if (!this.levels.muted) void this.ctx.resume().catch(() => undefined);
    };
    document.addEventListener("visibilitychange", vis);
    audioCounters.listeners++;
    this.offs.push(() => {
      document.removeEventListener("visibilitychange", vis);
      audioCounters.listeners--;
    });
  }

  get ready(): boolean {
    return this.ctx !== null;
  }

  /** Called once a user gesture happened; creates the graph. */
  unlock(): void {
    if (this.disposed) return;
    if (this.ctx) {
      if (this.ctx.state === "suspended" && !document.hidden) void this.ctx.resume().catch(() => undefined);
      return;
    }
    const Ctor = window.AudioContext ?? window.webkitAudioContext;
    if (!Ctor) return;
    let ctx: AudioContext;
    try {
      ctx = new Ctor({ latencyHint: "interactive" });
    } catch {
      return;
    }
    this.ctx = ctx;
    audioCounters.contexts++;
    audioCounters.created++;
    const master = ctx.createGain();
    const comp = ctx.createDynamicsCompressor();
    // Gentle glue compressor (soft knee) so the music bed does not pump under every SFX hit.
    comp.threshold.value = -16;
    comp.knee.value = 12;
    comp.ratio.value = 2.5;
    comp.attack.value = 0.01;
    comp.release.value = 0.25;
    // Q of lowpass / highpass is in dB in Web Audio: -3.01 dB = flat Butterworth, no resonant bump.
    const dc = ctx.createBiquadFilter();
    dc.type = "highpass";
    dc.frequency.value = 25;
    dc.Q.value = -3.0103;
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 6000;
    lp.Q.value = -3.0103;
    const limit = ctx.createDynamicsCompressor();
    // The compressor "limiter" has a ~6 ms look-ahead and a 2 ms attack, so it overshoots its
    // threshold on fast transients; -6 keeps true peaks under -3 dBFS.
    limit.threshold.value = -6;
    limit.knee.value = 0;
    limit.ratio.value = 20;
    limit.attack.value = 0.002;
    limit.release.value = 0.1;
    master.connect(dc).connect(comp).connect(lp).connect(limit).connect(ctx.destination);
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    master.connect(an);
    this.master = master;
    this.analyser = an;
    for (const b of ["effects", "ui", "ambience", "music"] as const) {
      const g = ctx.createGain();
      g.connect(master);
      this.buses.set(b, g);
    }
    this.noise = noiseBuffer(ctx);
    this.made.n += 10;
    this.applyLevels();
    for (const l of [...this.unlockListeners]) l();
  }

  onUnlock(fn: () => void): () => void {
    this.unlockListeners.add(fn);
    return () => this.unlockListeners.delete(fn);
  }

  setLevels(l: AudioLevels): void {
    this.levels = l;
    this.applyLevels();
  }

  private applyLevels(): void {
    const c = this.ctx;
    if (!c || !this.master) return;
    const t = c.currentTime;
    const l = this.levels;
    this.master.gain.setTargetAtTime(l.muted ? 0 : l.volume * (l.reduceSound ? 0.6 : 1), t, 0.03);
    this.buses.get("effects")?.gain.setTargetAtTime(l.effects, t, 0.03);
    this.buses.get("ui")?.gain.setTargetAtTime(Math.min(1, l.effects * 0.9 + 0.1), t, 0.03);
    this.buses.get("ambience")?.gain.setTargetAtTime(l.reduceSound ? 0 : l.ambience, t, 0.05);
    this.buses.get("music")?.gain.setTargetAtTime(l.reduceSound ? 0 : l.music, t, 0.05);
  }

  /** Music would be heard (not muted, not zero, not "Reduce sound"); the music director skips voices otherwise. */
  musicAudible(): boolean {
    const l = this.levels;
    return !l.muted && l.volume > 0 && l.music > 0 && !l.reduceSound;
  }

  get muted(): boolean {
    return this.levels.muted;
  }

  bus(b: Bus): GainNode | null {
    return this.buses.get(b) ?? null;
  }

  noiseBuffer(): AudioBuffer | null {
    return this.noise;
  }

  setListener(position: [number, number, number], yawDeg: number): void {
    this.listener = { position, yawDeg };
  }

  /**
   * Play a named sound. `position` makes it positional (panned + distance attenuated relative to
   * the listener); UI sounds are rate limited; identical sounds within 60 ms merge.
   */
  play(name: string, opts: { bus?: Bus; position?: readonly number[] | null; volume?: number; surface?: string } = {}): boolean {
    const c = this.ctx;
    if (!c || !this.noise || this.disposed) return false;
    const bus = opts.bus ?? "effects";
    if (this.levels.reduceSound && !ESSENTIAL.has(name) && bus !== "ui") {
      audioCounters.dropped++;
      return false;
    }
    const now = performance.now();
    const key = `${name}|${opts.surface ?? ""}`;
    const last = this.recent.get(key) ?? -1e9;
    if (now - last < MERGE_MS) {
      audioCounters.merged++;
      return false;
    }
    if (bus === "ui") {
      this.uiTimes = this.uiTimes.filter((x) => now - x < 1000);
      if (this.uiTimes.length >= UI_RATE_PER_S) {
        audioCounters.dropped++;
        return false;
      }
      this.uiTimes.push(now);
    }
    this.recent.set(key, now);
    if (this.recent.size > 64) for (const [k, v] of this.recent) if (now - v > 1000) this.recent.delete(k);
    let vol = opts.volume ?? 1;
    let out: AudioNode = this.buses.get(bus) as GainNode;
    if (opts.position) {
      const p = opts.position;
      const l = this.listener;
      const dx = (p[0] as number) - l.position[0];
      const dy = (p[1] as number) - l.position[1];
      const dz = (p[2] as number) - l.position[2];
      const dist = Math.hypot(dx, dy, dz);
      if (dist > 60) return false;
      vol *= 1 / (1 + Math.max(0, dist - 2) * 0.12);
      // Listener frame: yaw 0 faces +Z; right is +X rotated by yaw.
      const y = (l.yawDeg * Math.PI) / 180;
      const right = dx * Math.cos(y) - dz * Math.sin(y);
      const pan = c.createStereoPanner();
      pan.pan.value = Math.max(-1, Math.min(1, right / Math.max(4, dist)));
      pan.connect(out);
      out = pan;
      this.made.n++;
    }
    playRecipe(name === "step" ? "step" : name, { ctx: c, out, t: c.currentTime + 0.005, vol, calm: this.levels.reducedMotion, noise: this.noise, made: this.made }, { surface: opts.surface });
    audioCounters.played++;
    this.playedByName.set(name, (this.playedByName.get(name) ?? 0) + 1);
    return true;
  }

  /** RMS level after the master gain (0..1) — the meter tests read. */
  level(): number {
    const a = this.analyser;
    if (!a) return 0;
    const buf = new Float32Array(a.fftSize);
    a.getFloatTimeDomainData(buf);
    let s = 0;
    for (let i = 0; i < buf.length; i++) s += (buf[i] as number) * (buf[i] as number);
    return Math.sqrt(s / buf.length);
  }

  debug(): Record<string, unknown> {
    return {
      ready: this.ready,
      state: this.ctx?.state ?? "none",
      muted: this.levels.muted,
      levels: { ...this.levels },
      masterGain: this.master ? this.master.gain.value : null,
      nodes: this.made.n,
      played: Object.fromEntries(this.playedByName),
      level: this.level(),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const o of this.offs.splice(0)) o();
    this.unlockListeners.clear();
    audioCounters.engines--;
    const c = this.ctx;
    this.ctx = null;
    this.master = null;
    this.analyser = null;
    this.buses.clear();
    if (c) {
      audioCounters.contexts--;
      audioCounters.closed++;
      void c.close().catch(() => undefined);
    }
  }
}
