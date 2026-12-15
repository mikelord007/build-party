import { loadFont } from "@remotion/fonts";
import { staticFile } from "remotion";

// The app's own fonts (SIL OFL 1.1), copied from the @fontsource packages into public/fonts.
// loadFont() blocks rendering until each face has loaded.
const faces: Array<[family: string, file: string, weight: string]> = [
  ["Fredoka", "fredoka-latin-500-normal.woff2", "500"],
  ["Fredoka", "fredoka-latin-600-normal.woff2", "600"],
  ["Fredoka", "fredoka-latin-700-normal.woff2", "700"],
  ["Figtree", "figtree-latin-500-normal.woff2", "500"],
  ["Figtree", "figtree-latin-600-normal.woff2", "600"],
  ["Figtree", "figtree-latin-700-normal.woff2", "700"],
  ["JetBrains Mono", "jetbrains-mono-latin-500-normal.woff2", "500"],
];

let started = false;
export const ensureFonts = () => {
  if (started) return;
  started = true;
  for (const [family, file, weight] of faces) {
    loadFont({ family, url: staticFile(`fonts/${file}`), weight, display: "block" }).catch((err) => {
      console.error("Font failed to load", file, err);
    });
  }
};
