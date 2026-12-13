/**
 * Lazy, isomorphic loader for `@dimforge/rapier3d-compat` (WASM inlined as base64, so no bundler
 * plugin is needed). The module is only imported when {@link initPhysics} is first awaited, so a
 * client can keep it out of its initial bundle and load it on entering Play mode.
 */
import type * as RapierNs from "@dimforge/rapier3d-compat";

export type Rapier = typeof RapierNs;

let rapier: Rapier | null = null;
let loading: Promise<Rapier> | null = null;

/** Load and initialise the Rapier WASM module (idempotent; concurrent calls share one load). */
export function initPhysics(): Promise<Rapier> {
  if (rapier) return Promise.resolve(rapier);
  if (!loading) {
    loading = import("@dimforge/rapier3d-compat")
      .then(async (mod) => {
        const r = ((mod as unknown as { default?: Rapier }).default ?? mod) as Rapier;
        await r.init();
        rapier = r;
        return r;
      })
      .catch((err: unknown) => {
        loading = null;
        throw err;
      });
  }
  return loading;
}

export function isPhysicsReady(): boolean {
  return rapier !== null;
}

/** The initialised Rapier module; throws if {@link initPhysics} has not completed. */
export function getRapier(): Rapier {
  if (!rapier) throw new Error("physics not initialised: await initPhysics() first");
  return rapier;
}
