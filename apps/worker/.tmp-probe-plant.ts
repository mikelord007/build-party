import { build, builtToGlb, contentHashSync } from "@buildparty/procgen";
for (const theme of ["tropical", "scifi", "winter", "underwater", "medieval"]) for (const variant of ["bush", "palm", "oak", "pine"]) {
  try {
  const b = build({ kind: "plant", params: { variant, theme } } as never, { lods: true, rootId: "probe" } as never);
  const glb = builtToGlb(b, { lod: 1 });
  console.log(theme, variant, b.recipeHash.slice(7, 15), contentHashSync(glb).slice(7, 15), JSON.stringify(b.stats.bounds), b.stats.triangles, Object.keys(b.materials ?? {}));
  } catch (e) { console.log(theme, variant, String(e).slice(0, 100)); }
}
