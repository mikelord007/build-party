import { composePrefabTool } from "./compose-prefab.js";
import { composeShapesTool } from "./compose-shapes.js";
import { generateStructureTool } from "./generate-structure.js";
import { inspectWorldTool } from "./inspect-world.js";
import { optimiseModelTool } from "./optimise-model.js";
import { renderPreviewTool } from "./render-preview.js";
import { scatterInstancesTool } from "./scatter-instances.js";
import { simulateTool } from "./simulate.js";
import type { ToolImpl } from "./types.js";
import { validateAssetTool } from "./validate-asset.js";

type AnyTool = ToolImpl<never, unknown>;

/** Every tool the runner can execute, by name (versions must match contracts.ts). */
export const TOOL_REGISTRY: Record<string, AnyTool> = {
  generateStructure: generateStructureTool as unknown as AnyTool,
  scatterInstances: scatterInstancesTool as unknown as AnyTool,
  composePrefab: composePrefabTool as unknown as AnyTool,
  composeShapes: composeShapesTool as unknown as AnyTool,
  optimiseModel: optimiseModelTool as unknown as AnyTool,
  validateAsset: validateAssetTool as unknown as AnyTool,
  renderPreview: renderPreviewTool as unknown as AnyTool,
  simulate: simulateTool as unknown as AnyTool,
  inspectWorld: inspectWorldTool as unknown as AnyTool,
};
