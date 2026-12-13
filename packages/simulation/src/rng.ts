/**
 * Seeded randomness and noise, bit-for-bit deterministic across JS engines.
 *
 * Determinism rules (also for every generator built on this module):
 * - integer mixing only via `Math.imul`, `>>>`, `^`, `|`, `&`;
 * - floating point only via `+ - * /`, `Math.floor`, `Math.sqrt`, `Math.min/max/abs`
 *   (IEEE-754 correctly rounded everywhere);
 * - never `Math.sin/cos/exp/pow/log/atan2` or `**` with non-integer exponents in generation paths
 *   (their last-ulp results differ between engines).
 */

/** 32-bit finaliser (murmur3 fmix32). */
export function mix32(x: number): number {
  let h = x | 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** FNV-1a over UTF-16 code units, finalised with {@link mix32}. Stable for any string. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return mix32(h);
}

/** Combine two 32-bit values into one well-mixed 32-bit value. */
export function hash2(a: number, b: number): number {
  return mix32(Math.imul(a | 0, 0x9e3779b1) ^ mix32(b));
}

/** Hash of a seed and two lattice coordinates (integers). */
export function hash3(seed: number, x: number, y: number): number {
  return mix32(Math.imul(seed | 0, 0x27d4eb2d) ^ Math.imul(x | 0, 0x165667b1) ^ Math.imul(y | 0, 0x9e3779b1) ^ mix32(y ^ (x << 16)));
}

/** Sub-seed for a named purpose: `derive(worldSeed, "forest")`. */
export function derive(seed: number, label: string): number {
  return hash2(seed >>> 0, hashString(label));
}

const TWO_POW_32 = 4294967296;

export interface Rng {
  /** Uniform unsigned 32-bit integer. */
  nextU32(): number;
  /** Uniform float in [0, 1) with 32 bits of resolution. */
  float(): number;
  /** Uniform integer in [min, max] (inclusive, unbiased). */
  int(min: number, max: number): number;
  /** Uniform float in [min, max). */
  range(min: number, max: number): number;
  /** True with probability `p`. */
  bool(p?: number): boolean;
  /** Uniform element of a non-empty array. */
  pick<T>(items: readonly T[]): T;
  /** Shuffled copy (Fisher-Yates). */
  shuffle<T>(items: readonly T[]): T[];
  /** Independent generator for a named sub-purpose (does not advance this one). */
  fork(label: string): Rng;
  /** Snapshot of the internal state (4 x uint32) for save/restore. */
  getState(): [number, number, number, number];
}

function rotl(x: number, k: number): number {
  return (x << k) | (x >>> (32 - k));
}

function splitmix32(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x9e3779b9) | 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
    return (z ^ (z >>> 16)) >>> 0;
  };
}

/**
 * xoshiro128** generator seeded through splitmix32. `seed` may be a uint32 or a string
 * (hashed with {@link hashString}). Pass `state` to resume from {@link Rng.getState}.
 */
export function createRng(seed: number | string, state?: readonly [number, number, number, number]): Rng {
  const seed32 = typeof seed === "string" ? hashString(seed) : seed >>> 0;
  let s0: number;
  let s1: number;
  let s2: number;
  let s3: number;
  if (state) {
    [s0, s1, s2, s3] = state.map((v) => v | 0) as [number, number, number, number];
  } else {
    const sm = splitmix32(seed32);
    s0 = sm() | 0;
    s1 = sm() | 0;
    s2 = sm() | 0;
    s3 = sm() | 0;
  }
  if ((s0 | s1 | s2 | s3) === 0) s0 = 1;

  const nextU32 = (): number => {
    const result = Math.imul(rotl(Math.imul(s1, 5), 7), 9) >>> 0;
    const t = s1 << 9;
    s2 ^= s0;
    s3 ^= s1;
    s1 ^= s2;
    s0 ^= s3;
    s2 ^= t;
    s3 = rotl(s3, 11);
    return result;
  };
  const float = (): number => nextU32() / TWO_POW_32;

  const rng: Rng = {
    nextU32,
    float,
    int(min, max) {
      if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) throw new RangeError(`bad int range [${min}, ${max}]`);
      const span = max - min + 1;
      if (span > TWO_POW_32) throw new RangeError("int range wider than 2^32");
      const limit = TWO_POW_32 - (TWO_POW_32 % span);
      let x = nextU32();
      while (x >= limit) x = nextU32();
      return min + (x % span);
    },
    range(min, max) {
      return min + (max - min) * float();
    },
    bool(p = 0.5) {
      return float() < p;
    },
    pick(items) {
      if (items.length === 0) throw new RangeError("pick from empty array");
      return items[rng.int(0, items.length - 1)] as (typeof items)[number];
    },
    shuffle(items) {
      const out = items.slice();
      for (let i = out.length - 1; i > 0; i--) {
        const j = rng.int(0, i);
        const tmp = out[i] as (typeof out)[number];
        out[i] = out[j] as (typeof out)[number];
        out[j] = tmp;
      }
      return out;
    },
    fork(label) {
      return createRng(hash2(hash2(s0 ^ s2, s1 ^ s3), hashString(label)));
    },
    getState() {
      return [s0 >>> 0, s1 >>> 0, s2 >>> 0, s3 >>> 0];
    },
  };
  return rng;
}

