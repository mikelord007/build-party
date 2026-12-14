import { describe, expect, it } from "vitest";
import { checkTitle, deleteConfirmed } from "./WorldManage";

describe("world management checks", () => {
  it("trims titles and keeps them to 1-80 characters", () => {
    expect(checkTitle("  Castle  ")).toEqual({ ok: true, title: "Castle" });
    expect(checkTitle("   ").ok).toBe(false);
    expect(checkTitle("x".repeat(81)).ok).toBe(false);
    expect(checkTitle("x".repeat(80)).ok).toBe(true);
  });
  it("only confirms delete when the typed name matches", () => {
    expect(deleteConfirmed("castle siege ", "Castle Siege")).toBe(true);
    expect(deleteConfirmed("Castle", "Castle Siege")).toBe(false);
    expect(deleteConfirmed("", "")).toBe(false);
  });
});
