/**
 * Connects the gameplay client to the audio engine: `game.event` sound cues and local cues
 * (footsteps, jump / land, coins, checkpoints, fanfare), countdown beeps from the round summary,
 * continuous voices (kart engine, dragon wing flaps, hoofbeats, wind when high up), ambience from the
 * environment, UI clicks on HUD buttons, and background music (src/audio/music: 20 generative tracks,
 * picked per world entry by mood, percussion layer during rounds, ducked under round start / win cues).
 * Volumes follow the shared settings (mute / effects / ambience) plus the sound settings.
 */
import { effectiveReducedMotion, settingsStore } from "../lib/settings";
import type { GameplayClient } from "../play/client";
import { DYN } from "../play/roomView";
import { lookKind, modelOf } from "../play/mount";
import { Ambience } from "./ambience";
import { AudioEngine, audioCounters } from "./engine";
import { MusicDirector } from "./music/player";
import { moodsFor } from "./music/selection";
import { soundStore } from "./settings";

/** Cues the music ducks under (~6 dB). */
const DUCK = new Set(["go", "fanfare", "finish", "quest-complete"]);

export class GameAudio {
  readonly engine = new AudioEngine();
  private readonly ambience = new Ambience(this.engine);
  readonly music = new MusicDirector(this.engine);
  private musicWaitFrom = 0;
  private readonly offs: (() => void)[] = [];
  private lastCount = -1;
  private flapAt = 0;
  private hoofAt = 0;
  private remoteFlap = new Map<string, number>();
  private waterLevel = 0;
  private waterAt = 0;
  private disposed = false;

  constructor(private readonly client: GameplayClient) {
    const apply = () => {
      const s = settingsStore.get();
      const snd = soundStore.get();
      this.engine.setLevels({ muted: s.muted, volume: snd.volume, effects: s.effects, ambience: snd.ambienceMuted ? 0 : s.ambience, music: snd.musicMuted ? 0 : snd.music, reduceSound: snd.reduceSound, reducedMotion: effectiveReducedMotion(s) });
    };
    apply();
    this.offs.push(settingsStore.subscribe(apply), soundStore.subscribe(apply), this.engine.onUnlock(apply));
    this.offs.push(
      client.onCue((c) => {
        if (c.type === "sound" && DUCK.has(c.name)) this.music.duck(c.name === "fanfare" ? 2.6 : 1.6);
        if (c.type === "sound") this.engine.play(c.name, { position: c.position, volume: c.volume, bus: c.name === "click" || c.name === "select" ? "ui" : "effects" });
        else if (c.type === "step") this.engine.play("step", { surface: c.surface, volume: c.surface === "ice" ? 0.6 : 0.8 });
        else if (c.type === "burst" && c.kind === "checkpoint") void 0;
      }),
    );
    const timer = setInterval(() => this.tick(), 50);
    this.offs.push(() => clearInterval(timer));
    const onClick = (e: MouseEvent) => {
      const el = e.target as Element | null;
      const b = el?.closest?.("button, [role=radio], [role=switch], [role=tab]");
      if (b && b.closest(".hud, .play-layer, .sheet, .dialog")) this.engine.play(b.getAttribute("role") === "switch" || b.getAttribute("aria-pressed") !== null ? "toggle" : "click", { bus: "ui", volume: 0.5 });
    };
    document.addEventListener("click", onClick, true);
    audioCounters.listeners++;
    this.offs.push(() => {
      document.removeEventListener("click", onClick, true);
      audioCounters.listeners--;
    });
    const dbg = window.__bpDebug as unknown as Record<string, unknown> | undefined;
    if (dbg) {
      dbg["audio"] = () => ({ ...audioCounters });
      dbg["sound"] = this;
    }
  }

