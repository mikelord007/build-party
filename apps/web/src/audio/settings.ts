/**
 * Sound settings that live beside the shared HUD settings (`muted`, `effects`, `ambience` stay in
 * lib/settings so the existing mute button and sliders keep working): master volume, music and
 * "Reduce sound" (quieter, no footsteps / ambience loops, essential cues only).
 */
import { createStore } from "../lib/store";

export interface SoundSettings {
  volume: number;
  music: number;
  reduceSound: boolean;
}

export const DEFAULT_SOUND: SoundSettings = { volume: 0.8, music: 0.35, reduceSound: false };

const KEY = "bp.sound.v1";

function load(): SoundSettings {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null;
    return raw ? { ...DEFAULT_SOUND, ...(JSON.parse(raw) as Partial<SoundSettings>) } : DEFAULT_SOUND;
  } catch {
    return DEFAULT_SOUND;
  }
}

export const soundStore = createStore<SoundSettings>(load());

export function updateSound(patch: Partial<SoundSettings>): void {
  soundStore.set((s) => ({ ...s, ...patch }));
  try {
    localStorage.setItem(KEY, JSON.stringify(soundStore.get()));
  } catch {
    /* private mode */
  }
}
