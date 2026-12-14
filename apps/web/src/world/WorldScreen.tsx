/**
 * The world route: full-screen canvas + HUD. Owns one session (the offline sandbox, or a live shared
 * world over the room) and one WorldView per mount; both are disposed on unmount (StrictMode double
 * mount and route changes are safe). A shared world joins and waits for its first snapshot before the
 * renderer is created, so the view always starts from real state.
 * This module is only reached through a lazy import, so playcanvas stays out of the Home bundle.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { worldBounds } from "@buildparty/protocol";
import { createWorldView, type WorldView } from "../engine/worldView";
import { readPaletteFromCss } from "../engine/palette";
import type { Sandbox } from "../sandbox";
import { useStore } from "../lib/store";
import { settingsStore, effectiveReducedMotion } from "../lib/settings";
import { focusManager } from "../lib/focus";
import { announce } from "../lib/announcer";
import { rememberWorld } from "../lib/time";
import type { LocalPerson } from "../lib/identity";
import { ApiError, type ApiClient, type PublicConfig, errorCopy } from "../lib/api";
import { toast } from "../ui/primitives";
import { LoadingScreen, loadingLines, useRotatingLine } from "../routes/LoadingScreen";
import { createHudStore, feedPrune, feedPush, initialHud } from "./hudStore";
import { Hud, type WorldCtx } from "./hud";
import type { WorldSession } from "./session";
import type { NetSession } from "../net/session";
import { attachGameplay } from "../play/client";

export interface WorldScreenProps {
  person: LocalPerson;
  worldName: string;
  /** Start Empty: no fixture, no demo bots (sandbox only). */
  empty?: boolean;
  /** Initial weather for screenshots / tests (?weather=snow, sandbox only). */
  weather?: "clear" | "rain" | "snow" | "fog";
  timeOfDay?: number;
  /** A shared world on the server. Absent = the offline sandbox. */
  net?: { api: ApiClient; worldId: string; config: PublicConfig | null; onSession?: (session: NetSession) => void /* branching: release play page */ };
}

const isTouch = () => typeof window !== "undefined" && (window.matchMedia?.("(pointer: coarse)").matches ?? false);

type Dbg = { sandbox?: unknown; net?: unknown; entityScreen?: (id: string) => { x: number; y: number } | null; entityWorld?: (id: string) => [number, number, number] | null; view?: unknown };

