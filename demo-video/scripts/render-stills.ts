// npm run stills -- [outDir] [--scale=0.5]
// Renders a few representative frames of every scene (one bundle, many stills) for review.

import { mkdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bundle } from "@remotion/bundler";
import { renderStill, selectComposition } from "@remotion/renderer";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const outDir = resolve(
  args.find((a) => !a.startsWith("--")) ?? join(root, "out", "stills"),
);
const scale = Number(
  args.find((a) => a.startsWith("--scale="))?.slice(8) ?? "0.5",
);
const only = args
  .find((a) => a.startsWith("--only="))
  ?.slice(7)
  .split(",");
mkdirSync(outDir, { recursive: true });

// Fractions of each scene's length to sample.
const PICKS: Record<string, number[]> = {
  "Scene1-Hook": [0.2, 0.7],
  "Scene2-World": [0.08, 0.3, 0.75],
  "Scene3-Multiplayer": [0.05, 0.2, 0.45, 0.7, 0.88, 0.97],
  "Scene4-Infra": [0.1, 0.5],
  "Scene5-Branch": [0.15, 0.45, 0.85],
  "Scene6-Tractor": [0.15, 0.4, 0.8],
  "Scene7-BringBack": [0.03, 0.25, 0.7, 0.9],
  "Scene8-Race": [0.05, 0.6, 0.9],
  "Scene9-Close": [0.1, 0.6, 0.93],
};

const main = async () => {
  const serveUrl = await bundle({ entryPoint: join(root, "src", "index.ts") });
  for (const [id, picks] of Object.entries(PICKS)) {
    if (only && !only.includes(id)) continue;
    const composition = await selectComposition({
      serveUrl,
      id,
      inputProps: {},
    });
    for (const p of picks) {
      const frame = Math.min(
        composition.durationInFrames - 1,
        Math.round(composition.durationInFrames * p),
      );
      const output = join(
        outDir,
        `${id}-f${String(frame).padStart(4, "0")}.png`,
      );
      await renderStill({
        serveUrl,
        composition,
        frame,
        output,
        scale,
        imageFormat: "png",
        inputProps: composition.props,
      });
      console.log(output);
    }
  }
};
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
