/**
 * World-fill art review renders: decoration species contact sheets (grouped by category, on a
 * ground plane), the waterfall and the floating island. Software renderer only; writes PNGs to
 * docs/design/world-fill/.
 *
 *   cd packages/procgen && npx tsx --conditions=@buildparty/source scripts/world-fill-renders.ts [only]
 *
 * `only` (optional) is a substring filter on the output file names. `LOD=1` renders a LOD level.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { build } from "../src/recipes/registry.js";
import { DECOR_INFO, DECOR_SPECIES, type DecorCategory } from "../src/recipes/decor.js";
import { MeshBuilder } from "../src/mesh/builder.js";
import { disc } from "../src/mesh/primitives.js";
import { matte } from "../src/recipes/palette.js";
import { previewItemsFromBuilt, renderPreview, type PreviewImage, type PreviewItem } from "../src/preview/render.js";
import { encodePng } from "../src/preview/png.js";
import { IDENTITY, mul, translation } from "../src/mesh/matrix.js";
import { drawText } from "./font.js";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "..", "docs", "design", "world-fill");
mkdirSync(outDir, { recursive: true });
const only = process.argv[2] ?? "";
const LOD = Number(process.env["LOD"] ?? 0);
const want = (f: string) => !only || f.includes(only);

const png = (img: PreviewImage): Buffer => Buffer.from(encodePng(img.rgba, img.width, img.height, (d) => deflateSync(d, { level: 9 })));

function ground(radius: number, colour = "#9CC46E"): PreviewItem {
  const b = new MeshBuilder(1);
  b.jitterAmount = 0.01;
  b.mat("ground", matte(null, colour));
  disc(b, radius, 28, -0.005);
  return { mesh: b.build({ gradient: false }), matrix: IDENTITY.slice(), receiver: true };
}

function items(kind: string, params: Record<string, unknown>, seed = 7): { items: PreviewItem[]; tris: number[] } {
  const built = build({ kind, seed, params });
  return { items: previewItemsFromBuilt(built, { lod: LOD }), tris: built.stats.lodTriangles };
}

const OPTS = { translucency: true } as const;

function compose(cells: { label: string; sub: string; img: PreviewImage }[], cols: number, size: number, title: string, file: string): void {
  const LABEL = 24;
  const rows = Math.ceil(cells.length / cols);
  const W = cols * size, H = rows * (size + LABEL) + 30;
  const rgba = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) rgba.set([42, 27, 78, 255], i * 4);
  drawText(rgba, W, H, title, 8, 8, [255, 231, 168], 2);
  cells.forEach((c, i) => {
    const x0 = (i % cols) * size, y0 = Math.floor(i / cols) * (size + LABEL) + 30;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const s = (y * size + x) * 4, d = ((y0 + y) * W + x0 + x) * 4;
      const a = c.img.rgba[s + 3]! / 255;
      for (let k = 0; k < 3; k++) rgba[d + k] = Math.round(c.img.rgba[s + k]! * a + rgba[d + k]! * (1 - a));
    }
    drawText(rgba, W, H, c.label.toUpperCase().slice(0, 22), x0 + 4, y0 + size + 3, [255, 240, 220], 2);
    drawText(rgba, W, H, c.sub, x0 + 4, y0 + 4, [60, 40, 90], 1);
  });
  writeFileSync(join(outDir, file), png({ width: W, height: H, rgba }));
  console.log(`wrote ${file} (${W}x${H})`);
}

// ------------------------------------------------------------------------------------------------
// Decoration sheets
// ------------------------------------------------------------------------------------------------

const groups: [string, DecorCategory[], number][] = [
  ["decor-trees.png", ["tree"], 5],
  ["decor-bushes-ground.png", ["bush", "ground"], 6],
  ["decor-rocks-logs.png", ["rock", "log"], 5],
  ["decor-specials-landmarks.png", ["special", "landmark"], 5],
];
const table: string[] = [];
for (const [file, cats, cols] of groups) {
  if (!want(file)) continue;
  const SIZE = 300;
  const cells = DECOR_SPECIES.filter((s) => cats.includes(DECOR_INFO[s].category)).map((s) => {
    const theme = s === "snowy-pine" || s === "snowy-bush" || s === "snowman" || s === "frozen-rock" || s === "ice-shard" || s === "snow-tuft" ? "winter" : s === "crystal-tree" || s === "antenna" || s === "cargo-crate" ? "scifi" : "medieval";
    const r = items("decor", { species: s, theme });
    const info = DECOR_INFO[s];
    const g = ground(Math.max(info.radius * 1.5, info.height * 0.5, 0.6));
    const img = renderPreview([g, ...r.items], { yawDeg: 32, pitchDeg: 22, margin: 0.06 }, SIZE, OPTS);
    table.push(`${s.padEnd(16)} ${r.tris.join("/")}`);
    return { label: s, sub: `${r.tris.join("/")} TRIS`, img };
  });
  compose(cells, cols, SIZE, `DECORATION SPECIES - ${cats.join(" + ").toUpperCase()}${LOD ? ` (LOD${LOD})` : ""}`, LOD ? file.replace(".png", `-lod${LOD}.png`) : file);
}
if (table.length) console.log(table.join("\n"));

// ------------------------------------------------------------------------------------------------
// Waterfall and island
// ------------------------------------------------------------------------------------------------

function views(file: string, kind: string, params: Record<string, unknown>, cams: { yaw: number; pitch: number; label: string }[], size: [number, number], groundR: number): void {
  if (!want(file)) return;
  try {
    const r = items(kind, params);
    const g = ground(groundR);
    const cells = cams.map((c) => ({ label: c.label, sub: `${r.tris.join("/")} TRIS`, img: renderPreview([g, ...r.items], { yawDeg: c.yaw, pitchDeg: c.pitch, margin: 0.04 }, size[0], OPTS) }));
    compose(cells, cams.length, size[0], `${kind.toUpperCase()} ${JSON.stringify(params).replace(/[{}"]/g, "").toUpperCase()}`, file);
  } catch (e) {
    console.error(`FAILED ${file}: ${(e as Error).message}`);
  }
}

views("waterfall-pool.png", "waterfall", { flow: "sheet", base: "pool" }, [{ yaw: 35, pitch: 22, label: "iso" }, { yaw: 0, pitch: 6, label: "front" }, { yaw: 90, pitch: 6, label: "side" }], [520, 520], 9);
views("waterfall-strands.png", "waterfall", { flow: "strands", base: "pool", height: 14, width: 5 }, [{ yaw: 35, pitch: 22, label: "strands iso" }, { yaw: 0, pitch: 6, label: "strands front" }], [520, 520], 9);
views("waterfall-curtain.png", "waterfall", { flow: "curtain", base: "mist", lip: "none", height: 14 }, [{ yaw: 35, pitch: 18, label: "curtain mist" }, { yaw: 0, pitch: 4, label: "front" }], [460, 460], 6);
views("floating-island.png", "floating-island", { chains: false }, [{ yaw: 30, pitch: 16, label: "3/4 view" }], [900, 900], 26);
views("floating-island-side.png", "floating-island", {}, [{ yaw: 90, pitch: 2, label: "side" }, { yaw: 200, pitch: 12, label: "back 3/4" }], [640, 640], 26);
views("floating-island-variants.png", "floating-island", { theme: "winter", chains: true, islets: 4, radius: 7, altitude: 12 }, [{ yaw: 30, pitch: 18, label: "winter chains" }], [640, 640], 20);

void mul;
void translation;
