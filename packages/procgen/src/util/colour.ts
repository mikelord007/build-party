/**
 * Colour helpers. Authoring colours are sRGB `#RRGGBB` (the protocol's `Colour`); internally we use
 * sRGB float triples in [0, 1]. glTF wants linear factors and linear COLOR_0, converted through an
 * exact lookup table (no `Math.pow`, see dmath.ts) so output bytes are identical everywhere.
 */
import type { Rng } from "@buildparty/simulation";

export type RGB = [number, number, number];

/** sRGB u8 -> linear, scaled by 1e6 (generated once with the IEC 61966-2-1 formula). */
const SRGB_TO_LINEAR_E6 = new Int32Array([0,304,607,911,1214,1518,1821,2125,2428,2732,3035,3347,3677,4025,4391,4777,5182,5605,6049,6512,6995,7499,8023,8568,9134,9721,10330,10960,11612,12286,12983,13702,14444,15209,15996,16807,17642,18500,19382,20289,21219,22174,23153,24158,25187,26241,27321,28426,29557,30713,31896,33105,34340,35601,36889,38204,39546,40915,42311,43735,45186,46665,48172,49707,51269,52861,54480,56128,57805,59511,61246,63010,64803,66626,68478,70360,72272,74214,76185,78187,80220,82283,84376,86500,88656,90842,93059,95307,97587,99899,102242,104616,107023,109462,111932,114435,116971,119538,122139,124772,127438,130136,132868,135633,138432,141263,144128,147027,149960,152926,155926,158961,162029,165132,168269,171441,174647,177888,181164,184475,187821,191202,194618,198069,201556,205079,208637,212231,215861,219526,223228,226966,230740,234551,238398,242281,246201,250158,254152,258183,262251,266356,270498,274677,278894,283149,287441,291771,296138,300544,304987,309469,313989,318547,323143,327778,332452,337164,341914,346704,351533,356400,361307,366253,371238,376262,381326,386429,391572,396755,401978,407240,412543,417885,423268,428690,434154,439657,445201,450786,456411,462077,467784,473531,479320,485150,491021,496933,502886,508881,514918,520996,527115,533276,539479,545724,552011,558340,564712,571125,577580,584078,590619,597202,603827,610496,617207,623960,630757,637597,644480,651406,658375,665387,672443,679542,686685,693872,701102,708376,715694,723055,730461,737910,745404,752942,760525,768151,775822,783538,791298,799103,806952,814847,822786,830770,838799,846873,854993,863157,871367,879622,887923,896269,904661,913099,921582,930111,938686,947307,955973,964686,973445,982251,991102,1000000]);

export function srgbU8ToLinear(v: number): number {
  return SRGB_TO_LINEAR_E6[Math.max(0, Math.min(255, Math.round(v)))]! / 1e6;
}

/** sRGB float [0,1] -> linear float, via u8 quantisation. */
export function srgbToLinear(v: number): number {
  return srgbU8ToLinear(v * 255);
}

/** Linear float -> nearest sRGB u8 (binary search in the table). */
export function linearToSrgbU8(l: number): number {
  const t = Math.round(Math.max(0, Math.min(1, l)) * 1e6);
  let lo = 0;
  let hi = 255;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (SRGB_TO_LINEAR_E6[mid]! < t) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && t - SRGB_TO_LINEAR_E6[lo - 1]! < SRGB_TO_LINEAR_E6[lo]! - t) lo--;
  return lo;
}

export function hexToRgb(hex: string): RGB {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(hex);
  if (!m) throw new Error(`bad colour ${hex}`);
  const n = parseInt(m[1]!, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function rgbToHex(c: readonly number[]): string {
  const h = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, "0").toUpperCase();
  return `#${h(c[0] ?? 0)}${h(c[1] ?? 0)}${h(c[2] ?? 0)}`;
}

export function shade(c: readonly number[], f: number): RGB {
  return [clamp01((c[0] ?? 0) * f), clamp01((c[1] ?? 0) * f), clamp01((c[2] ?? 0) * f)];
}

export function mixRgb(a: readonly number[], b: readonly number[], t: number): RGB {
  return [clamp01(a[0]! + (b[0]! - a[0]!) * t), clamp01(a[1]! + (b[1]! - a[1]!) * t), clamp01(a[2]! + (b[2]! - a[2]!) * t)];
}

export function mixHex(a: string, b: string, t: number): string {
  return rgbToHex(mixRgb(hexToRgb(a), hexToRgb(b), t));
}

export function shadeHex(hex: string, f: number): string {
  return rgbToHex(shade(hexToRgb(hex), f));
}

/** Per-facet lightness jitter: a multiplier in [1 - amount, 1 + amount] (never changes hue). */
export function jitter(rng: Rng, amount: number): number {
  return 1 - amount + rng.float() * 2 * amount;
}

/** Rec. 709 luma of an sRGB colour (cheap perceptual brightness). */
export function luma(c: readonly number[]): number {
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
