/**
 * A read-only world shown over the live one: visiting a past version, comparing two versions, or
 * previewing one alternative. It has its own canvas, WorldView and local walker (no room, no
 * edits), so nothing done here reaches the shared world and nobody else sees it.
 *
 * Models come from the live session's recipe store (plus any the scene's caller registered); a
 * past version's missing blobs are fetched from that revision (`?revision=N`), and anything the
 * server no longer serves draws as a placeholder.
 */
import { useEffect, useRef, useState } from "react";
import type { WorldState } from "@buildparty/protocol";
import { createWorldView, type WorldView } from "../engine/worldView";
import { readPaletteFromCss } from "../engine/palette";
import { ProcgenMeshProvider } from "../engine/procgenMeshes";
import { PlaceholderMeshProvider } from "../engine/placeholders";
import type { WorldSnapshot, WorldSource } from "../engine/sources";
import { effectiveReducedMotion, settingsStore } from "../lib/settings";
import { focusManager } from "../lib/focus";
import { announce } from "../lib/announcer";
import type { NetSession } from "../net/session";
import { LocalPlayers } from "../sandbox/players"; // already in the world chunk (net players use it)
import { Button } from "../ui/primitives";
import { flyToBounds } from "./cameraFly";
import type { SceneRequest } from "./store";

function staticWorld(state: WorldState): WorldSource {
  const snap: WorldSnapshot = {
    worldId: state.worldId,
    branchId: state.branchId,
    revision: state.revision,
    terrain: state.terrain,
    environment: state.environment,
    entities: Object.values(state.entities),
    instanceBatches: [],
  };
  return { snapshot: () => snap, subscribe: () => () => {} };
}

function cssColour(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

type Dbg = { scene?: { kind: string; ready: boolean; revision: number; entityIds: string[]; view: WorldView } };

export function IsolatedScene({ net, live, scene, onClose }: { net: NetSession; live: WorldView; scene: SceneRequest; onClose: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let disposed = false;
    let view: WorldView | null = null;
    let players: { dispose(): void } | null = null;
    const offs: (() => void)[] = [];
    live.setInputEnabled(false);
    live.clearKeys();
    setReady(false);
    setFailed(null);
    void (async () => {
      try {
        // Visit / compare show a past version: its blobs come from that revision (`?revision=N`).
        const past = scene.kind !== "alternative" && scene.state.revision !== net.world.worldState.revision ? scene.state.revision : undefined;
        await net.assets.preload(Object.values(scene.state.entities), past).catch(() => undefined);
        if (disposed) return;
        const pose = live.debugState().pose;
        const lp = new LocalPlayers({
          identity: net.players.identity(),
          spawn: pose ? [pose.position[0], pose.position[1], pose.position[2]] : [0, 20, 0],
          spawnYawDeg: pose?.yawDeg ?? 0,
          world: () => scene.state,
          collisionMeshes: net.assets.collision,
          animations: () => undefined,
        });
        players = lp;
        const settings = settingsStore.get();
        const v = createWorldView(canvas, {
          world: staticWorld(scene.state),
          players: lp,
          input: lp,
          edits: null,
          meshes: new ProcgenMeshProvider(net.recipes, new PlaceholderMeshProvider()),
          palette: readPaletteFromCss(),
          labelHost: labelsRef.current,
          reducedMotion: effectiveReducedMotion(settings),
          quality: settings.quality,
          mode: "build",
          userName: (id) => net.personOf(id).name,
        });
        view = v;
        v.setSensitivity(settings.lookSensitivity, settings.invertY);
        const hl = scene.highlight;
        if (hl) {
          v.setRemoteSelections([
            { userId: "compare-added", colour: cssColour("--status-success", "#3DD68C"), ids: hl.added },
            { userId: "compare-changed", colour: cssColour("--status-warning", "#FFC24B"), ids: hl.changed },
          ]);
        }
        if (scene.ghosts?.length) v.setPreview([...scene.ghosts]);
        offs.push(
          v.events.on("ready", () => {
            if (disposed) return;
            setReady(true);
            if (scene.focus) flyToBounds(v, scene.focus, { reducedMotion: true, ...(scene.kind === "alternative" ? { fit: 1.6 } : {}) });
            canvas.focus({ preventScroll: true });
            announce(`${scene.title}. ${scene.detail}`);
          }),
        );
        offs.push(v.events.on("error", (e) => setFailed(e.message)));
        const dbg = (window as unknown as { __bpDebug?: Dbg }).__bpDebug;
        if (dbg) {
          dbg.scene = { kind: scene.kind, ready: false, revision: scene.state.revision, entityIds: Object.keys(scene.state.entities), view: v };
          offs.push(v.events.on("ready", () => dbg.scene && (dbg.scene.ready = true)));
          offs.push(() => {
            if (dbg.scene?.view === v) dbg.scene = undefined;
          });
        }
      } catch (e) {
        if (!disposed) setFailed((e as Error)?.message ?? "The scene couldn't be drawn.");
      }
    })();
    return () => {
      disposed = true;
      for (const o of offs) o();
      view?.dispose();
      players?.dispose();
      live.setInputEnabled(focusManager().context === "walk");
    };
    // The scene object is the identity of what is shown.
  }, [scene, net, live]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.pointerLockElement) {
        e.stopPropagation();
        onClose();
      }
    };
    el.addEventListener("keydown", onKey);
    return () => el.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div ref={rootRef} className="bp-scene" data-testid="scene" data-kind={scene.kind} data-ready={ready ? "true" : "false"} role="region" aria-label={scene.title}>
      <canvas ref={canvasRef} className="bp-scene__canvas" tabIndex={0} role="application" aria-label={`${scene.title}: read-only view`} data-testid="scene-canvas" />
      <div ref={labelsRef} className="labels-host" aria-hidden="true" />
      <div className="bp-scene__banner glass-strong" role="status" data-testid="scene-banner">
        <span className="bp-scene__dot" aria-hidden="true" />
        <span className="bp-scene__text">
          <strong>{scene.title}</strong>
          <span>{failed ? `This version couldn't be drawn: ${failed}` : ready ? scene.detail : "Loading this version…"}</span>
        </span>
        <span className="bp-scene__actions">
          {scene.actions}
          <Button variant="primary" size="sm" onClick={onClose} data-testid="scene-back">
            Back to now
          </Button>
        </span>
      </div>
      {scene.aside && <aside className="bp-scene__aside glass-strong">{scene.aside}</aside>}
    </div>
  );
}
