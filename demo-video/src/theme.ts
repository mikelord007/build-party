// Design tokens for the demo video. Hex values are the real ones from
// apps/web/src/styles/tokens.css (copied, not imported: this project is independent).

export const C = {
  dusk950: "#140C22",
  dusk900: "#1E1430",
  dusk800: "#251937",
  dusk700: "#30224A",
  dusk600: "#40305E",
  dusk500: "#57467A",
  cream: "#FFF6E9",
  paperSunken: "#F5E8D4",
  ink: "#2B1A3F",
  textSecondary: "#CFC3DC",
  coral: "#FF6B4A",
  coral300: "#FFA58F",
  coral600: "#E04E2E",
  coral700: "#B8361C",
  teal: "#16B8A6",
  teal300: "#7FE0D4",
  teal600: "#0E9488",
  teal700: "#0A7269",
  gold: "#FFC24B",
  gold300: "#FFE27A",
  gold700: "#8A5A00",
  violet: "#8263D9",
  violet300: "#B9A6F0",
  violet700: "#5B40AE",
  success: "#3DD68C",
  plateOutline: "rgba(255, 246, 233, 0.18)",
  scrim: "rgba(20, 12, 34, 0.55)",
} as const;

export const FONT = {
  display: '"Fredoka", ui-rounded, system-ui, sans-serif',
  text: '"Figtree", system-ui, sans-serif',
  mono: '"JetBrains Mono", ui-monospace, monospace',
} as const;

/** Type scale at 1080p: [px, lineHeight, family, weight, letterSpacing]. */
export const TYPE = {
  hero: { fontSize: 148, lineHeight: 1.0, fontFamily: FONT.display, fontWeight: 700, letterSpacing: "-0.01em" },
  title: { fontSize: 84, lineHeight: 1.05, fontFamily: FONT.display, fontWeight: 600, letterSpacing: "-0.01em" },
  heading: { fontSize: 52, lineHeight: 1.1, fontFamily: FONT.display, fontWeight: 600, letterSpacing: "-0.01em" },
  prompt: { fontSize: 40, lineHeight: 1.25, fontFamily: FONT.text, fontWeight: 600 },
  caption: { fontSize: 38, lineHeight: 1.3, fontFamily: FONT.text, fontWeight: 600 },
  label: { fontSize: 30, lineHeight: 1.1, fontFamily: FONT.display, fontWeight: 600 },
  body: { fontSize: 26, lineHeight: 1.35, fontFamily: FONT.text, fontWeight: 500 },
  kicker: { fontSize: 22, lineHeight: 1.0, fontFamily: FONT.display, fontWeight: 600, letterSpacing: "0.12em", textTransform: "uppercase" as const },
  mono: { fontSize: 22, lineHeight: 1.3, fontFamily: FONT.mono, fontWeight: 500 },
} as const;

export const LEDGE = `0 6px 0 ${C.dusk950}`;
export const LEDGE_LG = `0 10px 0 ${C.dusk950}`;
export const PANE_SHADOW = `0 10px 0 ${C.dusk950}, 0 24px 64px rgba(10, 5, 20, 0.55)`;
export const TEXT_SHADOW = "0 4px 0 rgba(20, 12, 34, 0.45)";

export const SAFE = { left: 96, right: 96, top: 64, bottom: 72 } as const;

export type PlayerId = "manu" | "sam";
export const PLAYERS: Record<PlayerId, { name: string; color: string; on: string; shape: "circle" | "triangle" }> = {
  // Defaults from the game's player-colour slots. Override if the recorded avatars differ.
  manu: { name: "Manu", color: "#F04C12", on: C.dusk900, shape: "circle" },
  sam: { name: "Manu's friend", color: "#FBC82A", on: C.dusk900, shape: "triangle" },
};
