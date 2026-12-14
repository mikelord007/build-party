/**
 * Release cover upload checks (pure: no database or server). The route itself
 * (POST /api/releases/:releaseId/cover) is covered by the manual tests in docs/MANUAL-TESTS.md (L).
 */
import { RELEASE_COVER } from "@buildparty/protocol";
import { describe, expect, it } from "vitest";
import { checkCoverImage, coverCacheControl, parseLook } from "../src/publish/cover.js";
import { RAW_IMAGE_BODY_ROUTES } from "../src/http/security.js";

function png(w: number, h: number, pad = 64): Uint8Array {
  const b = new Uint8Array(33 + pad);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, w);
  dv.setUint32(20, h);
  return b;
}

function webp(w: number, h: number, pad = 64): Uint8Array {
  const b = new Uint8Array(30 + pad);
  const a = (at: number, s: string) => [...s].forEach((c, i) => (b[at + i] = c.charCodeAt(0)));
  a(0, "RIFF");
  a(8, "WEBP");
  a(12, "VP8X");
  const le24 = (at: number, v: number) => b.set([v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff], at);
  le24(24, w - 1);
  le24(27, h - 1);
  return b;
}

const code = (f: () => unknown) => {
  try {
    f();
    return null;
  } catch (e) {
    return { status: (e as { status?: number }).status, code: (e as { code?: string }).code };
  }
};

describe("checkCoverImage", () => {
  it("accepts 16:9 WebP and PNG covers by content", () => {
    expect(checkCoverImage(webp(1280, 720), "image/webp")).toEqual({ mime: "image/webp", width: 1280, height: 720 });
    expect(checkCoverImage(png(960, 540), "image/png; charset=binary")).toEqual({ mime: "image/png", width: 960, height: 540 });
  });

  it("refuses a body whose bytes don't match the declared type, JPEG, SVG and unknown bytes", () => {
    expect(code(() => checkCoverImage(png(1280, 720), "image/webp"))).toMatchObject({ status: 415 });
    expect(code(() => checkCoverImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]), "image/jpeg"))).toMatchObject({ status: 415 });
    expect(code(() => checkCoverImage(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"), "image/png"))).toMatchObject({ status: 415 });
    expect(code(() => checkCoverImage(new Uint8Array(0), "image/png"))).toMatchObject({ status: 400 });
  });

  it("caps bytes and dimensions", () => {
    expect(code(() => checkCoverImage(png(1280, 720, RELEASE_COVER.maxBytes), "image/png"))).toMatchObject({ status: 413 });
    expect(code(() => checkCoverImage(png(4000, 2250), "image/png"))).toMatchObject({ status: 400 });
    expect(code(() => checkCoverImage(webp(100, 56), "image/webp"))).toMatchObject({ status: 400 });
    expect(code(() => checkCoverImage(png(1, 1).subarray(0, 20), "image/png"))).toMatchObject({ status: 415 });
  });
});

describe("cover caching and routing", () => {
  const hash = `sha256:${"ab".repeat(32)}`;
  it("is immutable only for the URL that names the current picture", () => {
    expect(coverCacheControl("public", hash, "abababababababab")).toBe("public, max-age=31536000, immutable");
    expect(coverCacheControl("link", hash, "abababababababab")).toBe("private, max-age=31536000, immutable");
    expect(coverCacheControl("public", hash, undefined)).toBe("public, max-age=300");
    expect(coverCacheControl("public", hash, "cdcdcdcdcdcdcdcd")).toBe("public, max-age=300");
    expect(coverCacheControl("public", hash, "ab")).toBe("public, max-age=300");
  });

  it("lets raw image bodies through only on the cover and reference-image routes", () => {
    expect(RAW_IMAGE_BODY_ROUTES.some((r) => r.test("/releases/rel_1/cover"))).toBe(true);
    expect(RAW_IMAGE_BODY_ROUTES.some((r) => r.test("/releases/rel_1/unpublish"))).toBe(false);
    expect(RAW_IMAGE_BODY_ROUTES.some((r) => r.test("/releases/rel_1/cover/x"))).toBe(false);
  });

  it("only trusts stored looks that parse", () => {
    expect(parseLook({ v: 1 })).toBeNull();
    expect(parseLook(null)).toBeNull();
  });
});
