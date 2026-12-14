/**
 * Round engine: lobby -> countdown -> active -> results -> (rematch | return to build). Pure,
 * deterministic bookkeeping (no physics, no wall clock): scores, teams, checkpoint progress,
 * claims, win conditions, rankings with deterministic tie-breaks, queued rule changes.
 */
import type { GameRules } from "@buildparty/protocol";
import { fnv1a, FNV_SEED } from "./hash.js";
import type { V3 } from "./host.js";
import type { RoundPhase } from "./schema.js";

export type Phase = RoundPhase;
/** Room-schema phase strings (`RoundSummary.phase`). */
export const ROOM_PHASE: Record<Phase, "idle" | "countdown" | "running" | "ended"> = { lobby: "idle", countdown: "countdown", active: "running", results: "ended" };

/** Fastest plausible average speed between checkpoints (m/s); faster progress is rejected. */
export const MAX_PLAUSIBLE_SPEED = 60;

export interface PlayerProgress {
  id: string;
  score: number;
  /** Tick at which the current score was reached (tie-break: earlier wins). */
  scoreTick: number;
  team: string | null;
  /** Index into the checkpoint sequence of the next checkpoint to cross. */
  next: number;
  lap: number;
  lastCheckpointTick: number;
  lastCheckpoint: string | null;
  finishedTick: number | null;
  rank: number | null;
}

export interface RankedPlayer {
  id: string;
  rank: number;
  score: number;
  team: string | null;
  finished: boolean;
  timeMs: number | null;
  lap: number;
}

export type RoundNotice =
  | { kind: "phase"; phase: Phase; roundId: string }
  | { kind: "finish"; userId: string; rank: number; timeMs: number }
  | { kind: "checkpoint"; userId: string; index: number; lap: number; entityId: string }
  | { kind: "score"; userId: string; delta: number; score: number; team: string | null; teamScore: number | null }
  | { kind: "ended"; reason: "time" | "win" | "finished" | "manual"; winner: string | null };

export interface CheckpointReg {
  entityId: string;
  index: number;
  finish: boolean;
  position: V3;
}

/** Rule fields whose change would invalidate a running round (queued for the next round). */
const UNSAFE_RULE_FIELDS = ["mode", "teams", "spawnPoints", "objectives", "scoring", "winCondition", "roundDurationSec", "collectibles", "checkpointOrder", "laps"] as const;

export function rulesChangeIsSafe(a: GameRules, b: GameRules): boolean {
  return UNSAFE_RULE_FIELDS.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
}

export class RoundEngine {
  phase: Phase = "lobby";
  roundId: string | null = null;
  roundNo = 0;
  startTick = 0;
  activeTick = 0;
  endTick: number | null = null;
  endedTick: number | null = null;
  winner: string | null = null;
  /** Why the last round ended (null while none ended). */
  endReason: "time" | "win" | "finished" | "manual" | null = null;
  results: RankedPlayer[] = [];
  /** Rules in force for the current / next round. */
  rules: GameRules;
  /** Rule change received during an active round, applied at the next start. */
  queuedRules: GameRules | null = null;
  readonly progress = new Map<string, PlayerProgress>();
  readonly teamScores = new Map<string, number>();
  private readonly order: string[] = [];
  private readonly claims = new Set<string>();
  private readonly checkpoints = new Map<string, CheckpointReg>();
  private notices: RoundNotice[] = [];
  private finishedCount = 0;
  /**
   * Activation hold: the round stays in "countdown" until {@link release} (players are placed
   * first), so nothing round-scoped (proximity checkpoints, `when: round` rules) can fire while
   * players still stand where the previous round / build mode left them.
   */
  private held = false;
  /** Players who finished since the last settle (ranked together, see {@link settle}). */
  private pendingFinish: string[] = [];
  /** A firstToScore threshold was reached since the last settle. */
  private winCheck = false;
  /** Tick each team score was last changed (team tie-break: earlier wins). */
  private readonly teamScoreTick = new Map<string, number>();

  constructor(
    rules: GameRules,
    readonly tickHz: number,
    private readonly seed: number,
  ) {
    this.rules = rules;
  }

  get running(): boolean {
    return this.phase === "countdown" || this.phase === "active";
  }

  drainNotices(): RoundNotice[] {
    const n = this.notices;
    this.notices = [];
    return n;
  }

