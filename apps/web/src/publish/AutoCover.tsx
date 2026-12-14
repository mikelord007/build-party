/**
 * Quiet automatic cover (headless): when the OWNER opens a shared world that has a live release
 * without a cover picture (for example the seeded "Dragon Keep"), take the hero shot once the world
 * has settled and upload it as that release's cover. Once per release per browser; only when the
 * release shows the version on screen (so the picture is of what was published); never blocks or
 * interrupts anything. Failures are silent: the gallery keeps the designed fallback art.
 */
import { useEffect } from "react";
import type { WorldCtx } from "../world/hud";
import { branchingApi } from "../branching/api";
import { autoCover, autoCoverTried, markAutoCoverTried, releasesNeedingAutoCover, tryUploadCover } from "./releaseCover";

/** Let the world load and the player settle before taking the picture. */
const SETTLE_MS = 6000;

export function AutoCover({ ctx }: { ctx: WorldCtx }) {
  const net = ctx.session.net;
  const worldId = ctx.session.world.worldState.worldId;
  useEffect(() => {
    if (!net) return;
    let live = true;
    const timer = setTimeout(() => {
      void (async () => {
        if (!live || net.role.get() !== "owner") return;
        const state = ctx.session.world.worldState;
        let releases;
        try {
          releases = await branchingApi.worldReleases(state.worldId);
        } catch {
          return;
        }
        const todo = releasesNeedingAutoCover(releases, state.revision, autoCoverTried());
        if (!live || todo.length === 0) return;
        const shot = await autoCover(ctx.view, ctx.session.world.worldState);
        if (!live || !shot || shot.revision !== state.revision) return;
        for (const r of todo) {
          markAutoCoverTried(r.releaseId);
          await tryUploadCover(r.releaseId, shot);
        }
      })();
    }, SETTLE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [net, worldId]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}
