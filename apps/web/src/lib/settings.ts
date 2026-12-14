/** Per-user settings (spec 3.10), persisted locally and reflected on <html> data attributes. */
import { createStore } from "./store";

export interface Settings {
  /** null = follow the OS preference. */
  reducedMotion: boolean | null;
  reduceTransparency: boolean;
  biggerLabels: boolean;
  quality: "auto" | "smooth" | "pretty";
  lookSensitivity: number;
  invertY: boolean;
  leftHanded: boolean;
  muted: boolean;
  effects: number;
  ambience: number;
  controlsSeen: boolean;
  /** The one-time "Esc to release the mouse" hint was shown (Play pointer lock). */
  lockHintSeen: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  reducedMotion: null,
  reduceTransparency: false,
  biggerLabels: false,
  quality: "auto",
  lookSensitivity: 1,
  invertY: false,
  leftHanded: false,
  muted: false,
  effects: 0.8,
  ambience: 0.5,
  controlsSeen: false,
  lockHintSeen: false,
};

const KEY = "bp.settings.v1";

function load(): Settings {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null;
    return raw ? { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<Settings>) } : DEFAULT_SETTINGS;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export const settingsStore = createStore<Settings>(load());

export function updateSettings(patch: Partial<Settings>): void {
  settingsStore.set((s) => ({ ...s, ...patch }));
}

export function osPrefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function effectiveReducedMotion(s: Settings): boolean {
  return s.reducedMotion ?? osPrefersReducedMotion();
}

function apply(s: Settings): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (s.reducedMotion === null) root.removeAttribute("data-reduced-motion");
  else root.setAttribute("data-reduced-motion", String(s.reducedMotion));
  root.setAttribute("data-reduced-transparency", String(s.reduceTransparency));
  root.toggleAttribute("data-bigger-labels", s.biggerLabels);
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* private mode */
  }
}

if (typeof window !== "undefined") {
  apply(settingsStore.get());
  settingsStore.subscribe(() => apply(settingsStore.get()));
}