  // ---- players ----
  addPlayer(id: string): void {
    if (!this.order.includes(id)) this.order.push(id);
    if (!this.progress.has(id)) this.progress.set(id, this.freshProgress(id));
  }
  removePlayer(id: string): void {
    const i = this.order.indexOf(id);
    if (i >= 0 && !this.running) this.order.splice(i, 1);
  }
  playerOrder(): readonly string[] {
    return this.order;
  }
  private freshProgress(id: string): PlayerProgress {
    const old = this.progress.get(id);
    return { id, score: 0, scoreTick: 0, team: old?.team ?? null, next: 0, lap: 0, lastCheckpointTick: 0, lastCheckpoint: null, finishedTick: null, rank: null };
  }
  setTeam(id: string, team: string | null): void {
    this.addPlayer(id);
    (this.progress.get(id) as PlayerProgress).team = team;
  }
  teamOf(id: string): string | null {
    return this.progress.get(id)?.team ?? null;
  }
  scoreOf(id: string): number {
    return this.progress.get(id)?.score ?? 0;
  }

  // ---- rules ----
  /** Apply a rules change: safe changes apply at once; unsafe ones during a round are queued (or force a restart). */
  updateRules(next: GameRules): "applied" | "queued" | "unchanged" {
    if (JSON.stringify(next) === JSON.stringify(this.queuedRules ?? this.rules)) return "unchanged";
    if (this.running && !rulesChangeIsSafe(this.rules, next)) {
      this.queuedRules = next;
      return "queued";
    }
    // Safe fields apply now; an earlier queued unsafe change stays queued with the safe fields merged.
    if (this.queuedRules) this.queuedRules = next;
    else this.rules = next;
    if (this.queuedRules && !this.running) {
      this.rules = this.queuedRules;
      this.queuedRules = null;
    }
    return "applied";
  }

  // ---- checkpoints ----
  registerCheckpoint(reg: CheckpointReg): void {
    this.checkpoints.set(reg.entityId, reg);
  }
  unregisterCheckpoint(entityId: string): void {
    this.checkpoints.delete(entityId);
  }
  /** Entity ids with a registered checkpoint. */
  checkpointIds(): string[] {
    return [...this.checkpoints.keys()];
  }
  /** Ordered checkpoint ids and whether the course is a loop (crossing the last = lap). */
  sequence(): { ids: string[]; loop: boolean } {
    const order = this.rules.checkpointOrder.filter((id) => this.checkpoints.has(id));
    if (order.length) {
      const first = this.checkpoints.get(order[0] as string);
      const loop = this.rules.laps > 1 || (first?.finish === true && first.index === 0);
      return { ids: loop && first?.finish ? [...order.slice(1), order[0] as string] : order, loop };
    }
    const regs = [...this.checkpoints.values()].sort((a, b) => a.index - b.index || (a.entityId < b.entityId ? -1 : 1));
    const line = regs.find((r) => r.finish && r.index === 0);
    if (line) return { ids: [...regs.filter((r) => r !== line && !r.finish).map((r) => r.entityId), line.entityId], loop: true };
    const fin = regs.filter((r) => r.finish);
    return { ids: [...regs.filter((r) => !r.finish).map((r) => r.entityId), ...fin.slice(0, 1).map((r) => r.entityId)], loop: false };
  }
  checkpointReg(id: string): CheckpointReg | undefined {
    return this.checkpoints.get(id);
  }
  /** Last valid checkpoint of a player (respawn point). */
  lastCheckpointOf(id: string): string | null {
    return this.progress.get(id)?.lastCheckpoint ?? null;
  }

