/**
 * Music playback. `TrackPlayer` renders one track through its own small bus (parts -> fade -> mix,
 * sends -> shared reverb, a tempo-synced echo). `MusicDirector` owns the shared graph
 * (mix -> duck -> gentle low-pass -> engine "music" bus, plus the FDN reverb), picks tracks, crossfades
 * every ~3-4 minutes or on "Next track", raises intensity (percussion layer) during rounds and ducks
 * under important cues. It uses the engine's single AudioContext; nothing runs before the first user
 * gesture (the engine only has a context after one).
 */
import { createStore } from "../../lib/store";
import { barEvents, barSeconds, swingBeat } from "./compose";
import { LookaheadScheduler, type Timed } from "./scheduler";
import { pickTrack, loadRecent, rememberTrack } from "./selection";
import { BUTTERWORTH, createReverb, DRUM_LEN, playDrum, playTone, toneEnd, VoicePool, VoiceRegistry } from "./synth";
import { rng } from "./theory";
import { TRACKS } from "./tracks";
import type { Mood, NoteEvent, Part, Patch, TrackDef } from "./types";

export interface NowPlaying {
  id: string;
  name: string;
}

/** What the settings sheet shows ("Now playing") and the "Next track" button's target. */
export const nowPlayingStore = createStore<NowPlaying | null>(null);
export const musicControl: { current: { next(): void } | null } = { current: null };

interface Shared {
  ctx: BaseAudioContext;
  noise: AudioBuffer;
  mix: AudioNode;
  reverbIn: AudioNode;
  pool: VoicePool;
  voices: VoiceRegistry;
}

const PRIO: Record<Part, 0 | 1 | 2> = { lead: 2, bass: 2, pad: 1, arp: 0, drum: 0, perc: 0 };
const FADE_LAYER = 3;

export class TrackPlayer {
  readonly out: GainNode;
  private readonly send: GainNode;
  private readonly buses = new Map<Part, GainNode>();
  private readonly owned: AudioNode[] = [];
  private readonly sched: LookaheadScheduler<NoteEvent>;
  private readonly rand: () => number;
  private intensity = false;
  private layerChangedAt = -1e9;
  readonly startedAt: number;
  /** Audio-clock seconds after which the director moves on (3-4 minutes). */
  readonly maxDur: number;
  stopped = false;

  constructor(
    private readonly sh: Shared,
    readonly track: TrackDef,
    startAt: number,
    seed: number,
    intensity: boolean,
  ) {
    const c = sh.ctx;
    this.rand = rng(seed);
    this.startedAt = startAt;
    this.maxDur = 180 + this.rand() * 50;
    this.intensity = intensity;
    this.out = c.createGain();
    this.send = c.createGain();
    this.out.gain.value = 0;
    this.send.gain.value = 0;
    // Per-track trim (measured offline so all tracks sit within ~2 dB of each other).
    const trim = c.createGain();
    trim.gain.value = track.gain ?? 1;
    this.out.connect(trim).connect(sh.mix);
    this.send.connect(sh.reverbIn);
    const spb = 60 / track.bpm;
    // Echo (dotted eighth by default), damped, low feedback. Loop: delay -> flat low-pass (Q in dB:
    // BUTTERWORTH = no resonant peak) -> DC-blocking high-pass -> 0.3: loop gain <= 0.3 everywhere.
    const echo = c.createDelay(2);
    echo.delayTime.value = (track.echoBeats ?? 0.75) * spb;
    const echoLp = c.createBiquadFilter();
    echoLp.type = "lowpass";
    echoLp.frequency.value = 2200;
    echoLp.Q.value = BUTTERWORTH;
    const echoHp = c.createBiquadFilter();
    echoHp.type = "highpass";
    echoHp.frequency.value = 60;
    echoHp.Q.value = BUTTERWORTH;
    const echoFb = c.createGain();
    echoFb.gain.value = 0.3;
    const echoWet = c.createGain();
    echoWet.gain.value = 0.5;
    echo.connect(echoLp).connect(echoHp).connect(echoFb).connect(echo);
    echoHp.connect(echoWet);
    echoWet.connect(this.out);
    echoWet.connect(this.send);
    this.owned.push(this.out, trim, this.send, echo, echoLp, echoHp, echoFb, echoWet);
    const P = track.patches;
    const parts: [Part, Patch | null][] = [["pad", P.pad], ["bass", P.bass], ["lead", P.lead], ["arp", P.arp ?? null], ["drum", null], ["perc", null]];
    for (const [part, patch] of parts) {
      const b = c.createGain();
      b.connect(this.out);
      this.owned.push(b);
      const rv = patch?.reverb ?? (part === "drum" || part === "perc" ? 0.12 : 0);
      if (rv > 0) {
        const s = c.createGain();
        s.gain.value = rv;
        b.connect(s).connect(this.send);
        this.owned.push(s);
      }
      if (patch?.echo) {
        const s = c.createGain();
        s.gain.value = patch.echo;
        b.connect(s).connect(echo);
        this.owned.push(s);
      }
      this.buses.set(part, b);
    }
    this.buses.get("drum")!.gain.value = intensity ? 0 : 1;
    this.buses.get("perc")!.gain.value = intensity ? 1 : 0;
    const bar = barSeconds(track);
    this.sched = new LookaheadScheduler<NoteEvent>(() => c.currentTime, startAt, bar, (n, bs) => this.compose(n, bs));
  }

