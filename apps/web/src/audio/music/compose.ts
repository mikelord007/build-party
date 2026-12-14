/**
 * Turns track data into note events, one bar at a time (pure; no Web Audio). The player asks for
 * bar N of the looping form and gets pad / bass / lead / arp / drum events in beats.
 *
 * Consonance rules applied here: every pitch is derived from the scale or the current diatonic
 * chord; sustained melody notes (>= 3/4 beat) that would sit a semitone against a chord tone are
 * moved to the nearest chord tone; ornaments are diatonic grace notes only.
 */
import { chordSemis, mod, parseBarChords, parseNotes, pitchClass, SCALES, stepToSemi, totalBeats, type ChordToken } from "./theory";
import type { DrumVoice, NoteEvent, TrackDef } from "./types";

export const BPM_RANGE = [68, 126] as const;

interface MelNote {
  beat: number;
  dur: number;
  midi: number;
  passing: boolean;
  /** Scale step (0-based, relative to the lead tonic) for diatonic neighbours; null for chromatic. */
  step: number | null;
}

interface BarRef {
  section: string;
  bar: number;
}

export interface Compiled {
  track: TrackDef;
  scale: readonly number[];
  tonic: number;
  bpb: number;
  bars: BarRef[];
  melody: Map<string, MelNote[]>;
  chords: Map<string, ChordToken[][]>;
  bass: ReturnType<typeof parseNotes>;
}

const cache = new WeakMap<TrackDef, Compiled>();

/** MIDI of the lead tonic (C4..B4). */
export function leadTonic(t: TrackDef): number {
  return 60 + pitchClass(t.key);
}

function parseRef(ref: string): { id: string; shift: number } {
  const m = /^([A-Za-z0-9_]+?)([+-]\d+)?$/.exec(ref);
  if (!m) throw new Error(`bad phrase ref ${ref}`);
  return { id: m[1] as string, shift: m[2] ? Number(m[2]) : 0 };
}

/** Chord active at a beat inside a section bar. */
function chordAt(c: Compiled, section: string, bar: number, beat: number): ChordToken {
  const prog = c.chords.get(section) as ChordToken[][];
  const inBar = prog[bar % prog.length] as ChordToken[];
  const idx = Math.min(inBar.length - 1, Math.floor((beat / c.bpb) * inBar.length));
  return inBar[idx] as ChordToken;
}

export function compile(track: TrackDef): Compiled {
  const hit = cache.get(track);
  if (hit) return hit;
  const scale = SCALES[track.scale];
  const c: Compiled = { track, scale, tonic: pitchClass(track.key), bpb: track.beatsPerBar, bars: [], melody: new Map(), chords: new Map(), bass: parseNotes(track.bass) };
  for (const id of track.form) {
    const s = track.sections[id];
    if (!s) throw new Error(`${track.id}: form references missing section ${id}`);
    for (let b = 0; b < s.bars; b++) c.bars.push({ section: id, bar: b });
  }
  const lt = leadTonic(track);
  for (const [id, s] of Object.entries(track.sections)) {
    c.chords.set(id, s.chords.trim().split(/\s+/).map(parseBarChords));
    const notes: MelNote[] = [];
    let beat = 0;
    for (const ref of s.melody) {
      const { id: pid, shift } = parseRef(ref);
      const src = track.phrases[pid];
      if (src === undefined) throw new Error(`${track.id}: missing phrase ${pid}`);
      for (const t of parseNotes(src)) {
        if (t.degree !== null) {
          const step = t.degree - 1 + shift + t.octave * 7;
          notes.push({ beat, dur: t.dur, midi: lt + stepToSemi(scale, step) + t.accidental, passing: t.passing, step: t.accidental === 0 ? step : null });
        }
        beat += t.dur;
      }
    }
    // Consonance guard: a held melody note a semitone away from a chord tone moves to the nearest chord tone.
    for (const n of notes) {
      if (n.passing || n.dur < 0.75) continue;
      const bar = Math.floor(n.beat / c.bpb);
      const ch = chordAt(c, id, bar, n.beat - bar * c.bpb);
      const tones = chordSemis(scale, ch).map((x) => mod(x, 12));
      const pc = mod(n.midi - lt, 12);
      if (!tones.some((x) => mod(pc - x, 12) === 1 || mod(x - pc, 12) === 1)) continue;
      let best = n.midi;
      let bestD = 99;
      for (const x of tones) {
        for (const cand of [n.midi - mod(pc - x, 12), n.midi + mod(x - pc, 12)]) {
          const d = Math.abs(cand - n.midi);
          if (d < bestD || (d === bestD && cand < best)) {
            best = cand;
            bestD = d;
          }
        }
      }
      n.midi = best;
      n.step = null;
    }
    c.melody.set(id, notes);
  }
  cache.set(track, c);
  return c;
}

export function totalBars(track: TrackDef): number {
  return compile(track).bars.length;
}