  /** A player crossed / reached a checkpoint entity. Validates order and plausibility. */
  checkpoint(userId: string, entityId: string, tick: number): { ok: true; ignored: boolean; finished: boolean } | { ok: false; reason: "noRound" | "wrongOrder" | "tooFast" } {
    if (this.phase !== "active") return { ok: false, reason: "noRound" };
    const p = this.progress.get(userId);
    if (!p || p.finishedTick !== null) return { ok: true, ignored: true, finished: p?.finishedTick !== null };
    const { ids, loop } = this.sequence();
    if (!ids.length) return { ok: true, ignored: true, finished: false };
    const expected = ids[p.next];
    if (entityId !== expected) {
      // Re-entering the gate just crossed, or crossing the start line at the race start: ignore.
      if (p.lastCheckpoint === entityId) return { ok: true, ignored: true, finished: false };
      if (loop && p.lap === 0 && p.next === 0 && entityId === ids[ids.length - 1]) return { ok: true, ignored: true, finished: false };
      return { ok: false, reason: "wrongOrder" };
    }
    const reg = this.checkpoints.get(entityId) as CheckpointReg;
    if (p.lastCheckpoint) {
      const prev = this.checkpoints.get(p.lastCheckpoint);
      if (prev) {
        const d = Math.hypot(reg.position[0] - prev.position[0], reg.position[1] - prev.position[1], reg.position[2] - prev.position[2]);
        const minTicks = Math.floor((d / MAX_PLAUSIBLE_SPEED) * this.tickHz);
        if (tick - p.lastCheckpointTick < minTicks) return { ok: false, reason: "tooFast" };
      }
    }
    p.next++;
    p.lastCheckpoint = entityId;
    p.lastCheckpointTick = tick;
    let finished = false;
    if (p.next >= ids.length) {
      if (loop) {
        p.lap++;
        p.next = 0;
        if (p.lap >= this.rules.laps) finished = true;
      } else finished = true;
    }
    this.notices.push({ kind: "checkpoint", userId, index: reg.index, lap: p.lap, entityId });
    if (this.rules.scoring.perCheckpoint > 0) this.addScore(userId, this.rules.scoring.perCheckpoint, tick);
    if (finished) this.finish(userId, tick);
    return { ok: true, ignored: false, finished };
  }

  /**
   * Record a finish. Ranks are assigned when the tick settles ({@link settle}), so players who
   * finish in the same tick are ranked by the documented tie-break ({@link ranking}), never by
   * the order the server happened to process their triggers / messages in.
   */
  finish(userId: string, tick: number): boolean {
    if (this.phase !== "active") return false;
    const p = this.progress.get(userId);
    if (!p || p.finishedTick !== null) return false;
    p.finishedTick = tick;
    this.pendingFinish.push(userId);
    return true;
  }

  private flushFinishers(): void {
    if (!this.pendingFinish.length) return;
    const ids = new Set(this.pendingFinish);
    this.pendingFinish = [];
    const pos = (id: string) => this.order.indexOf(id);
    const ps = [...ids].map((id) => this.progress.get(id) as PlayerProgress).filter(Boolean);
    ps.sort((a, b) => this.compare(a, b, true, pos));
    for (const p of ps) {
      p.rank = ++this.finishedCount;
      this.notices.push({ kind: "finish", userId: p.id, rank: p.rank, timeMs: this.elapsedMs(p.finishedTick as number) });
    }
  }

  /**
   * End-of-tick settlement (called by {@link tick}): ranks this tick's finishers, then resolves a
   * firstToScore win. When several players / teams reach the target in the same tick the winner
   * is the first by the ranking tie-break: higher score, then earliest tick the score was reached,
   * then join order (teams: higher score, earliest tick, then `rules.teams` order).
   */
  settle(tick: number): void {
    if (this.phase !== "active") {
      this.winCheck = false;
      return;
    }
    this.flushFinishers();
    if (this.rules.winCondition.kind === "firstToFinish" && this.finishedCount >= this.order.length && this.order.length > 0) {
      this.end(tick, "finished");
      return;
    }
    const wc = this.rules.winCondition;
    if (!this.winCheck || wc.kind !== "firstToScore") return;
    this.winCheck = false;
    const teamMode = this.rules.teams.length > 0;
    const pos = (id: string) => this.order.indexOf(id);
    const players = this.order
      .map((id) => this.progress.get(id) as PlayerProgress)
      .filter((p) => p && !(teamMode && p.team) && p.score >= wc.score)
      .sort((a, b) => this.compare(a, b, false, pos));
    const teamIx = (id: string) => this.rules.teams.findIndex((t) => t.id === id);
    const teams = teamMode
      ? [...this.teamScores]
          .filter(([, s]) => s >= wc.score)
          .sort((a, b) => b[1] - a[1] || (this.teamScoreTick.get(a[0]) ?? 0) - (this.teamScoreTick.get(b[0]) ?? 0) || teamIx(a[0]) - teamIx(b[0]))
      : [];
    const winner = teams[0]?.[0] ?? players[0]?.id ?? null;
    if (winner === null) return;
    this.winner = winner;
    this.end(tick, "win");
  }

