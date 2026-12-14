/**
 * The "Detailed 3D models" Settings switch: OFF by default, remembered per player (localStorage key
 * includes the player id). The server decides whether it can be used (sign-in, budget); the client
 * only says "this player wants it" on each agent request (`detailedModels: true`).
 */
import { createStore } from "./store";

const KEY = "bp.detailedModels.v1:";

function read(userId: string): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(KEY + userId) === "1";
  } catch {
    return false;
  }
}

/** userId -> wanted. */
export const detailedModelsStore = createStore<Record<string, boolean>>({});

/** Pure read (safe inside a store selector during render). */
export function wantsDetailedModels(userId: string, s: Record<string, boolean> = detailedModelsStore.get()): boolean {
  return s[userId] ?? read(userId);
}

export function setWantsDetailedModels(userId: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(KEY + userId, "1");
    else localStorage.removeItem(KEY + userId);
  } catch {
    /* private mode: kept for this tab only */
  }
  detailedModelsStore.set((x) => ({ ...x, [userId]: on }));
}
