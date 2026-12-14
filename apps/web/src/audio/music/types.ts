/**
 * Data model for the generative music tracks (src/audio/music). A track is pure data: tempo, key,
 * scale, sections with chord progressions and composed melody phrases, part patterns and timbres.
 * `compose.ts` turns it into note events; `player.ts` turns events into Web Audio voices.
 *
 * Note grammar (melody phrases and bass patterns), tokens separated by spaces:
 *   `<octave marks><accidental><degree><passing>:<beats>`
 *   - degree 1..7 of the track's scale (melody: relative to the tonic; bass: chord tone 1/3/5/7, 8 = root
 *     an octave up, `n` = diatonic step below the next chord's root, an approach note)
 *   - octave marks: `^` one octave up, `_` one octave down (repeatable)
 *   - accidental `#` / `b` is only allowed together with the passing mark `!` (tests enforce it)
 *   - `r` is a rest; `:<beats>` may be omitted to reuse the previous duration (starts at 1)
 * Chord grammar (one token per bar, `a,b` splits a bar in two halves): `<degree><ext>` where ext is
 *   "" (triad), `7` (diatonic seventh), `9` (add9), `s2` / `s4` (suspended). Always diatonic.
 * Melody section refs: a phrase id, optionally `+n` / `-n` (diatonic transposition: motif sequences).
 */

export type ScaleName = "major" | "minor" | "dorian" | "mixolydian" | "lydian";

export type Mood =
  | "cosy"
  | "calm"
  | "bright"
  | "adventure"
  | "energetic"
  | "playful"
  | "island"
  | "night"
  | "dreamy"
  | "snowy"
  | "pirate"
  | "scifi"
  | "underwater"
  | "sunrise"
  | "medieval";

/** One oscillator layer: wave, frequency ratio to the note, relative gain. */
export type OscLayer = readonly [OscillatorType, number, number];

export interface Patch {
  osc: readonly OscLayer[];
  /** Detune spread in cents between layers (alternating +/-). */
  detune?: number;
  /** Low-pass cutoff (Hz) at sustain. */
  cutoff: number;
  q?: number;
  /** Filter envelope: cutoff starts at cutoff * filterEnv and settles over `fdecay` s. */
  filterEnv?: number;
  fdecay?: number;
  a: number;
  d: number;
  /** Sustain level 0..1 (0 = plucked, decays to silence). */
  s: number;
  r: number;
  /** Gentle FM (integer ratios keep it harmonic): modulator ratio, index, index decay (s). */
  fm?: { ratio: number; index: number; decay: number };
  /** Vibrato depth in cents (5 Hz, fades in after 0.3 s). */
  vibrato?: number;
  /** Per-note peak gain at velocity 1. */
  level: number;
  /** Octave shift for the part (applied on top of the part's base register). */
  octave?: number;
  /** Sends 0..1. */
  reverb?: number;
  echo?: number;
}

export type DrumVoice = "kick" | "snare" | "hat" | "shaker" | "block";

/**
 * Drum pattern: per voice a string on a 16th-note grid (`x` accent, `o` soft, `.` rest), length a
 * whole number of bars (beatsPerBar * 4 steps per bar).
 */
export type DrumPattern = Partial<Record<DrumVoice, string>>;

export interface SectionDef {
  bars: number;
  /** One chord token per bar, repeated to fill the section. */
  chords: string;
  /** Phrase refs in order; their total length must equal the section length. */
  melody: readonly string[];
  /** Arpeggio plays in this section (default true when the track has an arp). */
  arp?: boolean;
  /** Melody velocity scale for this section (B sections can be softer). */
  lead?: number;
}

export interface ArpDef {
  /** Indices into the chord's tones spread over two octaves (0 = root); -1 = rest. */
  seq: readonly number[];
  /** Step length in beats. */
  step: number;
}

export interface TrackDef {
  id: string;
  name: string;
  moods: readonly Mood[];
  bpm: number;
  /** Tonic pitch class name, e.g. "F", "Bb", "F#". */
  key: string;
  scale: ScaleName;
  beatsPerBar: 3 | 4;
  /** 0 = straight; 1/3 = triplet feel (compound / shuffle). */
  swing: number;
  form: readonly string[];
  sections: Readonly<Record<string, SectionDef>>;
  phrases: Readonly<Record<string, string>>;
  /** One bar of bass in the note grammar (chord-tone degrees). */
  bass: string;
  /** Pad re-strike rhythm in beats (default: hold the chord). */
  padHits?: readonly number[];
  arp?: ArpDef;
  drums: { calm?: DrumPattern; active: DrumPattern };
  patches: { pad: Patch; bass: Patch; lead: Patch; arp?: Patch };
  /** Echo time in beats (default 0.75 = dotted eighth). */
  echoBeats?: number;
  /** Linear output trim for the whole track (default 1), measured offline so tracks sit level. */
  gain?: number;
}

export type Part = "pad" | "bass" | "lead" | "arp" | "drum" | "perc";

export interface NoteEvent {
  part: Part;
  /** Beat position inside the bar (straight time; swing is applied when converting to seconds). */
  beat: number;
  /** Length in beats. */
  dur: number;
  /** MIDI note (unused for drums). */
  midi: number;
  vel: number;
  /** Chromatic passing tone explicitly marked `!` in the data. */
  passing?: boolean;
  /** Ornament added by controlled randomness (a diatonic grace note). */
  ornament?: boolean;
  drum?: DrumVoice;
}