  elapsedMs(tick: number): number {
    return Math.round(((tick - this.activeTick) / this.tickHz) * 1000);
  }

  // ---- claims ----
  /** Claim a collectible: personal = once per player per round, contested = once per round. */
  claim(entityId: string, userId: string, policy: "personal" | "contested"): boolean {
    const key = policy === "personal" ? `${entityId}|${userId}` : entityId;
    if (this.claims.has(key)) return false;
    this.claims.add(key);
    return true;
  }
  isClaimed(entityId: string, userId: string | null): boolean {
    return this.claims.has(entityId) || (userId !== null && this.claims.has(`${entityId}|${userId}`));
  }
  claimsOf(userId: string): string[] {
    const out: string[] = [];
    for (const k of this.claims) {
      const i = k.indexOf("|");
      if (i < 0) continue;
      if (k.slice(i + 1) === userId) out.push(k.slice(0, i));
    }
    return out.sort();
  }

  // ---- scores ----
  addScore(userId: string, delta: number, tick: number): number {
    this.addPlayer(userId);
    const p = this.progress.get(userId) as PlayerProgress;
    if (!Number.isFinite(delta)) return p.score;
    delta = Math.round(Math.max(-1e6, Math.min(1e6, delta)));
    if (delta === 0) return p.score;
    p.score += delta;
    p.scoreTick = tick;
    let teamScore: number | null = null;
    if (p.team) {
      teamScore = (this.teamScores.get(p.team) ?? 0) + delta;
      this.teamScores.set(p.team, teamScore);
      this.teamScoreTick.set(p.team, tick);
    }
    this.notices.push({ kind: "score", userId, delta, score: p.score, team: p.team, teamScore });
    const wc = this.rules.winCondition;
    if (this.phase === "active" && wc.kind === "firstToScore") {
      const s = p.team && this.rules.teams.length ? (teamScore as number) : p.score;
      // Resolved when the tick settles, so same-tick scorers are compared fairly.
      if (s >= wc.score) this.winCheck = true;
    }
    return p.score;
  }

  // ---- lifecycle ----
  /**
   * Start a round. `hold`: stay in "countdown" (even with a zero countdown) until {@link release};
   * used when players can only be placed on the next tick.
   */
  start(tick: number, countdownSec: number, o: { hold?: boolean } = {}): { ok: true; roundId: string } | { ok: false; reason: "alreadyRunning" } {
    if (this.running) return { ok: false, reason: "alreadyRunning" };
    if (this.queuedRules) {
      this.rules = this.queuedRules;
      this.queuedRules = null;
    }
    this.roundNo++;
    this.roundId = `round_${fnv1a(FNV_SEED, `${this.seed}:${this.roundNo}:${tick}`).toString(16).padStart(8, "0")}${fnv1a(FNV_SEED, `${this.roundNo}:${this.seed}`).toString(16).padStart(8, "0")}`;
    for (const id of this.order) this.progress.set(id, this.freshProgress(id));
    for (const id of [...this.progress.keys()]) if (!this.order.includes(id)) this.progress.delete(id);
    this.teamScores.clear();
    this.teamScoreTick.clear();
    for (const t of this.rules.teams) this.teamScores.set(t.id, 0);
    this.claims.clear();
    this.finishedCount = 0;
    this.pendingFinish = [];
    this.winCheck = false;
    this.winner = null;
    this.results = [];
    this.endedTick = null;
    this.startTick = tick;
    const cd = Math.max(0, Math.round(countdownSec * this.tickHz));
    this.activeTick = tick + cd;
    this.endTick = this.rules.roundDurationSec !== null ? this.activeTick + this.rules.roundDurationSec * this.tickHz : null;
    this.held = o.hold === true;
    this.phase = cd > 0 || this.held ? "countdown" : "active";
    this.notices.push({ kind: "phase", phase: this.phase, roundId: this.roundId });
    return { ok: true, roundId: this.roundId };
  }

  /** Is activation held (round started, players not placed yet)? */
  get isHeld(): boolean {
    return this.held && this.phase === "countdown";
  }

