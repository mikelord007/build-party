/**
 * Reference-image upload route (image-to-3D input) and the job submit `referenceImage` field,
 * against a real world server (PostgreSQL, local world disks, fixture planner, procedural asset
 * provider: no Meshy, no spend). Image bytes are tiny hand-built fixtures.
 */
import { crc32 } from "node:zlib";
import { createId } from "@buildparty/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { imageDimensions, sniffReferenceImage } from "../src/orchestrator/reference-images.js";
import { selection, startAgentServer, waitJob, type AgentServer } from "./agents-helpers.js";
import { APP_ORIGIN, as, type Guest, newGuest, worldWithRoles } from "./helpers.js";

function chunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength);
  const td = Buffer.concat([Buffer.from(type, "latin1"), Buffer.from(data)]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}

/** FIXTURE: a PNG with a real IHDR (w x h) and a placeholder IDAT (headers are all the route reads). */
function png(w: number, h: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", new Uint8Array([0x78, 0x9c, 0x63, 0, 0, 0, 1, 0, 1])), chunk("IEND", new Uint8Array(0))]);
}

/** FIXTURE: SOI, APP0 (JFIF), SOF0 (h x w), EOI. */
function jpeg(w: number, h: number): Buffer {
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const sof0 = [0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  return Buffer.from([0xff, 0xd8, ...app0, ...sof0, 0xff, 0xd9]);
}

/** FIXTURE: RIFF/WEBP with a VP8X header (canvas w x h). */
function webp(w: number, h: number): Buffer {
  const vp8x = Buffer.alloc(18);
  vp8x.write("VP8X", 0, "latin1");
  vp8x.writeUInt32LE(10, 4);
  vp8x.writeUIntLE(w - 1, 12, 3);
  vp8x.writeUIntLE(h - 1, 15, 3);
  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0, "latin1");
  riff.writeUInt32LE(4 + vp8x.byteLength, 4);
  riff.write("WEBP", 8, "latin1");
  return Buffer.concat([riff, vp8x]);
}

const GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00", "latin1");

let s: AgentServer;
let roles: Awaited<ReturnType<typeof worldWithRoles>>;

async function upload(g: Guest | null, worldId: string, body: Buffer, type: string, o: { cookie?: boolean; origin?: string; branchId?: string } = {}) {
  const headers: Record<string, string> = { "content-type": type };
  if (g && o.cookie) {
    headers.cookie = g.cookie;
    headers.origin = o.origin ?? APP_ORIGIN;
  } else if (g) headers.authorization = `Bearer ${g.token}`;
  if (o.origin && !o.cookie) headers.origin = o.origin;
  const res = await fetch(`${s.baseUrl}/api/worlds/${worldId}/branches/${o.branchId ?? "main"}/reference-images`, { method: "POST", headers, body });
  const text = await res.text();
  let json: any = text;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* keep text */
  }
  return { status: res.status, body: json };
}

function submitBody(worldId: string, extra: Record<string, unknown>) {
  return { jobId: createId("job"), worldId, branchId: "main", baseRevision: 1, prompt: "make this picture into a 3d model", selection: selection({ revision: 1, hit: [4, 0, 4] }), ...extra };
}

beforeAll(async () => {
  s = await startAgentServer();
  roles = await worldWithRoles(s.baseUrl);
}, 120_000);

afterAll(async () => {
  await s?.stop();
}, 120_000);

