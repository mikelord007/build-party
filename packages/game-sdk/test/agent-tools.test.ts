import { z } from "zod";
import { describe, expect, it } from "vitest";
import {
  checkTemplateParams,
  decodeToolArgs,
  lintStrictSchema,
  rulesFields,
  rulesToolSchema,
  TEMPLATE_IDS,
  TEMPLATE_TARGET_PARAM,
  templateCatalogueText,
  templateParamNames,
  templateToolSchema,
  toolFormSchema,
} from "../src/index.js";

describe("agent tool schemas (strict / portable)", () => {
  it("template, rules and document forms pass the strict lint with no union slots", () => {
    for (const s of [templateToolSchema(), rulesToolSchema(), toolFormSchema()]) {
      const json = z.toJSONSchema(s, { io: "input" }) as Record<string, unknown>;
      expect(lintStrictSchema(json)).toEqual([]);
      expect(JSON.stringify(json)).not.toMatch(/"anyOf"|"oneOf"|"\$ref"/);
    }
  });

  it("covers every template with a target parameter and documented params", () => {
    for (const id of TEMPLATE_IDS) {
      expect(templateParamNames(id)).toContain(TEMPLATE_TARGET_PARAM[id].param);
      expect(templateCatalogueText()).toContain(`- ${id}:`);
    }
    expect(templateParamNames("treasureHunt")).toEqual(expect.arrayContaining(["coins", "winCount", "chestTag", "policy"]));
    expect(rulesFields()).toEqual(expect.arrayContaining(["mode", "winCondition", "flightAllowed", "scoring.perCollectible"]));
    expect(rulesFields()).not.toContain("schemaVersion");
  });

  it("decodes arguments (bare words as strings) and reports bad JSON / unknown params", () => {
    const ok = decodeToolArgs([{ name: "coins", valueJson: "100" }, { name: "raiseTag", valueJson: "dragon" }, { name: "centre", valueJson: "[1,2,3]" }]);
    expect(ok).toEqual({ ok: true, params: { coins: 100, raiseTag: "dragon", centre: [1, 2, 3] } });
    const bad = decodeToolArgs([{ name: "coins", valueJson: "{1" }]);
    expect(bad.ok).toBe(false);
    expect(checkTemplateParams("treasureHunt", { coinz: 5, coins: 1 }).map((d) => d.path)).toEqual(["args.coinz"]);
  });
});
