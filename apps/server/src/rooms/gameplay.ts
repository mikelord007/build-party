import type { GameMode, PlayerInteract, WorldState } from "@buildparty/protocol";
import { randomBytes } from "node:crypto";

/**
 * Seam between the room and game logic (rounds, scoring, interactions, behaviours). The room owns
 * identity, physics and replication; a GameplayHost owns the rules. Only the stub below ships here:
 * rounds can be started/ended and scores are kept in room state so late joiners see the same round,
 * but no mode has win conditions yet. A gameplay package can replace it without touching the room.
 */
export interface GameplayRoomApi {
  now(): number;
  broadcast(type: "round.start" | "round.end" | "round.state", payload: unknown): void;
  setRound(summary: { roundId: string; phase: "idle" | "countdown" | "running" | "ended"; mode: string; remainingMs: number; scores: Map<string, { kind: "user" | "team"; score: number }> }): void;
  playerIds(): string[];
}

export interface GameplayHost {
  /** Called once per simulation tick after physics and characters. */
  tick(dtSec: number, state: WorldState): void;
  /** Triggers entered / left this tick (from TriggerTracker). */
  onTrigger(ev: { type: "enter" | "leave"; subjectId: string; triggerId: string }): void;
  /** A validated, in-reach interaction request. Returns whether it did anything. */
  onInteract(userId: string, msg: PlayerInteract, state: WorldState): boolean;
  startRound(byUserId: string, req: { mode?: GameMode | undefined; countdownSec?: number | undefined }, state: WorldState): { ok: boolean; reason?: string };
  endRound(byUserId: string): { ok: boolean; reason?: string };
  /** Player left for good (not a reconnect grace). */
  onPlayerRemoved(userId: string): void;
}

export class StubGameplay implements GameplayHost {
  private round: { roundId: string; mode: string; phase: "countdown" | "running" | "ended"; startsAt: number; endsAt: number | null } | null = null;
  private scores = new Map<string, { kind: "user" | "team"; score: number }>();
  private lastPublish = 0;

  constructor(private readonly api: GameplayRoomApi) {}

  tick(_dt: number, _state: WorldState): void {
    const r = this.round;
    if (!r) return;
    const now = this.api.now();
    if (r.phase === "countdown" && now >= r.startsAt) r.phase = "running";
    if (r.phase === "running" && r.endsAt !== null && now >= r.endsAt) {
      this.finish("timeUp");
      return;
    }
    if (now - this.lastPublish >= 250) this.publish();
  }

  onTrigger(): void {
    /* no trigger rules in the stub */
  }

  onInteract(): boolean {
    return false;
  }

  startRound(_by: string, req: { mode?: GameMode | undefined; countdownSec?: number | undefined }, state: WorldState): { ok: boolean; reason?: string } {
    if (this.round && this.round.phase !== "ended") return { ok: false, reason: "a round is already running" };
    const now = this.api.now();
    const mode = req.mode ?? state.rules.mode;
    const durationSec = state.rules.roundDurationSec ?? null;
    const startsAt = now + (req.countdownSec ?? 3) * 1000;
    this.round = { roundId: `round_${randomBytes(10).toString("hex")}`, mode, phase: (req.countdownSec ?? 3) > 0 ? "countdown" : "running", startsAt, endsAt: durationSec ? startsAt + durationSec * 1000 : null };
    this.scores = new Map(this.api.playerIds().map((id) => [id, { kind: "user" as const, score: 0 }]));
    this.api.broadcast("round.start", { roundId: this.round.roundId, mode, startsAt, durationSec, teams: [] });
    this.publish();
    return { ok: true };
  }

  endRound(): { ok: boolean; reason?: string } {
    if (!this.round || this.round.phase === "ended") return { ok: false, reason: "no round is running" };
    this.finish("host");
    return { ok: true };
  }

  onPlayerRemoved(userId: string): void {
    this.scores.delete(userId);
  }

  private finish(reason: "timeUp" | "host"): void {
    const r = this.round;
    if (!r) return;
    r.phase = "ended";
    const ranked = [...this.scores.entries()].sort((a, b) => b[1].score - a[1].score);
    this.api.broadcast("round.end", {
      roundId: r.roundId,
      endedAt: this.api.now(),
      reason,
      results: ranked.map(([id, s], i) => ({ id, kind: s.kind, score: s.score, rank: i + 1 })),
    });
    this.publish();
  }

  private publish(): void {
    const r = this.round;
    this.lastPublish = this.api.now();
    if (!r) return;
    const remainingMs = r.endsAt === null ? -1 : Math.max(0, Math.round(r.endsAt - this.api.now()));
    this.api.setRound({ roundId: r.roundId, phase: r.phase, mode: r.mode, remainingMs, scores: this.scores });
  }
}