/** Seconds per bar. */
export function barSeconds(track: TrackDef): number {
  return (track.beatsPerBar * 60) / track.bpm;
}

/**
 * Swing: maps a straight beat position to a swung one (off-beat eighths delayed by swing * 1/2 beat,
 * sixteenths in between scaled linearly; monotonic, keeps downbeats fixed).
 */
export function swingBeat(beat: number, swing: number): number {
  if (!swing) return beat;
  const whole = Math.floor(beat);
  const f = beat - whole;
  const mid = 0.5 + swing / 2;
  return whole + (f <= 0.5 ? (f / 0.5) * mid : mid + ((f - 0.5) / 0.5) * (1 - mid));
}

const DRUM_VOICES: readonly DrumVoice[] = ["kick", "snare", "hat", "shaker", "block"];

/** Base registers. */
const PAD_LOW = 55;
const BASS_LOW = 36;
const ARP_LOW = 60;

function place(pc: number, low: number): number {
  return low + mod(pc - low, 12);
}

export interface BarOptions {
  rand: () => number;
  /** Calm drum layer (build mode). */
  calm: boolean;
  /** Percussion layer for an active round (the player crossfades between the two). */
  active: boolean;
}

/** Events for absolute bar `index` (the form loops). */
export function barEvents(track: TrackDef, index: number, o: BarOptions): NoteEvent[] {
  const c = compile(track);
  const total = c.bars.length;
  const pass = Math.floor(index / total);
  const ref = c.bars[mod(index, total)] as BarRef;
  const sec = track.sections[ref.section]!;
  const bpb = c.bpb;
  const out: NoteEvent[] = [];
  const prog = c.chords.get(ref.section) as ChordToken[][];
  const barChords = prog[ref.bar % prog.length] as ChordToken[];
  const chordLen = bpb / barChords.length;
  const nextBar = c.bars[mod(index + 1, total)] as BarRef;
  const nextProg = c.chords.get(nextBar.section) as ChordToken[][];
  const nextChord = (nextProg[nextBar.bar % nextProg.length] as ChordToken[])[0] as ChordToken;
  const P = track.patches;
  const jitter = (v: number, amt: number) => Math.max(0.05, Math.min(1, v * (1 - amt / 2 + o.rand() * amt)));

  barChords.forEach((ch, ci) => {
    const semis = chordSemis(c.scale, ch);
    const start = ci * chordLen;
    // Pad: chord tones in one octave window (smooth voice leading for free).
    const padLow = PAD_LOW + (P.pad.octave ?? 0) * 12;
    const hits = track.padHits ?? [bpb];
    const scaleHits = chordLen / bpb;
    let hb = 0;
    for (const h of hits) {
      const d = Math.abs(h) * scaleHits;
      if (h > 0) for (const s of semis) out.push({ part: "pad", beat: start + hb, dur: d, midi: place(c.tonic + s, padLow), vel: 0.85 });
      hb += d;
    }
    // Bass: pattern over the whole bar but follows the chord at each note's start.
    if (ci === 0) {
      let b = 0;
      for (const t of c.bass) {
        const at = b;
        b += t.dur;
        if (t.degree === null && !t.approach) continue;
        const cur = barChords[Math.min(barChords.length - 1, Math.floor(at / chordLen))] as ChordToken;
        const cs = chordSemis(c.scale, cur);
        const root = place(c.tonic + (cs[0] as number), BASS_LOW + (P.bass.octave ?? 0) * 12);
        let midi: number;
        if (t.approach) {
          const nr = place(c.tonic + (chordSemis(c.scale, nextChord)[0] as number), BASS_LOW + (P.bass.octave ?? 0) * 12);
          const below = stepToSemi(c.scale, nextChord.degree - 2) - stepToSemi(c.scale, nextChord.degree - 1);
          midi = nr + below;
        } else {
          const idx = t.degree === 3 ? 1 : t.degree === 5 ? 2 : t.degree === 7 ? 3 : 0;
          const iv = ((cs[Math.min(idx, cs.length - 1)] as number) - (cs[0] as number)) + (t.degree === 8 ? 12 : 0);
          midi = root + iv + t.octave * 12;
        }
        out.push({ part: "bass", beat: at, dur: t.dur, midi, vel: jitter(0.9, 0.12) });
      }
    }
    // Arp: chord tones over two octaves.
    if (track.arp && P.arp && sec.arp !== false) {
      const r = place(c.tonic + (semis[0] as number), ARP_LOW + (P.arp.octave ?? 0) * 12);
      const tones = [...semis.map((s) => r + s - (semis[0] as number)), ...semis.map((s) => r + 12 + s - (semis[0] as number))];
      const seq = pass % 2 === 1 ? [...track.arp.seq].reverse() : track.arp.seq;
      const steps = Math.round(chordLen / track.arp.step);
      for (let i = 0; i < steps; i++) {
        const k = seq[(Math.round(start / track.arp.step) + i) % seq.length] as number;
        if (k < 0) continue;
        out.push({ part: "arp", beat: start + i * track.arp.step, dur: track.arp.step, midi: tones[k % tones.length] as number, vel: jitter(i % 2 === 0 ? 0.85 : 0.65, 0.15) });
      }
    }
  });

  // Melody (composed) with light ornamentation.
  const mel = c.melody.get(ref.section) ?? [];
  const from = ref.bar * bpb;
  const leadVel = sec.lead ?? 1;
  const lt = leadTonic(track);
  const lo = (P.lead.octave ?? 0) * 12;
  for (const n of mel) {
    if (n.beat < from || n.beat >= from + bpb) continue;
    const beat = n.beat - from;
    const vel = jitter(0.85 * leadVel, 0.16);
    if (n.step !== null && n.dur >= 1 && o.rand() < 0.14) {
      const g = 0.125;
      out.push({ part: "lead", beat, dur: g, midi: lo + lt + stepToSemi(c.scale, n.step + 1), vel: vel * 0.7, ornament: true });
      out.push({ part: "lead", beat: beat + g, dur: n.dur - g, midi: lo + n.midi, vel, passing: n.passing });
    } else out.push({ part: "lead", beat, dur: n.dur, midi: lo + n.midi, vel, passing: n.passing });
  }

  // Drums: calm layer always, active layer when a round is on.
  const steps = bpb * 4;
  const layers: [("drum" | "perc"), typeof track.drums.calm][] = [];
  if (o.calm) layers.push(["drum", track.drums.calm]);
  if (o.active) layers.push(["perc", track.drums.active]);
  for (const [part, pat] of layers) {
    if (!pat) continue;
    for (const v of DRUM_VOICES) {
      const s = pat[v];
      if (!s) continue;
      const bars = s.length / steps;
      const off = (mod(index, bars) | 0) * steps;
      for (let i = 0; i < steps; i++) {
        const ch = s[off + i];
        if (ch !== "x" && ch !== "o") continue;
        out.push({ part, drum: v, beat: i / 4, dur: 0.25, midi: 0, vel: jitter(ch === "x" ? 1 : 0.55, 0.12) });
      }
    }
  }
  return out;
}

