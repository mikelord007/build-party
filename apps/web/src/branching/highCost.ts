/**
 * High-cost confirmation (spec 7.4): the server answers an expensive request (alternatives, big
 * generations) with 402 `highCostConfirmationRequired` and an estimate. Whoever hit it asks here;
 * the dialog (HighCostDialog, mounted by BranchingLayer) shows the server's estimate and resolves.
 */
import { createStore } from "../lib/store";
import type { HighCostEstimate } from "./api";

export interface HighCostAsk {
  id: number;
  estimate: HighCostEstimate;
  /** What it is for, in the player's words (their prompt). */
  what: string;
  resolve(ok: boolean): void;
}

export const highCostStore = createStore<HighCostAsk | null>(null);

let seq = 0;

/** Ask the player; resolves false if they cancel (or another ask replaces this one). */
export function askHighCost(estimate: HighCostEstimate, what: string): Promise<boolean> {
  return new Promise((resolve) => {
    highCostStore.get()?.resolve(false);
    const id = ++seq;
    highCostStore.set({
      id,
      estimate,
      what,
      resolve: (ok) => {
        if (highCostStore.get()?.id === id) highCostStore.set(null);
        resolve(ok);
      },
    });
  });
}

/** Copy for a declined confirmation (nothing ran, nothing billed). */
export const DECLINED_COPY = "Not started, so nothing was spent.";
