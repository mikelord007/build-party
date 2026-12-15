/**
 * @buildparty/procgen — procedural asset source and curated starter library.
 *
 * Deterministic from (recipe, seed): `build(recipe)` gives an EntityContent-conformant part tree
 * with meshes, LODs, anchors, collision and clips; `buildToGlb(recipe)` gives validated GLB bytes
 * plus a manifest. The library (`searchAssets`, `getPrefab`, `createPrefabResolver`) wraps recipes
 * as named prefabs. Pure isomorphic TypeScript (no DOM, no Node APIs).
 */
export * from "./errors.js";

// Mesh toolkit and GLB
export * from "./mesh/index.js";
export * from "./glb/index.js";

// Recipes
export * from "./recipes/types.js";
export * from "./recipes/define.js";
export * from "./recipes/registry.js";
export * from "./recipes/animation.js";
export * from "./recipes/palette.js";
export { assemble, LOD_DETAILS, lodMesh, DESIGN_BUDGETS, encodeCollisionMesh, makeCollisionMesh, type BudgetClass } from "./recipes/assemble.js";
export { childId, BUILTIN_BEHAVIOURS, builtinBehaviourDoc, builtinBehaviourRef, behaviour, type BuiltinBehaviour } from "./recipes/common.js";
export { castleRecipe, towerRecipe, gateRecipe, wallRecipe, bridgeRecipe, CASTLE_STYLES, CastleParams, BridgeParams } from "./recipes/castle.js";
export { houseRecipe, villagePropRecipe, villageRecipe, HOUSE_VARIANTS, VILLAGE_PROPS, HouseParams, VillagePropParams, VillageParams } from "./recipes/village.js";
export { plantRecipe, rockRecipe, scatterRecipe, PLANT_KINDS, ROCK_KINDS, themedPlant, PlantParams, RockParams, ScatterParams } from "./recipes/vegetation.js";
export { pathRecipe, raceTrackRecipe, trackGeometry, PathParams, RaceTrackParams } from "./recipes/track.js";
export {
  obstacleRecipe,
  farmRecipe,
  rideRecipe,
  spawnPadRecipe,
  questPropRecipe,
  OBSTACLE_VARIANTS,
  CROPS,
  CROP_STAGES,
  QUEST_PROPS,
  ObstacleParams,
  FarmParams,
  RideParams,
  SpawnPadParams,
  QuestPropParams,
} from "./recipes/play.js";
export { shapesRecipe, buildShapes, shapesBounds, partCorners, partMatrix, ShapePart, ShapesParams, SHAPE_KINDS, SHAPE_MATERIALS, SHAPES_LIMITS, type ShapeKind, type ShapeMaterial } from "./recipes/shapes.js";
export { decorRecipe, decorMesh, DECOR_SPECIES, DECOR_INFO, DecorParams, DecorSpeciesSchema, type DecorSpecies, type DecorSpeciesInfo, type DecorCategory } from "./recipes/decor.js";
export * from "./decor/index.js";
export { floatingIslandRecipe, FloatingIslandParams } from "./recipes/island.js";
export { waterfallRecipe, drawFall, fallReach, waterMats, WaterfallParams, WATERFALL_FLOWS, WATERFALL_BASES, type WaterfallFlow, type WaterfallBase, type FallOptions } from "./recipes/water.js";
export { groundSampler, ribbonMesh, ribbonEdges, type Ground, type RibbonOptions } from "./recipes/ribbon.js";

// Export
export * from "./export.js";

// Library
export * from "./library/catalogue.js";
export * from "./library/resolver.js";
export {
  LIBRARY_RECIPES,
  PLAYER_COLOURS,
  AVATAR_BODIES,
  AVATAR_HATS,
  AVATAR_FACES,
  AVATAR_HEIGHT,
  NPC_VARIANTS,
  CREATURES,
  PICKUPS,
  VEHICLES,
  avatarRecipe,
  npcRecipe,
  creatureRecipe,
  chestRecipe,
  pickupRecipe,
  vehicleRecipe,
  flagRecipe,
  AvatarParams,
  NpcParams,
  CreatureParams,
  ChestParams,
  PickupParams,
  VehicleParams,
  FlagParams,
} from "./library/recipes.js";

// Preview (software rasteriser + PNG)
export * from "./preview/render.js";
export { encodePng, crc32 } from "./preview/png.js";

// Utilities
export { sha256Bytes, sha256HexSync, contentHashSync, contentHashOfJsonSync } from "./util/sha256.js";
export * as dmath from "./util/dmath.js";
