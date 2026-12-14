/**
 * A live shared world: one RoomConnection plus the networked World / Players sources, presence,
 * team chat, role and connection status. `start()` resolves once the first snapshot (and its
 * dependencies) is in, so the renderer is created against real state.
 *
 * Every Colyseus Room object gets its listeners registered exactly once (RoomConnection.onRoom);
 * everything here is torn down by `dispose()` (route exit).
 */
import { Callbacks, type Room } from "@colyseus/sdk";
import { type AppliedOperation, type Role, contentHashOfJson } from "@buildparty/protocol";
import type { EditResult, LocalIdentity, Vec3 } from "../engine/sources";
import { PlaceholderMeshProvider } from "../engine/placeholders";
import { ProcgenMeshProvider, RecipeStore } from "../engine/procgenMeshes";
import type { RemoteSelection, WorldView } from "../engine/worldView";
import type { ApiClient } from "../lib/api";
import { createStore, type Store } from "../lib/store";
import type { WorldSession } from "../world/session";
import { AssetLoader } from "./assets";
import { slotOfColour } from "./look";
import { NetPlayers, type NetPlayerRow } from "./netPlayers";
import { NetWorld } from "./netWorld";
import { type ConnStatus, RoomConnection } from "./room";

export interface NetStatus {
  status: ConnStatus;
  detail: string | null;
  /** Last server notice (shutdown, lease moved, rate limited...). */
  notice: string | null;
}

export interface Participant {
  sessionId: string;
  userId: string;
  name: string;
  slot: number;
  colour: string;
  role: Role;
  connected: boolean;
  you: boolean;
}

export interface ChatLine {
  id: string;
  userId: string;
  name: string;
  slot: number;
  text: string;
  at: number;
  mine: boolean;
}

export interface Activity {
  id: string;
  actor: string;
  slot: number;
  what: string;
  at: number;
}

const EDIT_ROLES: readonly Role[] = ["owner", "builder"];

type Cb = {
  onAdd(prop: string, fn: (v: unknown, key: string) => void, immediate?: boolean): () => void;
  onRemove(prop: string, fn: (v: unknown, key: string) => void): () => void;
  onChange(inst: unknown, fn: () => void): () => void;
};

function rowOf(p: Record<string, unknown>, sessionId: string): NetPlayerRow {
  return {
    sessionId,
    userId: String(p["userId"] ?? ""),
    name: String(p["name"] ?? "Someone"),
    colour: String(p["colour"] ?? ""),
    body: String(p["body"] ?? ""),
    hat: String(p["hat"] ?? ""),
    face: String(p["face"] ?? ""),
    role: String(p["role"] ?? "spectator"),
    x: Number(p["x"] ?? 0),
    y: Number(p["y"] ?? 0),
    z: Number(p["z"] ?? 0),
    vx: Number(p["vx"] ?? 0),
    vy: Number(p["vy"] ?? 0),
    vz: Number(p["vz"] ?? 0),
    yaw: Number(p["yaw"] ?? 0),
    flags: Number(p["flags"] ?? 0),
    surface: String(p["surface"] ?? ""),
    mountId: String(p["mountId"] ?? ""),
    teleports: Number(p["teleports"] ?? 0),
    lastSeq: Number(p["lastSeq"] ?? -1),
    connected: p["connected"] !== false,
  };
}

