/**
 * Timbre presets. Only sine / triangle and low-passed (soft) saw layers, integer FM ratios, slow pad
 * attacks. Levels are per-voice peaks at velocity 1, staged so a full mix (4 pad voices + bass + lead
 * + arp + drums) peaks below ~0.9 before the music bus and averages around -12 dBFS.
 */
import type { Patch } from "./types";

const P = (base: Patch, o: Partial<Patch> = {}): Patch => ({ ...base, ...o });

export const PAD = {
  warm: { osc: [["triangle", 1, 0.6], ["sawtooth", 1, 0.4]], detune: 9, cutoff: 900, q: 0.5, a: 1.2, d: 1, s: 0.8, r: 2.2, level: 0.05, reverb: 0.5 },
  glass: { osc: [["sine", 1, 0.55], ["triangle", 2, 0.2], ["sine", 1, 0.25]], detune: 7, cutoff: 2200, a: 0.9, d: 1, s: 0.7, r: 2.5, level: 0.05, reverb: 0.6 },
  choir: { osc: [["sawtooth", 1, 0.5], ["sawtooth", 1, 0.5]], detune: 14, cutoff: 700, q: 0.4, a: 1.6, d: 1, s: 0.85, r: 2.8, vibrato: 6, level: 0.042, reverb: 0.65 },
  organ: { osc: [["sine", 1, 0.7], ["sine", 2, 0.22], ["sine", 3, 0.08]], cutoff: 3000, a: 0.3, d: 0.5, s: 0.9, r: 1, level: 0.042, reverb: 0.35 },
  strings: { osc: [["sawtooth", 1, 0.5], ["triangle", 1, 0.5]], detune: 10, cutoff: 1300, q: 0.5, a: 0.8, d: 1, s: 0.8, r: 1.6, vibrato: 5, level: 0.045, reverb: 0.5 },
} satisfies Record<string, Patch>;

export const BASS = {
  round: { osc: [["sine", 1, 0.8], ["triangle", 1, 0.2]], cutoff: 500, a: 0.01, d: 0.4, s: 0.7, r: 0.25, level: 0.2 },
  pluck: { osc: [["triangle", 1, 1]], cutoff: 700, filterEnv: 2.5, fdecay: 0.2, a: 0.005, d: 0.5, s: 0.3, r: 0.2, level: 0.21 },
  sub: { osc: [["sine", 1, 1]], cutoff: 300, a: 0.03, d: 0.3, s: 0.85, r: 0.35, level: 0.2 },
  warm: { osc: [["sawtooth", 1, 0.4], ["sine", 1, 0.6]], cutoff: 420, a: 0.01, d: 0.3, s: 0.6, r: 0.2, level: 0.17 },
} satisfies Record<string, Patch>;

export const LEAD = {
  epiano: { osc: [["sine", 1, 1]], fm: { ratio: 1, index: 1.2, decay: 0.6 }, cutoff: 3500, a: 0.005, d: 1.4, s: 0.25, r: 0.6, level: 0.12, reverb: 0.3, echo: 0.2 },
  pluck: { osc: [["triangle", 1, 0.8], ["sine", 2, 0.2]], cutoff: 1800, filterEnv: 2, fdecay: 0.15, a: 0.004, d: 0.45, s: 0, r: 0.3, level: 0.13, reverb: 0.3, echo: 0.25 },
  bell: { osc: [["sine", 1, 1]], fm: { ratio: 3, index: 0.9, decay: 0.8 }, cutoff: 5000, a: 0.003, d: 1.6, s: 0, r: 1, level: 0.085, octave: 1, reverb: 0.5, echo: 0.3 },
  flute: { osc: [["sine", 1, 0.85], ["triangle", 1, 0.15]], cutoff: 2500, a: 0.07, d: 0.3, s: 0.8, r: 0.25, vibrato: 9, level: 0.1, reverb: 0.4, echo: 0.15 },
  marimba: { osc: [["sine", 1, 1]], fm: { ratio: 4, index: 0.7, decay: 0.08 }, cutoff: 4000, a: 0.002, d: 0.5, s: 0, r: 0.2, level: 0.14, reverb: 0.25, echo: 0.1 },
  musicbox: { osc: [["sine", 1, 1]], fm: { ratio: 5, index: 0.5, decay: 0.25 }, cutoff: 5000, a: 0.002, d: 1.2, s: 0, r: 0.6, level: 0.08, octave: 1, reverb: 0.45, echo: 0.2 },
  accordion: { osc: [["sawtooth", 1, 0.5], ["sawtooth", 1, 0.5]], detune: 12, cutoff: 1500, a: 0.03, d: 0.2, s: 0.8, r: 0.15, level: 0.07, reverb: 0.25 },
  whistle: { osc: [["sine", 1, 1]], cutoff: 3000, a: 0.04, d: 0.2, s: 0.85, r: 0.2, vibrato: 12, level: 0.085, reverb: 0.35, echo: 0.15 },
  mallet: { osc: [["sine", 1, 0.85], ["sine", 4, 0.12]], cutoff: 4000, a: 0.003, d: 1.6, s: 0, r: 0.8, level: 0.11, reverb: 0.45, echo: 0.2 },
  lute: { osc: [["triangle", 1, 0.7], ["sawtooth", 1, 0.3]], cutoff: 1400, filterEnv: 2.5, fdecay: 0.12, a: 0.003, d: 0.6, s: 0, r: 0.3, level: 0.11, reverb: 0.35, echo: 0.15 },
  glassLead: { osc: [["sine", 1, 0.9], ["triangle", 2, 0.1]], cutoff: 3000, a: 0.05, d: 0.6, s: 0.6, r: 0.8, vibrato: 7, level: 0.09, reverb: 0.55, echo: 0.35 },
} satisfies Record<string, Patch>;

export const ARP = {
  pluck: P(LEAD.pluck, { level: 0.065, reverb: 0.35, echo: 0.3 }),
  bell: P(LEAD.bell, { level: 0.045, reverb: 0.55, echo: 0.35 }),
  marimba: P(LEAD.marimba, { level: 0.07 }),
  musicbox: P(LEAD.musicbox, { level: 0.045 }),
  epiano: P(LEAD.epiano, { level: 0.06, d: 0.6, s: 0 }),
  lute: P(LEAD.lute, { level: 0.06 }),
} satisfies Record<string, Patch>;

export { P as patch };