  private tick(): void {
    if (this.disposed || !this.engine.ready) return;
    const now = performance.now();
    const c = this.client;
    const players = c.session.players;
    const st = players.predictedState;
    const pose = st ? st.position : null;
    const yaw = players.lastInput?.yawDeg ?? 0;
    if (pose) this.engine.setListener([pose[0], pose[1] + 1.6, pose[2]], yaw);
    const ps = c.state.get();
    // Countdown beeps (whole seconds before the start), from the replicated start time.
    if (ps.round.stage === "countdown" && ps.round.startsAt > 0) {
      const left = Math.ceil((ps.round.startsAt - Date.now()) / 1000);
      if (left !== this.lastCount && left > 0 && left <= 10) this.engine.play("tick", { bus: "ui" });
      this.lastCount = left;
    } else this.lastCount = -1;
    // Ridden mount voices.
    const r = ps.riding;
    this.ambience.setEngine(r && r.kind === "vehicle" ? r.speed : null);
    if (r?.kind === "flyer" && r.airborne && now - this.flapAt > 550) {
      const climbing = (players.lastInput?.jump || players.lastInput?.flyUp) ?? false;
      if (climbing || now - this.flapAt > 1400) {
        this.flapAt = now;
        this.engine.play("flap", { volume: climbing ? 0.9 : 0.5 });
      }
    }
    if (r?.kind === "ground" && r.speed > 0.6) {
      const gap = r.speed > 7 ? 180 : 330;
      if (now - this.hoofAt > gap) {
        this.hoofAt = now;
        this.engine.play("hoof", { volume: 0.6 });
      }
    }
    // Other people's dragons flapping nearby.
    const world = c.session.world.ready ? c.session.world.worldState : null;
    if (world && pose) {
      for (const d of c.dynamics.rows()) {
        if (r?.id === d.id || (d.flags & DYN.airborne) === 0 || d.velocity[1] < 0.8) continue;
        if (lookKind(modelOf(world, d.id)) !== "flyer") continue;
        const at = this.remoteFlap.get(d.id) ?? 0;
        if (now - at > 600) {
          this.remoteFlap.set(d.id, now);
          this.engine.play("flap", { position: d.position, volume: 0.8 });
        }
      }
    }
    // Ambience (a few times per second is plenty).
    if (now - this.waterAt > 500) {
      this.waterAt = now;
      const phys = players.physics;
      let w = 0;
      if (phys && pose) {
        for (const [dx, dz] of [[0, 0], [8, 0], [-8, 0], [0, 8], [0, -8], [16, 0], [-16, 0], [0, 16], [0, -16]] as const) if (phys.liquidLevelAt(pose[0] + dx, pose[2] + dz) !== null) w = Math.max(w, Math.abs(dx) + Math.abs(dz) <= 8 ? 1 : 0.5);
      }
      this.waterLevel = w;
      const env = ps.env;
      const we = world?.environment;
      this.ambience.update({ timeOfDay: env?.timeOfDay ?? we?.timeOfDay ?? 12, weather: env?.weather ?? we?.weather.kind ?? "clear", water: this.waterLevel, altitude: r?.kind === "flyer" && r.airborne ? 0.7 : 0 });
    }
    // Music: starts once the world (environment) is known, or after 2 s without it; percussion layer
    // while a round is active.
    const we = world?.environment;
    if (!this.music.started) {
      if (!this.musicWaitFrom) this.musicWaitFrom = now;
      if (we || now - this.musicWaitFrom > 2000) {
        const env = ps.env;
        this.music.start(moodsFor({ theme: we?.theme, timeOfDay: env?.timeOfDay ?? we?.timeOfDay, weather: env?.weather ?? we?.weather.kind }));
      }
    }
    this.music.setIntensity(ps.round.stage === "active");
  }

  debug(): Record<string, unknown> {
    return { ...this.engine.debug(), engineHum: this.ambience.engineOn, music: this.music.debug(), counters: { ...audioCounters } };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const o of this.offs.splice(0)) o();
    this.music.dispose();
    this.ambience.dispose();
    this.engine.dispose();
    const dbg = window.__bpDebug as unknown as Record<string, unknown> | undefined;
    if (dbg && dbg["sound"] === this) dbg["sound"] = undefined;
  }
}