export class NetSession implements WorldSession {
  readonly kind = "net" as const;
  readonly net = this;
  readonly conn: RoomConnection;
  readonly world: NetWorld;
  readonly players: NetPlayers;
  readonly recipes = new RecipeStore();
  readonly meshes: ProcgenMeshProvider;
  readonly assets: AssetLoader;
  readonly status: Store<NetStatus> = createStore<NetStatus>({ status: "connecting", detail: null, notice: null });
  readonly role: Store<Role>;
  readonly people: Store<Participant[]> = createStore<Participant[]>([]);
  readonly chat: Store<ChatLine[]> = createStore<ChatLine[]>([]);
  private readonly activityListeners = new Set<(a: Activity) => void>();
  private readonly roleListeners = new Set<(r: Role) => void>();
  private readonly presence = new Map<string, { selection: string[]; at: number; workArea?: { min: Vec3; max: Vec3 } | null }>();
  private view: WorldView | null = null;
  private presenceTimer: ReturnType<typeof setInterval> | null = null;
  private peopleTimer: ReturnType<typeof setInterval> | null = null;
  private lastPresence = "";
  private lastRemoteSel = "";
  private disposed = false;
  private roomOffs: (() => void)[] = [];
  /** First snapshot -> ready (ms), for the perf doc. */
  loadMs = 0;
  private readonly startedAt = performance.now();
  /** Presence messages sent / received (perf). */
  readonly presenceStats = { sent: 0, received: 0 };

  constructor(
    readonly api: ApiClient,
    readonly worldId: string,
    identity: LocalIdentity,
  ) {
    this.role = createStore<Role>(identity.role);
    this.assets = new AssetLoader(worldId, "", this.recipes);
    this.meshes = new ProcgenMeshProvider(this.recipes, new PlaceholderMeshProvider());
    this.conn = new RoomConnection(api, worldId, {
      onRoom: (room, info) => this.onRoom(room, info),
      onMessage: (type, payload) => this.onMessage(type, payload),
      onStatus: (status, detail) => this.status.set((s) => ({ ...s, status, detail, notice: status === "live" ? null : s.notice })),
    });
    const send = (type: string, payload: unknown) => this.conn.send(type, payload);
    this.world = new NetWorld({
      userId: identity.id,
      send,
      canEdit: () => EDIT_ROLES.includes(this.role.get()),
      assets: this.assets,
      onAssetsLoaded: () => this.players.syncClient(true),
    });
    this.players = new NetPlayers({
      identity,
      world: () => (this.world.ready ? this.world.worldState : null),
      collision: this.assets.collision,
      send,
      live: () => this.conn.connStatus === "live",
      mySessionId: () => this.conn.sessionId,
    });
  }

  /** Join and wait for the first snapshot. Throws ApiError when the ticket is refused. */
  async start(timeoutMs = 45_000): Promise<void> {
    await this.conn.start();
    this.role.set(this.conn.role as Role);
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        this.world.whenReady(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("The world didn't arrive in time.")), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    this.loadMs = Math.round(performance.now() - this.startedAt);
  }

  // ------------------------------------------------------------------------------- room wiring

  private onRoom(room: Room, info: { sameSeat: boolean; role: string }): void {
    for (const o of this.roomOffs.splice(0)) o();
    this.role.set(info.role as Role);
    if (!info.sameSeat) this.players.resetSeat();
    const cb = Callbacks.get(room as never) as unknown as Cb;
    const offs: (() => void)[] = [];
    offs.push(
      cb.onAdd(
        "players",
        (p, sid) => {
          const push = () => this.players.onPlayer(rowOf(p as Record<string, unknown>, sid));
          push();
          offs.push(cb.onChange(p, push));
          const r = rowOf(p as Record<string, unknown>, sid);
          if (sid !== room.sessionId && this.world.ready) this.emitActivity({ id: `join-${sid}`, actor: r.name, slot: slotOfColour(r.colour), what: "joined", at: Date.now() });
          this.refreshPeople();
        },
        true,
      ),
    );
    offs.push(
      cb.onRemove("players", (p, sid) => {
        const r = rowOf(p as Record<string, unknown>, sid);
        this.players.onRemove(sid);
        if (sid !== room.sessionId) this.emitActivity({ id: `left-${sid}-${Date.now()}`, actor: r.name, slot: slotOfColour(r.colour), what: "left", at: Date.now() });
        this.refreshPeople();
      }),
    );
    this.roomOffs = offs;
    // Same seat: the room replays what we missed itself. A fresh seat gets a full snapshot.
    if (this.peopleTimer === null) this.peopleTimer = setInterval(() => this.refreshPeople(), 1000);
  }

