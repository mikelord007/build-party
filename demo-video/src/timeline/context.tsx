import React, { createContext, useContext, useMemo } from "react";
import manifestJson from "../generated/manifest.json";
import type { ShotId } from "../config/media";
import type { SceneId } from "../config/timeline";
import { resolveTimeline, type Manifest, type Timeline } from "./resolve";

export const manifest = manifestJson as unknown as Manifest;

const TimelineCtx = createContext<Timeline | null>(null);
const SceneCtx = createContext<SceneId | null>(null);

export const TimelineProvider: React.FC<{ voDurations: Record<string, number>; children: React.ReactNode }> = ({ voDurations, children }) => {
  const t = useMemo(() => resolveTimeline(manifest, voDurations), [voDurations]);
  return <TimelineCtx.Provider value={t}>{children}</TimelineCtx.Provider>;
};

export const SceneProvider: React.FC<{ scene: SceneId; children: React.ReactNode }> = ({ scene, children }) => (
  <SceneCtx.Provider value={scene}>{children}</SceneCtx.Provider>
);

export const useTimeline = (): Timeline => {
  const t = useContext(TimelineCtx);
  // Fallback lets components render in isolation (e.g. inside the infra previews).
  return useMemo(() => t ?? resolveTimeline(manifest), [t]);
};

export const useSceneId = () => useContext(SceneCtx);

export const useScene = (id?: SceneId) => {
  const t = useTimeline();
  const ctx = useSceneId();
  const sid = id ?? ctx;
  if (!sid) throw new Error("useScene() outside a scene");
  return t.scenes[sid];
};

/** Scene-local [from, duration] of a segment. */
export const useSegment = (segment: string, id?: SceneId) => {
  const s = useScene(id);
  const seg = s.segments[segment];
  if (!seg) throw new Error(`Unknown segment ${segment} in ${s.id}`);
  return seg;
};

export const useShot = (shot: ShotId) => useTimeline().shots[shot];