describe("image sniffing (magic bytes, header dimensions)", () => {
  it("detects PNG / JPEG / WebP by content and reads their size", () => {
    expect(sniffReferenceImage(png(3, 2))).toBe("image/png");
    expect(imageDimensions(png(3, 2), "image/png")).toEqual({ width: 3, height: 2 });
    expect(sniffReferenceImage(jpeg(640, 480))).toBe("image/jpeg");
    expect(imageDimensions(jpeg(640, 480), "image/jpeg")).toEqual({ width: 640, height: 480 });
    expect(sniffReferenceImage(webp(300, 200))).toBe("image/webp");
    expect(imageDimensions(webp(300, 200), "image/webp")).toEqual({ width: 300, height: 200 });
    expect(sniffReferenceImage(GIF)).toBeNull();
    expect(sniffReferenceImage(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
  });
});

describe("POST /api/worlds/:worldId/branches/:branchId/reference-images", () => {
  it("requires a session, membership with the prompt permission, and an allowed Origin for cookies", async () => {
    expect((await upload(null, roles.worldId, png(2, 2), "image/png")).status).toBe(401);
    const stranger = await upload(roles.stranger, roles.worldId, png(2, 2), "image/png");
    expect(stranger.status).toBe(404);
    const evil = await upload(roles.owner, roles.worldId, png(2, 2), "image/png", { cookie: true, origin: "https://evil.example" });
    expect(evil.status).toBe(403);
    expect(evil.body.error.code).toBe("originNotAllowed");
    expect((await upload(roles.owner, roles.worldId, png(2, 2), "image/png", { branchId: "nope" })).status).toBe(404);
  });

  it("rejects the wrong type by magic bytes, whatever the Content-Type says", async () => {
    const gif = await upload(roles.owner, roles.worldId, GIF, "image/png");
    expect(gif.status).toBe(415);
    expect(gif.body.error.code).toBe("unsupportedMediaType");
    const mismatch = await upload(roles.owner, roles.worldId, png(2, 2), "image/jpeg");
    expect(mismatch.status).toBe(415);
    const svg = await upload(roles.owner, roles.worldId, Buffer.from("<svg/>"), "image/svg+xml");
    expect(svg.status).toBe(415);
    const text = await upload(roles.owner, roles.worldId, png(2, 2), "text/plain");
    expect(text.status).toBe(415);
    // Raw bodies are accepted on this route only.
    const elsewhere = await fetch(`${s.baseUrl}/api/worlds/${roles.worldId}/jobs`, { method: "POST", headers: { authorization: `Bearer ${roles.owner.token}`, "content-type": "image/png" }, body: png(2, 2) });
    expect(elsewhere.status).toBe(415);
  });

  it("rejects bodies over 4 MB with 413", async () => {
    const big = Buffer.concat([png(64, 64), Buffer.alloc(4 * 1024 * 1024)]);
    const r = await upload(roles.owner, roles.worldId, big, "image/png");
    expect(r.status).toBe(413);
    expect(r.body.error.code).toBe("payloadTooLarge");
  });

  it("stores a valid PNG / JPEG / WebP content-addressed and returns its hash and size", async () => {
    const r = await upload(roles.owner, roles.worldId, png(32, 16), "image/png");
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/), mime: "image/png", bytes: png(32, 16).byteLength, width: 32, height: 16 });
    const again = await upload(roles.owner, roles.worldId, png(32, 16), "image/png");
    expect(again.body.hash).toBe(r.body.hash);
    const disk = (await s.db.query<{ d: string }>(`SELECT storage_disk_id AS d FROM worlds WHERE id = $1`, [roles.worldId])).rows[0]!.d;
    const stored = await s.world.services.storage.open(disk).getBlob(r.body.hash, "preview");
    expect(Buffer.from(stored).equals(png(32, 16))).toBe(true);
    const j = await upload(roles.builder, roles.worldId, jpeg(640, 480), "image/jpeg");
    expect(j.status).toBe(201);
    expect(j.body).toMatchObject({ mime: "image/jpeg", width: 640, height: 480 });
    const w = await upload(roles.owner, roles.worldId, webp(300, 200), "image/webp");
    expect(w.status).toBe(201);
    expect(w.body).toMatchObject({ mime: "image/webp", width: 300, height: 200 });
    const rows = await s.db.query(`SELECT uploaded_by, mime FROM reference_images WHERE world_id = $1 ORDER BY mime`, [roles.worldId]);
    expect(rows.rows).toEqual([
      { uploaded_by: roles.builder.userId, mime: "image/jpeg" },
      { uploaded_by: roles.owner.userId, mime: "image/png" },
      { uploaded_by: roles.owner.userId, mime: "image/webp" },
    ]);
  });
});

describe("job submit referenceImage", () => {
  it("rejects malformed, unknown and foreign hashes; accepts the caller's own upload", async () => {
    const mine = (await upload(roles.owner, roles.worldId, png(8, 8), "image/png")).body.hash as string;
    const theirs = (await upload(roles.builder, roles.worldId, jpeg(10, 10), "image/jpeg")).body.hash as string;
    const other = await as(s.baseUrl, roles.owner).post("/api/worlds", { title: "Other" });
    const otherWorldHash = (await upload(roles.owner, other.body.worldId, png(9, 9), "image/png")).body.hash as string;

    for (const bad of ["nope", 42, `sha256:${"0".repeat(64)}`, theirs, otherWorldHash]) {
      const r = await as(s.baseUrl, roles.owner).post(`/api/worlds/${roles.worldId}/jobs`, submitBody(roles.worldId, { referenceImage: bad }));
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(r.body.error).toMatchObject({ code: "invalidRequest", details: { reason: "unknownReferenceImage" } });
    }
    const n = await s.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE world_id = $1`, [roles.worldId]);
    expect(n.rows[0]?.n).toBe(0);

    // Own upload: accepted; with the procedural asset provider the image-to-3D step fails typed.
    const body = submitBody(roles.worldId, { referenceImage: mine });
    const ok = await as(s.baseUrl, roles.owner).post(`/api/worlds/${roles.worldId}/jobs`, body);
    expect(ok.status).toBe(202);
    expect(ok.body.job.referenceImage).toEqual({ hash: mine, mime: "image/png", width: 8, height: 8 });
    const job = await waitJob(s.baseUrl, roles.owner, roles.worldId, body.jobId, ["failed"], 60_000);
    expect(job.plan.steps[0]).toMatchObject({ tool: "generateModel" });
    expect(JSON.stringify(job.error)).toMatch(/ASSET_PROVIDER=meshy/);
    expect(job.error, JSON.stringify(job.error)).toMatchObject({ code: "missingDependency", category: "missingDependency", message: expect.stringMatching(/^Turning a picture into 3D needs the Meshy asset provider/) });
  }, 90_000);
});
