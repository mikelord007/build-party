/**
 * The world route: full-screen canvas + HUD. Owns one sandbox (offline seams) and one WorldView
 * per mount; both are disposed on unmount (StrictMode double mount and route changes are safe).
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
import { toast } from "../ui/primitives";
import { LoadingScreen, loadingStatus } from "../routes/LoadingScreen";
import { createHudStore, feedPrune, feedPush, initialHud } from "./hudStore";
import { Hud, type WorldCtx } from "./hud";

export interface WorldScreenProps {
  person: LocalPerson;
  worldName: string;
  /** Start Empty: no fixture, no demo bots. */
  empty: boolean;
  /** Initial weather for screenshots / tests (?weather=snow). */
  weather?: "clear" | "rain" | "snow" | "fog";
  timeOfDay?: number;
}

const isTouch = () => typeof window !== "undefined" && (window.matchMedia?.("(pointer: coarse)").matches ?? false);

export default function WorldScreen({ person, worldName, empty, weather, timeOfDay }: WorldScreenProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const store = useMemo(() => createHudStore(initialHud({ firstVisit: !settingsStore.get().controlsSeen, touch: isTouch() })), []);
  const [ctx, setCtx] = useState<WorldCtx | null>(null);
  const [attempt, setAttempt] = useState(0);
  const hud = useStore(store);
  const [fadeDone, setFadeDone] = useState(false);
  const [things, setThings] = useState(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cleanup: (() => void) | null = null;
    let cancelled = false;
    // The sandbox (and the procgen generators it builds the showcase with) is its own chunk.
    void import("../sandbox").then(({ createSandbox }) => {
      if (cancelled) return;
      const sandbox: Sandbox = createSandbox({
        identity: { id: person.id, name: person.name || "You", look: person.look, role: person.role },
        fixtures: !empty,
        timeOfDay: timeOfDay ?? 18.5,
      });
      cleanup = start(canvas, sandbox);
    });
    return () => {
      cancelled = true;
      cleanup?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  function start(canvas: HTMLCanvasElement, sandbox: Sandbox): () => void {
    const settings = settingsStore.get();
    if (weather && weather !== "clear") void sandbox.setWeather(weather, 0.8);
    const snap = sandbox.world.snapshot();
    setThings(snap.entities.length + snap.instanceBatches.reduce((n, b) => n + b.matrices.length / 16, 0));
    const names = new Map<string, string>([[person.id, person.name || "You"]]);
    const view: WorldView = createWorldView(canvas, {
      world: sandbox.world,
      players: sandbox.players,
      input: sandbox.players,
      edits: person.role === "owner" || person.role === "builder" ? sandbox.world : null,
      meshes: sandbox.meshes,
      palette: readPaletteFromCss(),
      labelHost: labelsRef.current,
      reducedMotion: effectiveReducedMotion(settings),
      quality: settings.quality,
      mode: "build",
      userName: (id) => names.get(id) ?? (id === "usr_sandbox_seed" ? "Sandbox fixture" : "Someone"),
    });
    view.setBiggerLabels(settings.biggerLabels);
    view.setSensitivity(settings.lookSensitivity, settings.invertY);
    view.setRemoteSelections(sandbox.remoteSelections());

    const offs: (() => void)[] = [];
    const ev = view.events;
    offs.push(ev.on("progress", (p) => store.set((s) => ({ ...s, progress: { stage: p.stage, fraction: p.fraction } }))));
    offs.push(
      ev.on("ready", () => {
        store.set((s) => ({ ...s, ready: true }));
        announce(`${worldName} is ready. You're in Build mode. Press Tab to reach the controls.`);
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
          if (result.kind !== "nothing") toast(result.kind === "conflict" ? "Someone changed that first. Your change wasn't applied." : result.message);
          return;
        }
        store.set((s) => ({ ...s, saved: { revision: result.revision, at: Date.now() }, feed: feedPush(s.feed, { id: result.operationId, actor: person.name || "You", slot: person.look.colourSlot, what: result.label || label, at: Date.now() }) }));
        if (/^Delete/.test(result.label)) toast(`${result.label.replace(/^Delete/, "Deleted")}.`, { label: "Undo", run: () => void view.undo() }, 8000);
      }),
    );
    offs.push(sandbox.world.subscribeUndo((u) => store.set((s) => ({ ...s, undo: u }))));
    offs.push(
      sandbox.world.subscribe((e) => {
        if (e.type === "revision") store.set((s) => ({ ...s, saved: { revision: e.revision, at: Date.now() } }));
      }),
    );
    store.set((s) => ({ ...s, undo: sandbox.world.undoState(), saved: { revision: snap.revision, at: Date.now() } }));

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
    if (!empty) {
      const bots = sandbox.players.remotes(performance.now());
      for (const b of bots) store.set((s) => ({ ...s, feed: feedPush(s.feed, { id: `join-${b.id}`, actor: b.name, slot: b.look.colourSlot, what: "joined (demo bot, local)", at: Date.now() }) }));
    }
    rememberWorld({ id: "wld_sandbox", title: worldName, editedAt: Date.now(), people: [] });
    // Test/diagnostic hooks (the e2e suite clicks real screen points from these).
    const dbg = window.__bpDebug as (typeof window.__bpDebug & { sandbox?: unknown; entityScreen?: (id: string) => { x: number; y: number } | null }) | undefined;
    if (dbg) {
      dbg.sandbox = sandbox;
      (dbg as unknown as { entityWorld?: (id: string) => [number, number, number] | null }).entityWorld = (id: string) => {
        try {
          const b = worldBounds(sandbox.world.worldState, id);
          return [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
        } catch {
          return null;
        }
      };
      dbg.entityScreen = (id: string) => {
        try {
          const b = worldBounds(sandbox.world.worldState, id);
          return view.project([(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2]);
        } catch {
          return null;
        }
      };
      offs.push(() => {
        if (dbg.sandbox === sandbox) {
          dbg.sandbox = undefined;
          dbg.entityScreen = undefined;
        }
      });
    }
    setCtx({ view, sandbox, store, person, worldName, names });
    return () => {
      for (const o of offs) o();
      fm.setCanvas(null);
      view.dispose();
      sandbox.dispose();
      setCtx(null);
    };
  }

  useEffect(() => {
    if (!hud.ready) return;
    const t = setTimeout(() => setFadeDone(true), effectiveReducedMotion(settingsStore.get()) ? 0 : 450);
    return () => clearTimeout(t);
  }, [hud.ready]);

  const status = loadingStatus(hud.progress.stage, timeOfDay ?? 18.5, things, false);
  return (
    <div className="world" data-mode={hud.mode} data-testid="world">
      <canvas ref={canvasRef} className="world__canvas" tabIndex={0} role="application" aria-label="World view" aria-describedby="world-help" data-testid="world-canvas" />
      <p id="world-help" className="sr-only">
        Local sandbox. Walk with W A S D or the arrow keys, jump with Space. Press Enter to talk to your agent, Tab to reach the controls, F1 for all keys.
      </p>
      <div ref={labelsRef} className="labels-host" aria-hidden="true" />
      {ctx && hud.ready && <Hud ctx={ctx} />}
      {!fadeDone && (
        <LoadingScreen
          worldName={worldName}
          status={hud.ready ? status : status}
          fraction={hud.progress.fraction}
          slot={person.look.colourSlot}
          failed={hud.error ? `We couldn't start this world. ${hud.error}` : null}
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
