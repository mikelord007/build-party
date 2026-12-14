/**
 * Sandbox boundary (security acceptance 8): the worker runs ONLY its fixed tool set. Tool names are
 * looked up as own properties of the registry, so prototype names never resolve to a function, and
 * the client refuses unknown tools before anything is uploaded or spawned.
 */
import { describe, expect, it } from "vitest";
import { runTool as clientRunTool } from "../src/client/worker-client.js";
import { TOOL_CONTRACTS } from "../src/contracts.js";
import { TOOL_REGISTRY } from "../src/tools/index.js";
import { makeJob, run, tempRoot } from "./helpers.js";

const HOSTILE_NAMES = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "eval", "Function", "require", "child_process", "sh", "runShell", "../tools/simulate"];

describe("worker tool allow-list", () => {
  it("the registry is exactly the fixed tool set and matches the contracts", () => {
    expect(Object.keys(TOOL_REGISTRY).sort()).toEqual(
      ["composePrefab", "composeShapes", "generateStructure", "inspectWorld", "optimiseModel", "renderPreview", "scatterInstances", "simulate", "validateAsset"].sort(),
    );
    expect(Object.keys(TOOL_CONTRACTS).sort()).toEqual(Object.keys(TOOL_REGISTRY).sort());
  });

  it("the runner refuses unknown and prototype-chain tool names (exit 2, unknownTool)", async () => {
    for (const tool of HOSTILE_NAMES) {
      const r = await run(await makeJob({ tool, args: {} }));
      expect(r.exitCode, tool).toBe(2);
      expect(r.output?.error?.code, tool).toBe(tool.length > 40 ? "invalidInput" : "unknownTool");
      expect(r.output?.files, tool).toEqual([]);
    }
  });

  it("the client refuses unknown tools before writing a job or spawning the runner", async () => {
    const root = tempRoot("client-refuse");
    for (const tool of HOSTILE_NAMES) {
      await expect(
        clientRunTool({ localJobRoot: root, bundlePath: "/definitely/not/used.mjs", jobId: "job_refused", tool: tool as never, args: {} as never, seed: 1 }),
        tool,
      ).rejects.toThrow(/unknown tool/);
    }
  });
});
