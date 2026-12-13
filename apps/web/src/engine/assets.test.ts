import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { encodeGlb, readGlbJson } from "./glb";
import { buildPlaceholder, placeholderKind } from "./placeholders";
import { CHUNK_CELLS, chunkCount, chunksForDirtyRects } from "./terrainMesh";
import { ALBEDO_VARS, DEFAULT_ALBEDOS, DEFAULT_PLAYERS, DEFAULT_RIGS, RIG_VARS, readPaletteFromCss } from "./palette";

describe("placeholder MeshProvider data and the GLB path", () => {
  it("placeholders have named parts with material slots and valid buffers", () => {
    const m = buildPlaceholder("tower");
    expect(m.parts.length).toBeGreaterThan(0);
    for (const p of m.parts) {
      expect(p.name).toBeTruthy();
      expect(p.slot).toBeTruthy();
      expect(p.positions.length % 3).toBe(0);
      if (p.indices) {
        expect(p.indices.length % 3).toBe(0);
        expect(Math.max(...p.indices)).toBeLessThan(p.positions.length / 3);
      } else expect((p.positions.length / 3) % 3).toBe(0);
      if (p.colors) expect(p.colors.length / 4).toBe(p.positions.length / 3);
    }
  });
  it("kind follows name/tags first, then type", () => {
    expect(placeholderKind({ entityType: "structure", name: "East tower", assets: {} as never, tags: [] })).toBe("tower");
    expect(placeholderKind({ entityType: "prop", name: "Treasure chest", assets: {} as never, tags: [] })).toBe("chest");
  });
  it("encodes a valid GLB 2.0 container", () => {
    const bytes = encodeGlb(buildPlaceholder("rock"));
    const dv = new DataView(bytes);
    expect(dv.getUint32(0, true)).toBe(0x46546c67);
    expect(dv.getUint32(4, true)).toBe(2);
    expect(dv.getUint32(8, true)).toBe(bytes.byteLength);
    expect(bytes.byteLength % 4).toBe(0);
    const json = readGlbJson(bytes);
    expect(json.asset.version).toBe("2.0");
    expect(json.meshes.length).toBeGreaterThan(0);
  });
});

describe("terrain chunking", () => {
  const hf = { resolution: 257, size: 512 };
  it("splits the heightfield into CHUNK_CELLS chunks", () => {
    expect(CHUNK_CELLS).toBe(32);
    expect(chunkCount(hf)).toBe(8);
  });
  it("an edit rebuilds only the chunks it touches (with a one-cell margin)", () => {
    expect(chunksForDirtyRects(hf, [[-1, -1, 1, 1]])).toEqual([
      [3, 3],
      [4, 3],
      [3, 4],
      [4, 4],
    ]);
    expect(chunksForDirtyRects(hf, [[-250, -250, -240, -240]])).toEqual([[0, 0]]);
    expect(chunksForDirtyRects(hf, [[200, 200, 300, 300]])).toEqual([[7, 7]]);
    expect(chunksForDirtyRects(hf, [])).toEqual([]);
  });
});

describe("palette mirrors tokens.css", () => {
  const css = readFileSync(fileURLToPath(new URL("../styles/tokens.css", import.meta.url)), "utf8");
  const rootBlock = css.slice(css.indexOf(":root"), css.indexOf("[data-time-of-day"));
  const value = (block: string, name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(block)?.[1]?.trim();
  it("albedos default to the token values", () => {
    for (const [k, v] of Object.entries(ALBEDO_VARS)) {
      const tok = value(rootBlock, v);
      if (tok?.startsWith("#")) expect(DEFAULT_ALBEDOS[k as keyof typeof DEFAULT_ALBEDOS].toUpperCase(), `${k} ${v}`).toBe(tok.toUpperCase());
    }
  });
  it("player colours, names and shapes match the --player-N tokens", () => {
    for (const p of DEFAULT_PLAYERS) {
      expect(value(rootBlock, `--player-${p.slot}`)?.toUpperCase()).toBe(p.colour.toUpperCase());
      expect(value(rootBlock, `--player-${p.slot}-name`)).toBe(`"${p.name}"`);
      expect(value(rootBlock, `--player-${p.slot}-shape`)).toBe(`"${p.shape}"`);
    }
  });
  it("the sunset rig matches [data-time-of-day=sunset]", () => {
    const i = css.indexOf('[data-time-of-day="sunset"]');
    const block = css.slice(i, css.indexOf("}", i));
    for (const [k, v] of Object.entries(RIG_VARS)) {
      const tok = value(block, v);
      const ours = (DEFAULT_RIGS.sunset as unknown as Record<string, unknown>)[k];
      if (tok?.startsWith("#") && typeof ours === "string") expect(ours.toUpperCase(), `${k} ${v}`).toBe(tok.toUpperCase());
    }
  });
  it("readPaletteFromCss falls back to defaults without a document", () => {
    expect(readPaletteFromCss(undefined).players).toHaveLength(8);
  });
});
