/** Music theory helpers for the track data: scales, note / chord token parsing, pitch maths. */
import type { ScaleName } from "./types";

export const SCALES: Readonly<Record<ScaleName, readonly number[]>> = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
};

const PCS: Record<string, number> = { C: 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, F: 5, "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11 };

export function pitchClass(key: string): number {
  const pc = PCS[key];
  if (pc === undefined) throw new Error(`unknown key ${key}`);
  return pc;
}

export function midiToFreq(m: number): number {
  return 440 * Math.pow(2, (m - 69) / 12);
}

const mod = (a: number, n: number) => ((a % n) + n) % n;

/** Semitone offset from the tonic of a 0-based scale step (may be negative or beyond 6). */
export function stepToSemi(scale: readonly number[], step: number): number {
  const oct = Math.floor(step / 7);
  return (scale[mod(step, 7)] as number) + 12 * oct;
}

export interface NoteToken {
  /** null = rest */
  degree: number | null;
  /** Octave marks (+1 per ^, -1 per _). */
  octave: number;
  /** -1 flat, +1 sharp, 0 natural. */
  accidental: number;
  passing: boolean;
  /** Bass approach note (`n`). */
  approach: boolean;
  dur: number;
}

const TOKEN = /^([\^_]*)([#b]?)([1-8]|r|n)(!?)(?::(\d*\.?\d+))?$/;

/** Parse a phrase / bass string in the note grammar (see types.ts). Throws on bad tokens. */
export function parseNotes(src: string): NoteToken[] {
  const out: NoteToken[] = [];
  let dur = 1;
  for (const raw of src.trim().split(/\s+/)) {
    if (!raw) continue;
    const m = TOKEN.exec(raw);
    if (!m) throw new Error(`bad note token "${raw}"`);
    const marks = m[1] ?? "";
    if (m[5]) dur = Number(m[5]);
    const body = m[3] as string;
    let octave = 0;
    for (const ch of marks) octave += ch === "^" ? 1 : -1;
    out.push({
      degree: body === "r" || body === "n" ? null : Number(body),
      octave,
      accidental: m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0,
      passing: m[4] === "!",
      approach: body === "n",
      dur,
    });
  }
  return out;
}

export function totalBeats(tokens: readonly NoteToken[]): number {
  return tokens.reduce((s, t) => s + t.dur, 0);
}

export type ChordExt = "" | "7" | "9" | "s2" | "s4";

export interface ChordToken {
  /** 1-based scale degree of the root. */
  degree: number;
  ext: ChordExt;
}

const CHORD = /^([1-7])(7|9|s2|s4)?$/;

export function parseChord(tok: string): ChordToken {
  const m = CHORD.exec(tok);
  if (!m) throw new Error(`bad chord token "${tok}"`);
  return { degree: Number(m[1]), ext: (m[2] ?? "") as ChordExt };
}

/** Bar tokens -> chords in that bar (1 or 2, splitting the bar evenly). */
export function parseBarChords(tok: string): ChordToken[] {
  return tok.split(",").map(parseChord);
}

/**
 * Chord tones as semitone offsets from the tonic (root first, ascending, within ~1.5 octaves).
 * Every tone is diatonic to the scale.
 */
export function chordSemis(scale: readonly number[], c: ChordToken): number[] {
  const r = c.degree - 1;
  const steps = c.ext === "s2" ? [0, 1, 4] : c.ext === "s4" ? [0, 3, 4] : c.ext === "7" ? [0, 2, 4, 6] : c.ext === "9" ? [0, 2, 4, 8] : [0, 2, 4];
  return steps.map((s) => stepToSemi(scale, r + s));
}

/** Pitch classes (0..11, relative to the tonic) of a scale. */
export function scalePcs(scale: readonly number[]): Set<number> {
  return new Set(scale.map((s) => mod(s, 12)));
}

export { mod };

/** Small deterministic PRNG (mulberry32) for ornament choices; seedable for tests. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