  private onMessage(type: string, payload: unknown): void {
    if (this.disposed) return;
    if (this.world.onMessage(type, payload)) {
      if (type === "edit.committed") this.onCommitted((payload as { operation: AppliedOperation }).operation);
      return;
    }
    switch (type) {
      case "presence.point": {
        const m = payload as { userId: string; hit: Vec3 | null; selection: string[]; workArea?: { min: Vec3; max: Vec3 } | null };
        this.presenceStats.received++;
        this.players.onPresence(m.userId, m.hit ?? null);
        this.presence.set(m.userId, { selection: m.selection ?? [], at: Date.now(), workArea: m.workArea ?? null });
        return;
      }
      case "chat.team": {
        const m = payload as { from: string; text: string; at: number };
        const who = this.personOf(m.from);
        this.chat.set((list) => [...list.slice(-199), { id: `${m.from}-${m.at}-${list.length}`, userId: m.from, name: who.name, slot: who.slot, text: m.text, at: m.at, mine: m.from === this.players.identity().id }]);
        return;
      }
      case "role.update": {
        const r = (payload as { role: Role }).role;
        this.role.set(r);
        this.view?.refreshPermissions();
        for (const l of [...this.roleListeners]) l(r);
        return;
      }
      case "server.notice": {
        const m = payload as { code: string; message: string };
        this.status.set((s) => ({ ...s, notice: m.message || m.code }));
        for (const l of [...this.messageListeners]) l(type, payload); // gameplay client: notice codes (multi-tab)
        return;
      }
      default:
        // --- agent UI hook (apps/web/src/agent): job.progress and any other room message.
        for (const l of [...this.messageListeners]) l(type, payload);
        return;
    }
  }

  // --- agent UI hooks (apps/web/src/agent) -----------------------------------------------------
  private readonly messageListeners = new Set<(type: string, payload: unknown) => void>();
  private readonly disposeListeners = new Set<() => void>();
  /** Work area shared in presence (the local user's running agent job), prompt-free. */
  private workArea: { min: Vec3; max: Vec3 } | null = null;
  /** Extra outlines drawn with collaborators' selections (clarification candidates). */
  private extraSelections: RemoteSelection[] = [];
  /** Room messages this session does not handle itself (e.g. private `job.progress`). */
  onRoomMessage(fn: (type: string, payload: unknown) => void): () => void {
    this.messageListeners.add(fn);
    return () => this.messageListeners.delete(fn);
  }
  onDispose(fn: () => void): () => void {
    this.disposeListeners.add(fn);
    return () => this.disposeListeners.delete(fn);
  }
  setWorkArea(a: { min: Vec3; max: Vec3 } | null): void {
    this.workArea = a ? { min: a.min.map((n) => Math.round(n * 100) / 100) as Vec3, max: a.max.map((n) => Math.round(n * 100) / 100) as Vec3 } : null;
  }
  /** Collaborators' shared work areas (from presence), by user id. */
  remoteWorkAreas(): { userId: string; area: { min: Vec3; max: Vec3 } }[] {
    const me = this.players.identity().id;
    const now = Date.now();
    const out: { userId: string; area: { min: Vec3; max: Vec3 } }[] = [];
    for (const [userId, p] of this.presence) if (userId !== me && p.workArea && now - p.at < 30_000) out.push({ userId, area: p.workArea });
    return out;
  }
  setExtraSelections(list: RemoteSelection[]): void {
    this.extraSelections = list;
    this.lastRemoteSel = "";
  }
  // --- end agent UI hooks ------------------------------------------------------------------------