  private compose(n: number, barStart: number): Timed<NoteEvent>[] {
    const spb = 60 / this.track.bpm;
    const t = this.track;
    const now = this.sh.ctx.currentTime;
    const fading = now - this.layerChangedAt < FADE_LAYER + 0.5;
    const evs = barEvents(t, n, { rand: this.rand, calm: !this.intensity || fading, active: this.intensity || fading });
    return evs.map((ev) => {
      const s0 = swingBeat(ev.beat, t.swing);
      const s1 = swingBeat(ev.beat + ev.dur, t.swing);
      return { time: barStart + s0 * spb, ev: { ...ev, dur: (s1 - s0) * spb } };
    });
  }

  /** Schedule due events; `silent` advances the clock without making voices (music muted). */
  pump(silent: boolean): void {
    if (this.stopped) return;
    const due = this.sched.pump();
    if (silent) return;
    const c = this.sh.ctx;
    const P = this.track.patches;
    for (const { time, ev } of due) {
      const bus = this.buses.get(ev.part);
      if (!bus) continue;
      if (ev.drum) {
        if (!this.sh.pool.admit(time, time + DRUM_LEN[ev.drum], 0)) continue;
        playDrum(c, bus, this.sh.noise, ev.drum, time, ev.vel, this.sh.voices);
        continue;
      }
      const patch = ev.part === "pad" ? P.pad : ev.part === "bass" ? P.bass : ev.part === "lead" ? P.lead : P.arp;
      if (!patch) continue;
      if (!this.sh.pool.admit(time, toneEnd(patch, time, ev.dur), PRIO[ev.part])) continue;
      playTone(c, bus, patch, ev.midi, time, ev.dur, ev.vel, this.sh.voices);
    }
  }

  fade(to: number, seconds: number, at = this.sh.ctx.currentTime): void {
    for (const g of [this.out.gain, this.send.gain]) {
      g.cancelScheduledValues(at);
      g.setValueAtTime(g.value, at);
      g.linearRampToValueAtTime(to, at + seconds);
    }
  }

  setIntensity(on: boolean): void {
    if (on === this.intensity) return;
    this.intensity = on;
    const t = this.sh.ctx.currentTime;
    this.layerChangedAt = t;
    const ramp = (g: AudioParam, to: number) => {
      g.cancelScheduledValues(t);
      g.setValueAtTime(g.value, t);
      g.linearRampToValueAtTime(to, t + FADE_LAYER);
    };
    ramp(this.buses.get("perc")!.gain, on ? 1 : 0);
    ramp(this.buses.get("drum")!.gain, on ? 0 : 1);
  }

  dispose(): void {
    this.stopped = true;
    for (const n of this.owned) {
      try {
        n.disconnect();
      } catch {
        /* already */
      }
    }
    this.owned.length = 0;
  }
}

export interface MusicHost {
  readonly ctx: AudioContext | null;
  bus(b: "music"): GainNode | null;
  noiseBuffer(): AudioBuffer | null;
  /** False when music is muted / at zero: the director keeps time but makes no voices. */
  musicAudible(): boolean;
}

const CROSSFADE = 3.5;
/** How often the watchdog reads the meters (audio-clock seconds). */
const WATCH_EVERY = 0.25;

const rmsOf = (buf: Float32Array): number => {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += (buf[i] as number) * (buf[i] as number);
  return Math.sqrt(s / buf.length);
};

/**
 * Safety net for the music bus. Levels are measured before the engine's music bus gain, where the
 * mix normally averages about -12 dBFS. Trips (and the director fades + rebuilds its graph) when:
 * - a sample is not finite (NaN / Infinity poisons everything downstream),
 * - the mix stays above -3 dBFS RMS for 1 s (runaway growth),
 * - the reverb return alone stays above -9 dBFS RMS for 1 s (feedback ringing),
 * - something stays above -40 dBFS RMS for 2 s while no voice is scheduled (a stuck tone / drone).
 * Pure logic (no Web Audio) so it can be unit tested.
 */
