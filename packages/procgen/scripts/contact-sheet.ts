/**
 * Renders every recipe example and library prefab to PNG thumbnails plus contact sheets in
 * packages/procgen/out/ (gitignored). Uses the package's own CPU renderer; Node only for files/zlib.
 *
 *   pnpm --filter @buildparty/procgen run contact-sheet [filter]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { RECIPE_DEFINITIONS, build } from "../src/recipes/registry.js";
import { previewItemsFromBuilt, renderPreview, type PreviewImage } from "../src/preview/render.js";
import { encodePng } from "../src/preview/png.js";
import { PREFABS } from "../src/library/catalogue.js";
import { drawText } from "./font.js";

const here = dirname(fileURLToPath(import.meta.url));
// compiled to out/.build/scripts -> package root is three levels up
const root = join(here, "..", "..", "..");
const outDir = join(root, "out");
const thumbs = join(outDir, "thumbs");
mkdirSync(thumbs, { recursive: true });

const filter = process.argv[2] ?? "";
const SIZE = Number(process.env["SHEET_SIZE"] ?? 240);
const LABEL = 22;

interface Cell {
  label: string;
  sub: string;
  img: PreviewImage;
}

const FLAT_KINDS = new Set(["path", "race-track", "village", "scatter", "farm", "spawn-pad"]);

function png(img: PreviewImage): Buffer {
  return Buffer.from(encodePng(img.rgba, img.width, img.height, (d) => deflateSync(d, { level: 9 })));
}

const cells: Cell[] = [];
const t0 = Date.now();
const add = (label: string, _sub: string, recipe: { kind: string; params?: Record<string, unknown>; seed?: number }, opts: { clip?: string; time?: number; yaw?: number; pitch?: number } = {}) => {
  if (filter && !label.includes(filter)) return;
  try {
    addOne(label, recipe, opts);
  } catch (e) {
    console.error(`FAILED ${label}: ${(e as Error).message}`);
    failures++;
  }
};
let failures = 0;
const addOne = (label: string, recipe: { kind: string; params?: Record<string, unknown>; seed?: number }, opts: { clip?: string; time?: number; yaw?: number; pitch?: number }) => {
  const built = build({ kind: recipe.kind, seed: recipe.seed ?? 7, params: recipe.params ?? {} });
  const flat = FLAT_KINDS.has(recipe.kind);
  const img = renderPreview(previewItemsFromBuilt(built, opts.clip ? { clip: opts.clip, time: opts.time ?? 0 } : {}), { yawDeg: opts.yaw ?? 35, pitchDeg: opts.pitch ?? (flat ? 52 : 24) }, SIZE);
  const name = label.replace(/[^a-z0-9-]+/gi, "_");
  writeFileSync(join(thumbs, `${name}.png`), png(img));
  cells.push({ label, sub: `${built.stats.triangles} TRIS  ${built.stats.entities} ENT`, img });
};

for (const def of RECIPE_DEFINITIONS) {
  for (const [ex, params] of Object.entries(def.examples)) add(`${def.kind}-${ex}`, "", { kind: def.kind, params: params as Record<string, unknown> });
}
// animation poses
add("pose-castle-bridge-raised", "", { kind: "castle", params: { towers: 4 } }, { clip: "bridge-raise", time: 2.5, yaw: 20 });
add("pose-dragon-flap", "", { kind: "creature", params: { variant: "dragon" } }, { clip: "flap", time: 0.25 });
add("pose-chest-open", "", { kind: "chest", params: {} }, { clip: "chest-open", time: 1 });
add("pose-horse-gallop", "", { kind: "creature", params: { variant: "horse" } }, { clip: "gallop", time: 0.15 });
add("pose-ferris", "", { kind: "ride", params: { variant: "ferris-wheel" } }, { clip: "spin", time: 3 });

if (failures) process.exitCode = 1;
console.log(`rendered ${cells.length} thumbnails in ${Date.now() - t0} ms (${PREFABS.length} library prefabs)`);

function sheet(list: Cell[], cols: number, file: string): void {
  const rows = Math.ceil(list.length / cols);
  const cw = SIZE, ch = SIZE + LABEL;
  const W = cols * cw, H = rows * ch + 30;
  const rgba = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    rgba[i * 4] = 42;
    rgba[i * 4 + 1] = 27;
    rgba[i * 4 + 2] = 78;
    rgba[i * 4 + 3] = 255;
  }
  drawText(rgba, W, H, "BUILD PARTY PROCGEN - ORIGINAL PROCEDURAL ASSETS", 8, 8, [255, 231, 168], 2);
  list.forEach((c, i) => {
    const x0 = (i % cols) * cw, y0 = Math.floor(i / cols) * ch + 30;
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const s = (y * SIZE + x) * 4, d = ((y0 + y) * W + x0 + x) * 4;
        rgba[d] = c.img.rgba[s]!;
        rgba[d + 1] = c.img.rgba[s + 1]!;
        rgba[d + 2] = c.img.rgba[s + 2]!;
        rgba[d + 3] = 255;
      }
    }
    drawText(rgba, W, H, c.label.slice(0, 19), x0 + 4, y0 + SIZE + 2, [255, 240, 220], 2);
    drawText(rgba, W, H, c.sub, x0 + 4, y0 + 6, [60, 40, 90], 1);
  });
  writeFileSync(join(outDir, file), png({ width: W, height: H, rgba }));
  console.log(`wrote ${join(outDir, file)} (${W}x${H})`);
}

sheet(cells, 10, filter ? `contact-sheet-${filter}.png` : "contact-sheet.png");
// pages of 12 for close inspection
for (let p = 0; p * 12 < cells.length; p++) sheet(cells.slice(p * 12, p * 12 + 12), 4, `page-${String(p + 1).padStart(2, "0")}${filter ? `-${filter}` : ""}.png`);