  private onCommitted(op: AppliedOperation): void {
    // My own agent's commits already have one feed row per job (the agent feed): don't announce them twice.
    if (op.actor.via === "agent" && op.actor.userId === this.players.identity().id) return;
    const who = this.personOf(op.actor.userId);
    const via = op.actor.via === "agent" ? "'s agent" : "";
    this.emitActivity({ id: op.operationId, actor: `${who.name}${via}`, slot: who.slot, what: op.label || "Changed the world", at: Date.now() });
  }

  personOf(userId: string): { name: string; slot: number } {
    if (userId === this.players.identity().id) return { name: this.players.identity().name, slot: this.players.identity().look.colourSlot };
    const r = this.players.rows().find((x) => x.userId === userId);
    return r ? { name: r.name, slot: slotOfColour(r.colour) } : { name: "Someone", slot: 1 };
  }

  private refreshPeople(): void {
    const room = this.conn.room;
    if (!room) return;
    const me = this.conn.sessionId;
    const out: Participant[] = [];
    const players = (room.state as { players?: { forEach(fn: (p: Record<string, unknown>, k: string) => void): void } } | undefined)?.players;
    players?.forEach((p, sid) => {
      const r = rowOf(p, sid);
      out.push({ sessionId: sid, userId: r.userId, name: r.name, slot: slotOfColour(r.colour), colour: r.colour, role: r.role as Role, connected: r.connected, you: sid === me });
    });
    out.sort((a, b) => Number(b.you) - Number(a.you) || a.name.localeCompare(b.name));
    const prev = this.people.get();
    if (JSON.stringify(prev) !== JSON.stringify(out)) this.people.set(out);
  }

  private emitActivity(a: Activity): void {
    for (const l of [...this.activityListeners]) l(a);
  }

  onActivity(fn: (a: Activity) => void): () => void {
    this.activityListeners.add(fn);
    return () => this.activityListeners.delete(fn);
  }

  onRoleChange(fn: (r: Role) => void): () => void {
    this.roleListeners.add(fn);
    return () => this.roleListeners.delete(fn);
  }

  // ------------------------------------------------------------------------------- presence

  /** Start sharing pointer / selection presence from this view (8 per second at most, on change). */
  attachView(view: WorldView): void {
    this.view = view;
    if (this.presenceTimer) clearInterval(this.presenceTimer);
    this.presenceTimer = setInterval(() => this.tickPresence(), 125);
  }

  private tickPresence(): void {
    const v = this.view;
    if (!v || this.disposed) return;
    const ptr = v.pointer();
    const fin = (a: readonly number[]) => a.every(Number.isFinite);
    const ray = ptr.ray && fin(ptr.ray.origin) && fin(ptr.ray.direction) ? { origin: ptr.ray.origin.map((n) => Math.round(n * 100) / 100), direction: ptr.ray.direction.map((n) => Math.round(n * 1000) / 1000) } : null;
    const hit = ptr.hit && fin(ptr.hit) ? ptr.hit.map((n) => Math.round(n * 100) / 100) : null;
    const msg = { ray, hit, selection: ptr.selection.slice(0, 64), workArea: this.workArea };
    const key = JSON.stringify(msg);
    if (key !== this.lastPresence && this.conn.send("presence.point", msg)) {
      this.lastPresence = key;
      this.presenceStats.sent++;
    }
    const sel = this.remoteSelections();
    const sk = JSON.stringify(sel);
    if (sk !== this.lastRemoteSel) {
      this.lastRemoteSel = sk;
      v.setRemoteSelections(sel);
    }
  }