// ---------------------------------------------------------------------------------------------
// Noise
// ---------------------------------------------------------------------------------------------

/** Quintic fade 6t^5 - 15t^4 + 10t^3. */
function fade(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/** Lattice value in [-1, 1]. */
function latticeValue(seed: number, x: number, y: number): number {
  return (hash3(seed, x, y) / TWO_POW_32) * 2 - 1;
}

/** 2D value noise in [-1, 1]. */
export function valueNoise2(seed: number, x: number, y: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const u = fade(x - x0);
  const v = fade(y - y0);
  const a = latticeValue(seed, x0, y0);
  const b = latticeValue(seed, x0 + 1, y0);
  const c = latticeValue(seed, x0, y0 + 1);
  const d = latticeValue(seed, x0 + 1, y0 + 1);
  const ab = a + (b - a) * u;
  const cd = c + (d - c) * u;
  return ab + (cd - ab) * v;
}

const D = 0.7071067811865476; // sqrt(1/2) literal (no runtime trig)
const GRADIENTS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [D, D],
  [-D, D],
  [D, -D],
  [-D, -D],
];

function gradDot(seed: number, ix: number, iy: number, dx: number, dy: number): number {
  const g = GRADIENTS[hash3(seed, ix, iy) & 7] as readonly [number, number];
  return g[0] * dx + g[1] * dy;
}

/** 2D gradient (Perlin-style) noise, approximately in [-1, 1] (clamped). */
export function gradientNoise2(seed: number, x: number, y: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const u = fade(fx);
  const v = fade(fy);
  const a = gradDot(seed, x0, y0, fx, fy);
  const b = gradDot(seed, x0 + 1, y0, fx - 1, fy);
  const c = gradDot(seed, x0, y0 + 1, fx, fy - 1);
  const d = gradDot(seed, x0 + 1, y0 + 1, fx - 1, fy - 1);
  const ab = a + (b - a) * u;
  const cd = c + (d - c) * u;
  const n = (ab + (cd - ab) * v) * 1.4142135623730951;
  return n < -1 ? -1 : n > 1 ? 1 : n;
}

export type Noise2 = (seed: number, x: number, y: number) => number;

export interface FbmOptions {
  octaves?: number;
  /** Frequency multiplier per octave (default 2). */
  lacunarity?: number;
  /** Amplitude multiplier per octave (default 0.5). */
  gain?: number;
}

/** Fractal Brownian motion: normalised sum of octaves, in [-1, 1]. Each octave uses its own sub-seed. */
export function fbm2(noise: Noise2, seed: number, x: number, y: number, opts: FbmOptions = {}): number {
  const octaves = opts.octaves ?? 4;
  const lacunarity = opts.lacunarity ?? 2;
  const gain = opts.gain ?? 0.5;
  let sum = 0;
  let norm = 0;
  let amp = 1;
  let freq = 1;
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise(hash2(seed, o + 1), x * freq, y * freq);
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return norm > 0 ? sum / norm : 0;
}