  /** Players are placed: a held round may become active (at the next {@link tick}). */
  release(): void {
    this.held = false;
  }

  tick(tick: number): void {
    this.settle(tick);
    if (this.phase === "countdown" && !this.held && tick >= this.activeTick) {
      // Activation was held past the planned tick: the round's clock starts now.
      const late = tick - this.activeTick;
      if (late > 0) {
        this.activeTick = tick;
        if (this.endTick !== null) this.endTick += late;
      }
      this.phase = "active";
      this.notices.push({ kind: "phase", phase: "active", roundId: this.roundId as string });
    }
    if (this.phase === "active" && this.endTick !== null && tick >= this.endTick) this.end(tick, "time");
  }

  remainingMs(tick: number): number {
    if (this.phase === "countdown") return Math.max(0, Math.round(((this.activeTick - tick) / this.tickHz) * 1000));
    if (this.phase === "active" && this.endTick !== null) return Math.max(0, Math.round(((this.endTick - tick) / this.tickHz) * 1000));
    return -1;
  }

  end(tick: number, reason: "time" | "win" | "finished" | "manual"): boolean {
    if (!this.running) return false;
    // Finishers of this tick get their ranks first; a pending score win is decided by the caller.
    if (this.phase === "active") this.flushFinishers();
    this.pendingFinish = [];
    this.winCheck = false;
    this.held = false;
    this.phase = "results";
    this.endedTick = tick;
    this.endReason = reason;
    this.results = this.ranking(tick);
    if (!this.winner) {
      const top = this.results[0];
      if (top && (top.score > 0 || top.finished)) this.winner = top.id;
    }
    this.notices.push({ kind: "ended", reason, winner: this.winner });
    this.notices.push({ kind: "phase", phase: "results", roundId: this.roundId as string });
    return true;
  }

  /** Leave results (or abort a round) back to the lobby / build mode, clearing round state. */
  returnToLobby(): void {
    const wasRound = this.roundId;
    this.phase = "lobby";
    this.claims.clear();
    for (const id of this.order) this.progress.set(id, this.freshProgress(id));
    this.teamScores.clear();
    this.teamScoreTick.clear();
    this.pendingFinish = [];
    this.winCheck = false;
    this.held = false;
    this.endTick = null;
    if (this.queuedRules) {
      this.rules = this.queuedRules;
      this.queuedRules = null;
    }
    if (wasRound) this.notices.push({ kind: "phase", phase: "lobby", roundId: wasRound });
  }

  /** The ranking comparator (see {@link ranking}). */
  private compare(a: PlayerProgress, b: PlayerProgress, race: boolean, pos: (id: string) => number): number {
    if (race) {
      const n = Math.max(1, this.sequence().ids.length);
      const fa = a.finishedTick ?? Infinity;
      const fb = b.finishedTick ?? Infinity;
      if (fa !== fb) return fa - fb;
      const pa = a.lap * n + a.next;
      const pb = b.lap * n + b.next;
      if (pa !== pb) return pb - pa;
      if (a.lastCheckpointTick !== b.lastCheckpointTick) return a.lastCheckpointTick - b.lastCheckpointTick;
    }
    if (a.score !== b.score) return b.score - a.score;
    if (a.scoreTick !== b.scoreTick) return a.scoreTick - b.scoreTick;
    return pos(a.id) - pos(b.id);
  }

  /**
   * Ranking with deterministic tie-breaks. Race-like (anyone finished or firstToFinish): finished
   * players by finish tick, then by progress (laps, checkpoints) and earliest last checkpoint.
   * Otherwise: score desc, then earliest tick the score was reached, then stable join order.
   */
  ranking(tick: number): RankedPlayer[] {
    const ps = this.order.map((id) => this.progress.get(id) as PlayerProgress).filter(Boolean);
    const pos = (id: string) => this.order.indexOf(id);
    const race = this.rules.winCondition.kind === "firstToFinish" || ps.some((p) => p.finishedTick !== null);
    ps.sort((a, b) => this.compare(a, b, race, pos));
    return ps.map((p, i) => ({
      id: p.id,
      rank: i + 1,
      score: p.score,
      team: p.team,
      finished: p.finishedTick !== null,
      timeMs: p.finishedTick !== null ? this.elapsedMs(p.finishedTick) : null,
      lap: p.lap,
    }));
    void tick;
  }
}
