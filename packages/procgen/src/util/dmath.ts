/**
 * Deterministic math for generation paths. `Math.sin/cos/atan2/pow/exp` are not required by the
 * ECMAScript spec to be correctly rounded, so engines may differ in the last bit. Everything here
 * uses only IEEE-exact operations (`+ - * /`, `sqrt`, `round`, `floor`), so the same inputs give the
 * same bits in every browser, Node and worker. Accuracy is ~1e-15 relative, far beyond what meshes need.
 */

export const PI = 3.141592653589793;
export const TAU = 6.283185307179586;
export const HALF_PI = 1.5707963267948966;
const PIO2_HI = 1.5707963267341256; // first 33 bits of pi/2
const PIO2_LO = 6.077100506506192e-11; // pi/2 - PIO2_HI

export const DEG = PI / 180;

function sinPoly(r: number): number {
  const r2 = r * r;
  // Taylor series to r^17 on |r| <= pi/4: truncation error < 1e-17.
  return r * (1 + r2 * (-1 / 6 + r2 * (1 / 120 + r2 * (-1 / 5040 + r2 * (1 / 362880 + r2 * (-1 / 39916800 + r2 * (1 / 6227020800 + r2 * (-1 / 1307674368000 + r2 / 355687428096000))))))));
}
function cosPoly(r: number): number {
  const r2 = r * r;
  return 1 + r2 * (-1 / 2 + r2 * (1 / 24 + r2 * (-1 / 720 + r2 * (1 / 40320 + r2 * (-1 / 3628800 + r2 * (1 / 479001600 + r2 * (-1 / 87178291200 + r2 / 20922789888000)))))));
}

function reduce(x: number): { r: number; q: number } {
  const k = Math.round(x / HALF_PI);
  const r = x - k * PIO2_HI - k * PIO2_LO;
  return { r, q: ((k % 4) + 4) % 4 };
}

export function sin(x: number): number {
  if (!Number.isFinite(x)) return NaN;
  const { r, q } = reduce(x);
  switch (q) {
    case 0:
      return sinPoly(r);
    case 1:
      return cosPoly(r);
    case 2:
      return -sinPoly(r);
    default:
      return -cosPoly(r);
  }
}

export function cos(x: number): number {
  if (!Number.isFinite(x)) return NaN;
  const { r, q } = reduce(x);
  switch (q) {
    case 0:
      return cosPoly(r);
    case 1:
      return -sinPoly(r);
    case 2:
      return -cosPoly(r);
    default:
      return sinPoly(r);
  }
}

export function tan(x: number): number {
  return sin(x) / cos(x);
}

export function sinDeg(d: number): number {
  return sin(d * DEG);
}
export function cosDeg(d: number): number {
  return cos(d * DEG);
}

/** atan for any finite t via two half-angle reductions and a short series. */
export function atan(t: number): number {
  if (Number.isNaN(t)) return NaN;
  if (t === Infinity) return HALF_PI;
  if (t === -Infinity) return -HALF_PI;
  let sign = 1;
  if (t < 0) {
    sign = -1;
    t = -t;
  }
  let inv = false;
  if (t > 1) {
    t = 1 / t;
    inv = true;
  }
  // atan(t) = 2 atan(t / (1 + sqrt(1 + t^2)))
  t = t / (1 + Math.sqrt(1 + t * t));
  t = t / (1 + Math.sqrt(1 + t * t));
  const t2 = t * t;
  let term = t;
  let sum = t;
  for (let n = 1; n <= 12; n++) {
    term *= -t2;
    sum += term / (2 * n + 1);
  }
  let r = 4 * sum;
  if (inv) r = HALF_PI - r;
  return sign * r;
}

export function atan2(y: number, x: number): number {
  if (x > 0) return atan(y / x);
  if (x < 0) return y >= 0 ? atan(y / x) + PI : atan(y / x) - PI;
  if (y > 0) return HALF_PI;
  if (y < 0) return -HALF_PI;
  return 0;
}

export function acos(x: number): number {
  const c = Math.max(-1, Math.min(1, x));
  return atan2(Math.sqrt(1 - c * c), c);
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
export function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Round to `digits` decimals (for stable JSON). */
const POW10 = [1, 10, 100, 1000, 10000, 100000, 1000000, 10000000, 100000000, 1000000000, 10000000000, 100000000000, 1000000000000];

/** Round to `digits` decimals (0..12) without Math.pow. */
export function roundTo(v: number, digits = 5): number {
  const f = POW10[Math.max(0, Math.min(12, Math.floor(digits)))]!;
  const r = Math.round(v * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

/** Euclidean norm via sqrt (IEEE exact), used instead of Math.hypot whose rounding is engine-defined. */
export function hypot(...v: number[]): number {
  let s = 0;
  for (const x of v) s += x * x;
  return Math.sqrt(s);
}