export default function WorldScreen({ person, worldName, empty = false, weather, timeOfDay, net }: WorldScreenProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const store = useMemo(() => createHudStore(initialHud({ firstVisit: !settingsStore.get().controlsSeen, touch: isTouch() })), []);
  const [ctx, setCtx] = useState<WorldCtx | null>(null);
  const [attempt, setAttempt] = useState(0);
  const hud = useStore(store);
  const [fadeDone, setFadeDone] = useState(false);
  const [things, setThings] = useState(0);
  const [joining, setJoining] = useState(!!net);
  const [othersHere, setOthersHere] = useState(false);
  // This world's agents start planning it right after it opens (Home marked it): say so while loading.
  const [agentsWaking] = useState(() => {
    try {
      const raw = net ? sessionStorage.getItem("bp.seeding.v1") : null;
      return !!raw && (JSON.parse(raw) as { worldId?: string }).worldId === net?.worldId;
    } catch {
      return false;
    }
  });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cleanup: (() => void) | null = null;
    let cancelled = false;
    if (net) {
      setJoining(true);
      void import("../net/session").then(async ({ NetSession }) => {
        if (cancelled) return;
        const session = new NetSession(net.api, net.worldId, { id: person.id, name: person.name || "You", look: person.look, role: person.role });
        attachGameplay(session); // gameplay client (src/play): before the join, so join-time views arrive
        net.onSession?.(session); // branching: release play page (asset gateway for the release)
        cleanup = () => session.dispose();
        try {
          await session.start();
        } catch (err) {
          if (cancelled) return;
          session.dispose();
          cleanup = null;
          store.set((s) => ({ ...s, error: err instanceof ApiError ? errorCopy(err) : String((err as Error)?.message ?? err) }));
          return;
        }
        if (cancelled) return;
        setJoining(false);
        // Loading copy may mention friends only when someone else really is here.
        const others = () => setOthersHere(session.people.get().some((p) => !p.you && p.connected));
        others();
        const offPeople = session.people.subscribe(others);
        const stop = start(canvas, session, session);
        cleanup = () => {
          offPeople();
          stop();
        };
      });
    } else {
      // The sandbox (and the procgen generators it builds the showcase with) is its own chunk.
      void import("../sandbox").then(({ createSandbox }) => {
        if (cancelled) return;
        const sandbox: Sandbox = createSandbox({
          identity: { id: person.id, name: person.name || "You", look: person.look, role: person.role },
          fixtures: !empty,
          timeOfDay: timeOfDay ?? 18.5,
        });
        const session: WorldSession = { ...sandbox, kind: "local", net: null };
        cleanup = start(canvas, session, null, sandbox);
      });
    }
    return () => {
      cancelled = true;
      cleanup?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, net?.worldId]);

  function start(canvas: HTMLCanvasElement, session: WorldSession, netSession: NetSession | null, sandbox?: Sandbox): () => void {
    const settings = settingsStore.get();
    if (!netSession && weather && weather !== "clear") void session.setWeather(weather, 0.8);
    const snap = session.world.snapshot();
    setThings(snap.entities.length + snap.instanceBatches.reduce((n, b) => n + b.matrices.length / 16, 0));
    const names = new Map<string, string>([[person.id, person.name || "You"]]);
    const view: WorldView = createWorldView(canvas, {
      world: session.world,
      players: session.players,
      input: session.players,
      // Shared worlds gate edits live by role (the server is the authority either way).
      edits: netSession ? session.world : person.role === "owner" || person.role === "builder" ? session.world : null,
      meshes: session.meshes,
      palette: readPaletteFromCss(),
      labelHost: labelsRef.current,
      reducedMotion: effectiveReducedMotion(settings),
      quality: settings.quality,
      mode: netSession && !netSession.canEdit ? "play" : "build",
      userName: (id) => (netSession ? netSession.personOf(id).name : (names.get(id) ?? (id === "usr_sandbox_seed" ? "Sandbox fixture" : "Someone"))),
    });
    view.setBiggerLabels(settings.biggerLabels);
    view.setSensitivity(settings.lookSensitivity, settings.invertY);
    view.setRemoteSelections(session.remoteSelections());
    if (netSession && !netSession.canEdit) store.set((s) => ({ ...s, mode: "play", tab: "team", promptCollapsed: true }));

    const offs: (() => void)[] = [];
    const ev = view.events;
    offs.push(ev.on("progress", (p) => store.set((s) => ({ ...s, progress: { stage: p.stage, fraction: p.fraction } }))));
    offs.push(
      ev.on("ready", () => {
        store.set((s) => ({ ...s, ready: true }));
        const mode = store.get().mode === "play" ? "Play" : "Build";
        announce(`${worldName} is ready. You're in ${mode} mode. Press Tab to reach the controls.`);
        canvas.focus({ preventScroll: true });
      }),
    );
    offs.push(ev.on("error", (e) => store.set((s) => ({ ...s, error: e.message }))));
    offs.push(ev.on("targets", (t) => store.set((s) => ({ ...s, targets: t.targets }))));
    offs.push(ev.on("selection", (t) => store.set((s) => ({ ...s, selection: t.ids }))));
    offs.push(ev.on("tool", (t) => store.set((s) => ({ ...s, tool: t.tool }))));
    offs.push(ev.on("pointerLock", (l) => store.set((s) => ({ ...s, pointerLocked: l.locked, lockPill: !l.locked && s.mode === "play" }))));
    offs.push(ev.on("flight", (f) => store.set((s) => ({ ...s, flying: f.flying }))));
    offs.push(ev.on("announce", (a) => announce(a.text)));
    offs.push(
      ev.on("edit", ({ result, label }) => {
        if (!result.ok) {
          // Conflicts open a card (shared worlds); everything else is a toast with the server's reason.
          if (result.kind === "conflict" && netSession) return;
          if (result.kind !== "nothing") toast(result.kind === "conflict" ? "Someone changed that first. Your change wasn't applied." : result.message);
          return;
        }
        store.set((s) => ({ ...s, saved: { revision: result.revision, at: Date.now() }, feed: netSession ? s.feed : feedPush(s.feed, { id: result.operationId, actor: person.name || "You", slot: person.look.colourSlot, what: result.label || label, at: Date.now() }) }));
        if (/^Delete/.test(result.label)) toast(`${result.label.replace(/^Delete/, "Deleted")}.`, { label: "Undo", run: () => void view.undo() }, 8000);
      }),
    );
    offs.push(session.world.subscribeUndo((u) => store.set((s) => ({ ...s, undo: u }))));
    offs.push(
      session.world.subscribe((e) => {
        if (e.type === "revision") store.set((s) => ({ ...s, saved: { revision: e.revision, at: Date.now() } }));
      }),
    );
    store.set((s) => ({ ...s, undo: session.world.undoState(), saved: { revision: snap.revision, at: Date.now() } }));

    if (netSession) {
      netSession.attachView(view);
      offs.push(netSession.onActivity((a) => store.set((s) => ({ ...s, feed: feedPush(s.feed, a) }))));
      offs.push(
        netSession.onRoleChange((role) => {
          const canEdit = role === "owner" || role === "builder";
          if (!canEdit && store.get().mode === "build") {
            view.setMode("play");
            store.set((s) => ({ ...s, mode: "play", tab: "team", promptCollapsed: true, selection: [] }));
          }
          toast(canEdit ? "You can build here now." : role === "player" ? "The owner changed your role to player. You can still play." : "The owner changed your role. You're watching now.");
        }),
      );
      rememberWorld({ id: net!.worldId, title: worldName, editedAt: Date.now(), people: [] });
    }

    // Single focus manager: typing never moves the avatar (spec 4.1).
    const fm = focusManager();
    fm.setCanvas(canvas);
    const applyContext = () => {
      const c = fm.context;
      view.setInputEnabled(c === "walk");
      view.setLocalTyping(c === "type");
      if (c !== "walk") view.clearKeys();
    };
    applyContext();
    offs.push(fm.subscribe(() => applyContext()));

    offs.push(
      settingsStore.subscribe(() => {
        const st = settingsStore.get();
        view.setReducedMotion(effectiveReducedMotion(st));
        view.setQuality(st.quality);
        view.setBiggerLabels(st.biggerLabels);
        view.setSensitivity(st.lookSensitivity, st.invertY);
      }),
    );
    const prune = setInterval(() => store.set((s) => ({ ...s, feed: feedPrune(s.feed, Date.now(), s.feedPaused) })), 1000);
    offs.push(() => clearInterval(prune));
    if (sandbox && !empty) {
      const bots = sandbox.players.remotes(performance.now());
      for (const b of bots) store.set((s) => ({ ...s, feed: feedPush(s.feed, { id: `join-${b.id}`, actor: b.name, slot: b.look.colourSlot, what: "joined (demo bot, local)", at: Date.now() }) }));
    }
    if (sandbox) rememberWorld({ id: "wld_sandbox", title: worldName, editedAt: Date.now(), people: [] });
    // Test/diagnostic hooks (the e2e suite clicks real screen points from these).
    const dbg = window.__bpDebug as (typeof window.__bpDebug & Dbg) | undefined;
    if (dbg) {
      if (sandbox) dbg.sandbox = sandbox;
      if (netSession) dbg.net = netSession;
      dbg.view = view;
      const centre = (id: string): [number, number, number] | null => {
        try {
          const b = worldBounds(session.world.worldState, id);
          return [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
        } catch {
          return null;
        }
      };
      dbg.entityWorld = centre;
      dbg.entityScreen = (id: string) => {
        const c = centre(id);
        return c ? view.project(c) : null;
      };
      offs.push(() => {
        if (dbg.view === view) {
          dbg.sandbox = undefined;
          dbg.net = undefined;
          dbg.view = undefined;
          dbg.entityScreen = undefined;
          dbg.entityWorld = undefined;
        }
      });
    }
    setCtx({ view, session, store, person, worldName, names, config: net?.config ?? null });
    return () => {
      for (const o of offs) o();
      fm.setCanvas(null);
      view.dispose();
      session.dispose();
      setCtx(null);
    };
  }

  useEffect(() => {
    if (!hud.ready) return;
    const t = setTimeout(() => setFadeDone(true), effectiveReducedMotion(settingsStore.get()) ? 0 : 450);
    return () => clearTimeout(t);
  }, [hud.ready]);

  const status = useRotatingLine(loadingLines(joining ? "joining" : hud.progress.stage, timeOfDay ?? 18.5, things, { room: !!net, othersHere, agentsWaking }));
  return (
    <div className="world" data-mode={hud.mode} data-testid="world" data-kind={net ? "net" : "local"}>
      <canvas ref={canvasRef} className="world__canvas" tabIndex={0} role="application" aria-label="World view" aria-describedby="world-help" data-testid="world-canvas" />
      <p id="world-help" className="sr-only">
        {net ? "Shared world." : "Local sandbox."} Walk with W A S D or the arrow keys, jump with Space. Press Enter to talk, Tab to reach the controls, F1 for all keys.
      </p>
      <div ref={labelsRef} className="labels-host" aria-hidden="true" />
      {ctx && hud.ready && <Hud ctx={ctx} />}
      {!fadeDone && (
        <LoadingScreen
          worldName={worldName}
          status={status}
          fraction={joining ? 0.05 : hud.progress.fraction}
          slot={person.look.colourSlot}
          failed={hud.error ? `We couldn't open this world. ${hud.error}` : null}
          onRetry={() => {
            store.set((s) => ({ ...s, ready: false, error: null, progress: { stage: "device", fraction: 0 } }));
            setFadeDone(false);
            setAttempt((a) => a + 1);
          }}
          leaving={hud.ready}
        />
      )}
    </div>
  );
}