export class MusicWatchdog {
  private loudSince = -1;
  private ringSince = -1;
  private orphanSince = -1;
  trips = 0;
  lastReason = "";

  feed(t: number, mixRms: number, reverbRms: number, voices: number): boolean {
    const since = (cond: boolean, from: number) => (cond ? (from < 0 ? t : from) : -1);
    let reason = "";
    if (!Number.isFinite(mixRms) || !Number.isFinite(reverbRms)) reason = "non-finite";
    this.loudSince = since(mixRms > 0.7, this.loudSince);
    this.ringSince = since(reverbRms > 0.35, this.ringSince);
    this.orphanSince = since(voices === 0 && mixRms > 0.01, this.orphanSince);
    if (!reason && this.loudSince >= 0 && t - this.loudSince >= 1) reason = "runaway level";
    if (!reason && this.ringSince >= 0 && t - this.ringSince >= 1) reason = "reverb ringing";
    if (!reason && this.orphanSince >= 0 && t - this.orphanSince >= 2) reason = "sound without notes";
    if (!reason) return false;
    this.trips++;
    this.lastReason = reason;
    this.loudSince = this.ringSince = this.orphanSince = -1;
    return true;
  }
}

export class MusicDirector {
  private shared: Shared | null = null;
  private graph: AudioNode[] = [];
  private duckGain: GainNode | null = null;
  private safety: GainNode | null = null;
  private meters: { mix: AnalyserNode; reverb: AnalyserNode; buf: Float32Array<ArrayBuffer> } | null = null;
  private cur: TrackPlayer | null = null;
  private leaving: { p: TrackPlayer; until: number }[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private intensity = false;
  private moods: Mood[] = [];
  private disposed = false;
  private rebuilding = false;
  private watchedAt = -1e9;
  private lastTripAt = -1e9;
  /** Set after two watchdog trips within 30 s: the rebuilt graph runs dry (no reverb). */
  private dry = false;
  readonly pool = new VoicePool(24);
  readonly voices = new VoiceRegistry();
  readonly watchdog = new MusicWatchdog();

  constructor(
    private readonly host: MusicHost,
    private readonly tracks: readonly TrackDef[] = TRACKS,
  ) {}

  get started(): boolean {
    return this.shared !== null || this.rebuilding;
  }

  get track(): TrackDef | null {
    return this.cur?.track ?? null;
  }

  setMoods(m: Mood[]): void {
    this.moods = m;
  }

  /** Begin playback (after a gesture: the host has a context). Fades in over 2 s. */
  start(moods: Mood[] = this.moods): boolean {
    if (this.disposed || this.shared) return this.started;
    const c = this.host.ctx;
    const bus = this.host.bus("music");
    const noise = this.host.noiseBuffer();
    if (!c || !bus || !noise) return false;
    this.moods = moods;
    // mix -> DC blocker -> duck -> gentle low-pass -> safety (watchdog fade) -> engine music bus.
    const mix = c.createGain();
    const dc = c.createBiquadFilter();
    dc.type = "highpass";
    dc.frequency.value = 25;
    dc.Q.value = BUTTERWORTH;
    const duck = c.createGain();
    const lp = c.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 5500;
    lp.Q.value = BUTTERWORTH;
    const safety = c.createGain();
    mix.connect(dc).connect(duck).connect(lp).connect(safety).connect(bus);
    const rv = createReverb(c);
    const rvOut = c.createGain();
    rvOut.gain.value = 0.6;
    if (this.dry) rv.input.gain.value = 0;
    rv.output.connect(rvOut).connect(mix);
    const mixMeter = c.createAnalyser();
    const rvMeter = c.createAnalyser();
    mixMeter.fftSize = rvMeter.fftSize = 2048;
    lp.connect(mixMeter);
    rvOut.connect(rvMeter);
    this.meters = { mix: mixMeter, reverb: rvMeter, buf: new Float32Array(2048) };
    this.graph = [mix, dc, duck, lp, safety, rvOut, mixMeter, rvMeter, ...rv.nodes];
    this.duckGain = duck;
    this.safety = safety;
    this.shared = { ctx: c, noise, mix, reverbIn: rv.input, pool: this.pool, voices: this.voices };
    musicControl.current = this;
    this.play(2, 0.1);
    if (!this.timer) this.timer = setInterval(() => this.tick(), 40);
    return true;
  }

  private play(fadeIn: number, delay: number): void {
    const sh = this.shared;
    if (!sh) return;
    const recent = loadRecent();
    if (this.cur) recent.unshift(this.cur.track.id);
    const t = pickTrack(this.tracks, recent, this.moods);
    rememberTrack(t.id);
    const at = sh.ctx.currentTime + delay;
    const p = new TrackPlayer(sh, t, at, (Math.random() * 2 ** 31) | 0, this.intensity);
    p.fade(1, fadeIn, at);
    this.cur = p;
    nowPlayingStore.set({ id: t.id, name: t.name });
  }

  /** Crossfade to another random track. */
  next(): void {
    const sh = this.shared;
    if (!sh || this.disposed) return;
    const old = this.cur;
    if (old) {
      old.fade(0, CROSSFADE);
      this.leaving.push({ p: old, until: sh.ctx.currentTime + CROSSFADE + 0.2 });
    }
    this.play(CROSSFADE, 0.05);
  }

  /** Round active: crossfade in the percussion layer (and out the calm one). */
  setIntensity(on: boolean): void {
    this.intensity = on;
    this.cur?.setIntensity(on);
  }

  /** Duck about 6 dB under an important cue, then recover. */
  duck(hold = 1.6): void {
    const g = this.duckGain;
    const c = this.shared?.ctx;
    if (!g || !c) return;
    const t = c.currentTime;
    g.gain.cancelScheduledValues(t);
    g.gain.setValueAtTime(g.gain.value, t);
    g.gain.linearRampToValueAtTime(0.5, t + 0.08);
    g.gain.setValueAtTime(0.5, t + hold);
    g.gain.linearRampToValueAtTime(1, t + hold + 1.2);
  }

  private tick(): void {
    const sh = this.shared;
    if (!sh || this.disposed) return;
    const now = sh.ctx.currentTime;
    const silent = !this.host.musicAudible();
    this.cur?.pump(silent);
    for (const l of this.leaving) l.p.pump(silent);
    // Leaving players stop scheduling at the end of their fade; release tails then die out.
    const keep: typeof this.leaving = [];
    for (const l of this.leaving) {
      if (now >= l.until) {
        l.p.stopped = true;
        const p = l.p;
        setTimeout(() => p.dispose(), 6000);
      } else keep.push(l);
    }
    this.leaving = keep;
    if (this.cur && now - this.cur.startedAt > this.cur.maxDur) this.next();
    this.watch(now);
  }

  private watch(now: number): void {
    const m = this.meters;
    if (!m || now - this.watchedAt < WATCH_EVERY) return;
    this.watchedAt = now;
    m.mix.getFloatTimeDomainData(m.buf);
    const mixRms = rmsOf(m.buf);
    m.reverb.getFloatTimeDomainData(m.buf);
    const rvRms = rmsOf(m.buf);
    if (this.watchdog.feed(now, mixRms, rvRms, this.voices.activeAt(now))) this.rebuild();
  }

  /** Watchdog reset: fade the music out fast, silence every voice, rebuild the graph, fade back in. */
  private rebuild(): void {
    const c = this.shared?.ctx;
    if (!c || this.rebuilding) return;
    const t = c.currentTime;
    if (t - this.lastTripAt < 30) this.dry = true;
    this.lastTripAt = t;
    console.warn(`[music] watchdog: ${this.watchdog.lastReason}; rebuilding the music graph${this.dry ? " without reverb" : ""}`);
    const g = this.safety?.gain;
    if (g) {
      g.cancelScheduledValues(t);
      g.setValueAtTime(g.value, t);
      g.linearRampToValueAtTime(0, t + 0.08);
    }
    this.voices.stopAll(c, 0.08);
    this.rebuilding = true;
    setTimeout(() => {
      this.rebuilding = false;
      if (this.disposed) return;
      this.teardown();
      this.start(this.moods);
    }, 150);
  }

  debug(): Record<string, unknown> {
    const c = this.shared?.ctx;
    return {
      track: this.cur?.track.name ?? null,
      intensity: this.intensity,
      voices: c ? this.pool.active(c.currentTime) : 0,
      liveVoices: this.voices.size,
      peakVoices: this.pool.peak,
      droppedVoices: this.pool.dropped,
      leaving: this.leaving.length,
      watchdogTrips: this.watchdog.trips,
      watchdogReason: this.watchdog.lastReason || null,
      dry: this.dry,
    };
  }

  /** Stop every voice and drop the shared graph (players, reverb, meters). */
  private teardown(): void {
    const c = this.shared?.ctx;
    if (c) this.voices.stopAll(c);
    this.cur?.dispose();
    for (const l of this.leaving) l.p.dispose();
    this.leaving = [];
    this.cur = null;
    for (const n of this.graph) {
      try {
        n.disconnect();
      } catch {
        /* already */
      }
    }
    this.graph = [];
    this.shared = null;
    this.meters = null;
    this.duckGain = null;
    this.safety = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.teardown();
    if (musicControl.current === this) musicControl.current = null;
    nowPlayingStore.set(null);
  }
}
