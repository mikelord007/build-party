import { describe, expect, it } from "vitest";
import { colourName, fieldWords } from "./colourName";

describe("conflict copy (review P1-20)", () => {
  it("names colours plainly", () => {
    expect(colourName("#86C25A")).toBe("Green");
    expect(colourName("#3E7FB8")).toBe("Blue");
    expect(colourName("#FFFFFF")).toBe("White");
  });
  it("turns property paths into words", () => {
    expect(fieldWords("material.baseColour")).toBe("colour");
    expect(fieldWords("transform.position")).toBe("position");
  });
});
