# Engine seams: the MeshProvider contract

The renderer (`createWorldView`) never builds or loads content on its own. Geometry comes from a
`MeshProvider` (`sources.ts`); the sandbox wires `ProcgenMeshProvider` (`procgenMeshes.ts`) over
a `RecipeStore`, falling back to `PlaceholderMeshProvider` for anything it does not know.

## Request

```ts
interface MeshRequest {
  entityId?: string;        // entity, or instancing-batch entity (`<root>-batch-<kind>`)
  entityType; name; assets; bounds; material; tags;
}
```

`entityId` is what lets a provider find context-built assets. Procgen output depends on the recipe
**and** its build context (terrain draping, root position, keep-outs, corridors), so a recipe hash
alone does not identify geometry.

## Result

```ts
type ResolvedMesh =
  | { kind: "mesh"; cacheKey; data: MeshData; lods?: { cacheKey; data }[]; animations?: AnimationSet }
  | { kind: "glb";  cacheKey; bytes: ArrayBuffer; fitToBounds?; colourSpace?: "linear" | "srgb" }
  | { kind: "none"; cacheKey; animations?: AnimationSet };
interface MeshProvider { keyFor(req): string; resolve(req): Promise<ResolvedMesh>; release?(cacheKey): void }
```

- **`cacheKey` is the GPU sharing key.** Equal keys must mean identical geometry. The renderer keeps
  one GPU copy per key with a reference count (`EntityView.cacheStats()`), destroys the GPU meshes
  when the count reaches zero, then calls `provider.release(cacheKey)` so the provider can drop its
  CPU copy. Procgen keys: `pg:<recipeHash>[@<rootId>]:<meshKey>`. The `@rootId` salt is present only
  for contextual assets (village, path, scatter), so the 4 castle towers share one key but two
  forests never do. LOD levels use `<cacheKey>#lod<n>`.
- **`MeshData`** is a list of parts, one per material group. Each `MeshPart` has `positions`,
  `normals`, RGBA8 `colors`, `indices`, and a `slot` (the entity material colour that tints it).
  - Final albedo = slot colour x vertex colour, both sRGB (`colourSpace` defaults to `"srgb"` and is
    decoded on the GPU).
  - If the entity does not set the slot, `defaultColour` is used (the procgen material colour).
  - `vertexColourOnly` parts ignore the slot.
  - `finish` (matte / shiny / glowing) and `opacity` come from the procgen material.
  - Recolouring a slot swaps cached materials and never touches geometry.
- **`lods`** are lower levels of detail (LOD1, LOD2). Entities switch levels by camera distance:
  - LOD1 beyond max(45 m, 6 x radius), LOD2 beyond max(110 m, 14 x radius);
  - 10% hysteresis;
  - levels that save less than 8% of the triangles are skipped.

  Instanced tiles switch at 70 m and 150 m.
- **`animations`** are returned on an asset's **root** request: procgen clips (rotate / swing / spin
  / move / bob / pulse tracks on part keys), the rest pose per part, `partIds` (part key to entity
  id) and `defaultClip`.
  - The renderer evaluates the clips itself (`animation.ts`) and poses the part entities.
  - Under reduced motion, loops hold the rest pose and one-shots jump to their end pose.
  - The authority can pick a clip, pin its time or override a root transform through the optional
    `PlayerSource.entityStates()` seam (mounts, the drawbridge).
- **`glb`** carries binary glTF.
  - With `colourSpace: "linear"` (glTF spec; the procgen GLB writer), COLOR_0 is linear and the
    GLB's own baseColorFactor is kept.
  - With `"srgb"` or unset (legacy placeholder bytes), COLOR_0 is sRGB and the part is recoloured
    from the entity.
  - Model-hash assets (`assets.model`) take this path.
- **`none`** means there is nothing to draw: a group root, or an instancing-batch entity whose
  instances are drawn by `InstanceView`.

## Instancing

`InstanceBatch` (the `WorldSource` snapshot) carries:

- world matrices, with optional `tints` (u8 RGB per instance) and the batch `entityId`;
- the provider resolves the batch mesh and its LODs from the `entityId`.

Per-instance tint rides in the matrices' unused w components and is applied in a custom
`transformInstancingVS` chunk. The CPU keeps clean matrices for picking and culling.

## Where assets come from

`RecipeStore.register(builtAsset, { contextual })` indexes every part entity and batch entity of a
procgen `BuiltAsset`. `registerModel(hash, bytes)` serves `assets.model` GLBs.

- **Sandbox:** the showcase fixture builds once and registers everything, so nothing is built twice.
- **Network clients:** they will need the recipe *and* its build context, or the context-free
  recipe plus a terrain snapshot, to rebuild contextual assets. See the main report for the
  protocol and procgen requests.

Procgen is imported as types only in the engine. The generators live in the lazily loaded sandbox
chunk.
