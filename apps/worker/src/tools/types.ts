import type { z } from "zod";
import type { ToolContext } from "../runtime/context.js";
import type { InlineTerrain, WorldContext } from "../world/world.js";

export interface ToolEnv {
  /** The pinned world (mount) or, without one, an inline world from `terrain` args. Cached per job. */
  world(inline?: z.output<typeof InlineTerrain>): Promise<WorldContext>;
  /** Record the Blender version used (reported in job-output.json). */
  noteBlender(version: string | null): void;
}

export interface ToolImpl<A = unknown, R = unknown> {
  name: string;
  version: number;
  args: z.ZodType<A>;
  result: z.ZodType<R>;
  run(ctx: ToolContext, args: A, env: ToolEnv): Promise<R>;
}
