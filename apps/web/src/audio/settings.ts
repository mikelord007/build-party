/**
 * Sound settings that live beside the shared HUD settings (`muted`, `effects`, `ambience` stay in
 * lib/settings so the existing mute button and sliders keep working): master volume, music volume,
 * music / ambience mutes and "Reduce sound" (quieter, no footsteps / ambience loops, essential cues
 * only). Persisted in localStorage (v2; v1 values for volume and reduce-sound are carried over, the
 * music level is reset to the new default because the music engine is new).
 */
import { createStore } from "../lib/store";

export interface SoundSettings {
  volume: number;
  music: number;
  musicMuted: boolean;
  ambienceMuted: boolean;
  reduceSound: boolean;
}

/** Music 0.5 -> about -19 dBFS average with the default master volume. */
export const DEFAULT_SOUND: SoundSettings = { volume: 0.8, music: 0.5, musicMuted: false, ambienceMuted: false, reduceSound: false };

const KEY = "bp.sound.v2";
const OLD_KEY = "bp.sound.v1";

type Store = Pick<Storage, "getItem" | "setItem">;

function storage(): Store | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadSound(st: Store | null = storage()): SoundSettings {
  try {
    const raw = st?.getItem(KEY);
    if (raw) return { ...DEFAULT_SOUND, ...(JSON.parse(raw) as Partial<SoundSettings>) };
    const old = st?.getItem(OLD_KEY);
    if (old) {
      const o = JSON.parse(old) as Partial<SoundSettings>;
      return { ...DEFAULT_SOUND, ...(typeof o.volume === "number" ? { volume: o.volume } : {}), ...(typeof o.reduceSound === "boolean" ? { reduceSound: o.reduceSound } : {}) };
    }
  } catch {
    /* corrupt */
  }
  return DEFAULT_SOUND;
}

export const soundStore = createStore<SoundSettings>(loadSound());

export function updateSound(patch: Partial<SoundSettings>, st: Store | null = storage()): void {
  soundStore.set((s) => ({ ...s, ...patch }));
  try {
    st?.setItem(KEY, JSON.stringify(soundStore.get()));
  } catch {
    /* private mode */
  }
}
