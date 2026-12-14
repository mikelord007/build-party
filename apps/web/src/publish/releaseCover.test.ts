import { describe, expect, it } from "vitest";
import { BranchingError } from "../branching/api";
import { autoCoverTried, markAutoCoverTried, releasesNeedingAutoCover, uploadReleaseCover } from "./releaseCover";

function memStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

describe("quiet automatic cover", () => {
  const rel = (id: string, o: Partial<{ revision: number; thumbnail: unknown; unpublishedAt: string | null }> = {}) => ({ releaseId: id, revision: 7, thumbnail: null, unpublishedAt: null, ...o });

  it("only picks live releases without a cover that show the version on screen and weren't tried", () => {
    const list = [rel("a"), rel("b", { thumbnail: { hash: "h", url: "u" } }), rel("c", { unpublishedAt: "2026-01-01" }), rel("d", { revision: 6 }), rel("e")];
    expect(releasesNeedingAutoCover(list, 7, new Set(["e"])).map((r) => r.releaseId)).toEqual(["a"]);
  });

  it("remembers tried releases once per browser", () => {
    const s = memStorage();
    expect(autoCoverTried(s).size).toBe(0);
    markAutoCoverTried("rel_1", s);
    markAutoCoverTried("rel_1", s);
    expect([...autoCoverTried(s)]).toEqual(["rel_1"]);
    expect(autoCoverTried({ getItem: () => "not json" }).size).toBe(0);
  });
});

describe("uploadReleaseCover", () => {
  const shot = { blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" }), mime: "image/webp" as const, source: "auto" as const };

  it("posts the raw picture with its type to the owner route", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fake = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify({ release: { releaseId: "rel_1" }, cover: { bytes: 3 } }), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await uploadReleaseCover("rel_1", shot, fake);
    expect(out.release.releaseId).toBe("rel_1");
    expect(seen!.url).toBe("/api/releases/rel_1/cover?source=auto");
    expect(seen!.init.method).toBe("POST");
    expect((seen!.init.headers as Record<string, string>)["Content-Type"]).toBe("image/webp");
    expect(seen!.init.body).toBe(shot.blob);
  });

  it("turns refusals into BranchingErrors", async () => {
    const fake = (async () => new Response(JSON.stringify({ error: { code: "forbidden", message: "Only the world owner can change the cover." } }), { status: 403 })) as unknown as typeof fetch;
    await expect(uploadReleaseCover("rel_1", shot, fake)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    const offline = (async () => {
      throw new TypeError("network");
    }) as unknown as typeof fetch;
    await expect(uploadReleaseCover("rel_1", shot, offline)).rejects.toBeInstanceOf(BranchingError);
  });
});