/** Static checks used by tests (and handy when authoring a new track). Returns problems found. */
export function validateTrack(t: TrackDef): string[] {
  const errs: string[] = [];
  const e = (m: string) => errs.push(`${t.id}: ${m}`);
  if (t.bpm < BPM_RANGE[0] || t.bpm > BPM_RANGE[1]) e(`tempo ${t.bpm} out of range`);
  let c: Compiled;
  try {
    c = compile(t);
  } catch (err) {
    e(String(err));
    return errs;
  }
  const bpb = t.beatsPerBar;
  for (const [id, s] of Object.entries(t.sections)) {
    if (s.bars < 16 || s.bars > 32) e(`section ${id} has ${s.bars} bars (16-32)`);
    const prog = c.chords.get(id) as ChordToken[][];
    if (s.bars % prog.length !== 0) e(`section ${id}: ${prog.length} chord bars do not divide ${s.bars}`);
    for (const bar of prog)
      for (const ch of bar) {
        const semis = chordSemis(c.scale, ch);
        if (ch.ext !== "s2" && ch.ext !== "s4" && (semis[2] as number) - (semis[0] as number) !== 7) e(`section ${id}: chord ${ch.degree}${ch.ext} has no perfect fifth`);
        if (ch.ext === "s4" && (semis[1] as number) - (semis[0] as number) !== 5) e(`section ${id}: sus4 on ${ch.degree} is not a perfect fourth`);
      }
    let beats = 0;
    for (const ref of s.melody) {
      const { id: pid } = parseRef(ref);
      const src = t.phrases[pid];
      if (src === undefined) continue;
      const len = totalBeats(parseNotes(src));
      if (len % bpb !== 0) e(`phrase ${pid} is ${len} beats (not whole bars)`);
      beats += len;
    }
    if (beats !== s.bars * bpb) e(`section ${id}: melody ${beats} beats != ${s.bars * bpb}`);
  }
  for (const [pid, src] of Object.entries(t.phrases)) for (const n of parseNotes(src)) if (n.accidental !== 0 && !n.passing) e(`phrase ${pid}: unmarked chromatic note`);
  const bassBeats = totalBeats(c.bass);
  if (bassBeats !== bpb) e(`bass pattern is ${bassBeats} beats (bar = ${bpb})`);
  if (c.bass.some((n) => n.accidental !== 0)) e("bass pattern has accidentals");
  for (const pat of [t.drums.calm, t.drums.active])
    for (const [v, s] of Object.entries(pat ?? {})) if (!s || s.length % (bpb * 4) !== 0) e(`drum ${v} pattern length ${s?.length} is not whole bars`);
  if (t.arp && !t.patches.arp) e("arp without an arp patch");
  if (t.padHits && t.padHits.reduce((a, b) => a + Math.abs(b), 0) !== bpb) e("padHits do not fill a bar");
  return errs;
}
