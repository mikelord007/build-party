/**
 * Embedded texture handling without native code: PNG/JPEG dimension detection (headers only) and a
 * bounded pure-JS PNG decoder (node:zlib inflate) used to bake textures into vertex colours.
 * JPEG pixels are not decoded (no pure-JS decoder is shipped): JPEG textures are size-checked and
 * then replaced by the material's base colour, with a warning.
 */
import { inflateSync } from "node:zlib";

export type ImageMime = "image/png" | "image/jpeg" | null;

export interface ImageInfo {
  mime: ImageMime;
  width: number | null;
  height: number | null;
}

export function imageInfo(b: Uint8Array): ImageInfo {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { mime: "image/png", width: dv.getUint32(16), height: dv.getUint32(20) };
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) break;
      const marker = b[i + 1]!;
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        i += 2;
        continue;
      }
      const len = dv.getUint16(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { mime: "image/jpeg", height: dv.getUint16(i + 5), width: dv.getUint16(i + 7) };
      }
      if (len < 2) break;
      i += 2 + len;
    }
    return { mime: "image/jpeg", width: null, height: null };
  }
  return { mime: null, width: null, height: null };
}

export interface DecodedImage {
  width: number;
  height: number;
  /** RGBA8, sRGB as stored. */
  rgba: Uint8Array;
}

export class PngDecodeError extends Error {}

/** Decode a non-interlaced PNG (bit depth 8/16; gray, RGB, palette, gray+alpha, RGBA). */
export function decodePng(b: Uint8Array, maxDim: number): DecodedImage {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (!(b.length >= 33 && b[0] === 0x89 && b[1] === 0x50)) throw new PngDecodeError("not a PNG");
  let off = 8;
  let width = 0, height = 0, depth = 0, colorType = 0, interlace = 0;
  const idat: Uint8Array[] = [];
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  let idatBytes = 0;
  while (off + 8 <= b.length) {
    const len = dv.getUint32(off);
    const type = String.fromCharCode(b[off + 4]!, b[off + 5]!, b[off + 6]!, b[off + 7]!);
    const start = off + 8;
    if (start + len + 4 > b.length) throw new PngDecodeError("chunk overruns file");
    const data = b.subarray(start, start + len);
    if (type === "IHDR") {
      width = dv.getUint32(start);
      height = dv.getUint32(start + 4);
      depth = b[start + 8]!;
      colorType = b[start + 9]!;
      interlace = b[start + 12]!;
      if (width === 0 || height === 0 || width > maxDim || height > maxDim) throw new PngDecodeError(`PNG is ${width}x${height} (limit ${maxDim})`);
    } else if (type === "PLTE") palette = data;
    else if (type === "tRNS") trns = data;
    else if (type === "IDAT") {
      idat.push(data);
      idatBytes += len;
      if (idatBytes > 64 * 1024 * 1024) throw new PngDecodeError("IDAT too large");
    } else if (type === "IEND") break;
    off = start + len + 4;
  }
  if (!width) throw new PngDecodeError("missing IHDR");
  if (interlace !== 0) throw new PngDecodeError("interlaced PNG not supported");
  if (depth !== 8 && depth !== 16) throw new PngDecodeError(`bit depth ${depth} not supported`);
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType];
  if (!channels) throw new PngDecodeError(`colour type ${colorType} not supported`);
  if (colorType === 3 && (!palette || depth !== 8)) throw new PngDecodeError("bad palette PNG");
  const bpp = (channels * depth) / 8;
  const stride = width * bpp;
  const expected = (stride + 1) * height;
  const all = new Uint8Array(idatBytes);
  let p = 0;
  for (const c of idat) {
    all.set(c, p);
    p += c.length;
  }
  const raw = new Uint8Array(inflateSync(all, { maxOutputLength: expected + 1024 }));
  if (raw.length < expected) throw new PngDecodeError("truncated image data");
  const px = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[dst + x - bpp]! : 0;
      const up = y > 0 ? px[dst - stride + x]! : 0;
      const c = x >= bpp && y > 0 ? px[dst - stride + x - bpp]! : 0;
      const v = raw[src + x]!;
      let o: number;
      switch (f) {
        case 0: o = v; break;
        case 1: o = v + a; break;
        case 2: o = v + up; break;
        case 3: o = v + ((a + up) >> 1); break;
        case 4: {
          const pa = Math.abs(up - c), pb = Math.abs(a - c), pc = Math.abs(a + up - 2 * c);
          o = v + (pa <= pb && pa <= pc ? a : pb <= pc ? up : c);
          break;
        }
        default: throw new PngDecodeError(`bad filter ${f}`);
      }
      px[dst + x] = o & 0xff;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  const step = depth / 8;
  for (let i = 0; i < width * height; i++) {
    const s = i * bpp;
    const ch = (k: number) => px[s + k * step]!;
    let r: number, g: number, bl: number, al = 255;
    if (colorType === 0) r = g = bl = ch(0);
    else if (colorType === 2) (r = ch(0)), (g = ch(1)), (bl = ch(2));
    else if (colorType === 3) {
      const idx = px[s]!;
      r = palette![idx * 3] ?? 0;
      g = palette![idx * 3 + 1] ?? 0;
      bl = palette![idx * 3 + 2] ?? 0;
      al = trns && idx < trns.length ? trns[idx]! : 255;
    } else if (colorType === 4) (r = g = bl = ch(0)), (al = ch(1));
    else (r = ch(0)), (g = ch(1)), (bl = ch(2)), (al = ch(3));
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = bl;
    rgba[i * 4 + 3] = al;
  }
  return { width, height, rgba };
}

/** Nearest-neighbour sample with REPEAT wrapping (glTF default). Returns sRGB RGBA8. */
export function sampleImage(img: DecodedImage, u: number, v: number): [number, number, number, number] {
  const fu = u - Math.floor(u);
  const fv = v - Math.floor(v);
  const x = Math.min(img.width - 1, Math.max(0, Math.floor(fu * img.width)));
  const y = Math.min(img.height - 1, Math.max(0, Math.floor(fv * img.height)));
  const i = (y * img.width + x) * 4;
  return [img.rgba[i]!, img.rgba[i + 1]!, img.rgba[i + 2]!, img.rgba[i + 3]!];
}