  /** Collaborators' selections and drag reservations, in their colours. */
  remoteSelections(): RemoteSelection[] {
    const me = this.players.identity().id;
    const byUser = new Map<string, Set<string>>();
    const now = Date.now();
    for (const [userId, p] of this.presence) {
      if (userId === me || now - p.at > 30_000) continue;
      byUser.set(userId, new Set(p.selection));
    }
    const res = (this.conn.room?.state as { reservations?: { forEach(fn: (r: { holder: string; ids: Iterable<string> }) => void): void } } | undefined)?.reservations;
    res?.forEach((r) => {
      if (r.holder === me) return;
      const s = byUser.get(r.holder) ?? new Set<string>();
      for (const id of r.ids) s.add(id);
      byUser.set(r.holder, s);
    });
    const out: RemoteSelection[] = [];
    for (const [userId, ids] of byUser) {
      if (!ids.size) continue;
      const row = this.players.rows().find((x) => x.userId === userId);
      out.push({ userId, colour: row?.colour || "#FFFFFF", ids: [...ids] });
    }
    out.push(...this.extraSelections); // agent UI: clarification candidates
    return out;
  }

  // ------------------------------------------------------------------------------- actions

  sendChat(text: string): boolean {
    const t = text.trim().slice(0, 280);
    return t.length > 0 && this.conn.send("chat.team", { text: t });
  }

  setWeather(kind: "clear" | "rain" | "snow" | "fog", intensity: number): Promise<EditResult> {
    return this.world.setEnvironment("weather", { kind, intensity }, kind === "clear" ? "Clear skies" : `Make it ${kind === "fog" ? "foggy" : kind === "snow" ? "snow" : "rain"}`);
  }

  setTimeOfDay(hour: number): Promise<EditResult> {
    return this.world.setEnvironment("timeOfDay", hour, `Set time to ${Math.floor(hour)}:${String(Math.round((hour % 1) * 60)).padStart(2, "0")}`);
  }

  get canEdit(): boolean {
    return EDIT_ROLES.includes(this.role.get());
  }

  // ------------------------------------------------------------------------------- diagnostics

  async stateHash(): Promise<string> {
    return contentHashOfJson(this.world.worldState);
  }

  /** The durable head as the database has it (revision, manifest hash, hash of the stored state). */
  async dbHead(): Promise<{ revision: number; manifestHash: string | null; stateHash: string | null }> {
    const s = this.world.worldState;
    const list = await this.api.revisions(this.worldId, s.branchId, { limit: 1 });
    const top = list.revisions.find((r) => r.revision === list.head) ?? null;
    if (!top) return { revision: list.head, manifestHash: null, stateHash: null };
    const detail = await this.api.revision(this.worldId, s.branchId, list.head);
    return { revision: list.head, manifestHash: top.manifestHash, stateHash: await contentHashOfJson(detail.state) };
  }

  debug(): Record<string, unknown> {
    return {
      status: this.status.get(),
      role: this.role.get(),
      sessionId: this.conn.sessionId,
      revision: this.world.ready ? this.world.worldState.revision : null,
      manifestHash: this.world.manifestHash,
      entities: this.world.ready ? Object.keys(this.world.worldState.entities).length : 0,
      wire: { ...this.conn.wire },
      counters: { ...this.world.counters },
      reservations: { ...this.world.reservations },
      presence: { ...this.presenceStats },
      saved: this.world.saved.get(),
      assets: { ...this.assets.stats },
      loading: [...this.world.loadingIds],
      players: this.players.debugState(),
      loadMs: this.loadMs,
    };
  }

  /** Test hook: send any message as-is (server validation must hold). */
  raw(type: string, payload: unknown): boolean {
    const r = this.conn.room;
    if (!r) return false;
    r.send(type, payload);
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const l of [...this.disposeListeners]) l(); // agent UI hook
    this.disposeListeners.clear();
    this.messageListeners.clear();
    if (this.presenceTimer) clearInterval(this.presenceTimer);
    if (this.peopleTimer) clearInterval(this.peopleTimer);
    for (const o of this.roomOffs.splice(0)) o();
    this.view = null;
    this.world.dispose();
    this.players.dispose();
    this.assets.dispose();
    this.conn.dispose();
    this.activityListeners.clear();
    this.roleListeners.clear();
  }
}
