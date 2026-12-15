/**
 * Offline render entry for the demo video (bundled by scripts/render-music.mjs, run in headless
 * Chromium). Mirrors apps/web/src/audio/music/player.ts (TrackPlayer + MusicDirector's shared graph)
 * but schedules every bar up front into an OfflineAudioContext instead of a lookahead scheduler.
 * Copied files in this folder: types, theory, presets, tracks, compose, synth (unchanged); noise.ts
 * is a copy of noiseBuffer() from apps/web/src/audio/sounds.ts.
 */
import { barEvents, barSeconds, swingBeat } from "./compose";
import { noiseBuffer } from "./noise";
import { BUTTERWORTH, createReverb, DRUM_LEN, playDrum, playTone, toneEnd, VoicePool } from "./synth";
import { rng } from "./theory";
import { TRACKS } from "./tracks";
import type { Part, Patch } from "./types";

const PRIO: Record<Part, 0 | 1 | 2> = { lead: 2, bass: 2, pad: 1, arp: 0, drum: 0, perc: 0 };

export interface RenderOpts {
  trackId: string;
  seconds: number;
  seed: number;
  /** Bars of the calm (build) drum layer before the active (round) percussion layer takes over. */
  introBars: number;
}

export async function renderTrack(o: RenderOpts): Promise<{ left: Float32Array; right: Float32Array; bpm: number; name: string; dropped: number }> {
  const track = TRACKS.find((t) => t.id === o.trackId);
  if (!track) throw new Error(`no track ${o.trackId}; have ${TRACKS.map((t) => t.id).join(", ")}`);
  // Deterministic: the drum noise offset uses Math.random.
  const r0 = rng(o.seed ^ 0x5bd1e995);
  Math.random = r0;
  const sr = 44100;
  const c = new OfflineAudioContext(2, Math.ceil(o.seconds * sr), sr);
  const noise = noiseBuffer(c);

  // Shared graph (as MusicDirector.start): mix -> DC blocker -> gentle low-pass -> destination; FDN reverb.
  const mix = c.createGain();
  const dc = c.createBiquadFilter();
  dc.type = "highpass";
  dc.frequency.value = 25;
  dc.Q.value = BUTTERWORTH;
  const lp = c.createBiquadFilter();
  lp.type = "lowpass";
  lp.frequency.value = 5500;
  lp.Q.value = BUTTERWORTH;
  mix.connect(dc).connect(lp).connect(c.destination);
  const rv = createReverb(c);
  const rvOut = c.createGain();
  rvOut.gain.value = 0.6;
  rv.output.connect(rvOut).connect(mix);

  // TrackPlayer bus.
  const out = c.createGain();
  const send = c.createGain();
  const trim = c.createGain();
  trim.gain.value = track.gain ?? 1;
  out.connect(trim).connect(mix);
  send.connect(rv.input);
  const spb = 60 / track.bpm;
  const echo = c.createDelay(2);
  echo.delayTime.value = (track.echoBeats ?? 0.75) * spb;
  const echoLp = c.createBiquadFilter();
  echoLp.type = "lowpass";
  echoLp.frequency.value = 2200;
  echoLp.Q.value = BUTTERWORTH;
  const echoHp = c.createBiquadFilter();
  echoHp.type = "highpass";
  echoHp.frequency.value = 60;
  echoHp.Q.value = BUTTERWORTH;
  const echoFb = c.createGain();
  echoFb.gain.value = 0.3;
  const echoWet = c.createGain();
  echoWet.gain.value = 0.5;
  echo.connect(echoLp).connect(echoHp).connect(echoFb).connect(echo);
  echoHp.connect(echoWet);
  echoWet.connect(out);
  echoWet.connect(send);
  const P = track.patches;
  const buses = new Map<Part, GainNode>();
  const parts: [Part, Patch | null][] = [["pad", P.pad], ["bass", P.bass], ["lead", P.lead], ["arp", P.arp ?? null], ["drum", null], ["perc", null]];
  for (const [part, patch] of parts) {
    const b = c.createGain();
    b.connect(out);
    const rvAmt = patch?.reverb ?? (part === "drum" || part === "perc" ? 0.12 : 0);
    if (rvAmt > 0) {
      const s = c.createGain();
      s.gain.value = rvAmt;
      b.connect(s).connect(send);
    }
    if (patch?.echo) {
      const s = c.createGain();
      s.gain.value = patch.echo;
      b.connect(s).connect(echo);
    }
    buses.set(part, b);
  }
  const bar = barSeconds(track);
  const start = 0.05;
  // Calm drum layer for the intro, crossfading (3 s, as setIntensity) into the round percussion layer.
  const switchAt = start + o.introBars * bar;
  const dg = buses.get("drum")!.gain;
  const pg = buses.get("perc")!.gain;
  dg.setValueAtTime(1, 0);
  dg.setValueAtTime(1, switchAt - 1.5);
  dg.linearRampToValueAtTime(0, switchAt + 1.5);
  pg.setValueAtTime(0, 0);
  pg.setValueAtTime(0, switchAt - 1.5);
  pg.linearRampToValueAtTime(1, switchAt + 1.5);
  out.gain.value = 1;
  send.gain.value = 1;

  const rand = rng(o.seed);
  const pool = new VoicePool(24);
  const nBars = Math.ceil((o.seconds - start) / bar);
  for (let n = 0; n < nBars; n++) {
    const barStart = start + n * bar;
    const near = Math.abs(barStart - switchAt) < bar * 1.5;
    const evs = barEvents(track, n, { rand, calm: barStart < switchAt + bar || near, active: barStart >= switchAt - bar || near });
    for (const ev of evs) {
      const s0 = swingBeat(ev.beat, track.swing);
      const s1 = swingBeat(ev.beat + ev.dur, track.swing);
      const time = barStart + s0 * spb;
      const dur = (s1 - s0) * spb;
      if (time >= o.seconds) continue;
      const bus = buses.get(ev.part);
      if (!bus) continue;
      if (ev.drum) {
        if (!pool.admit(time, time + DRUM_LEN[ev.drum], 0)) continue;
        playDrum(c, bus, noise, ev.drum, time, ev.vel);
        continue;
      }
      const patch = ev.part === "pad" ? P.pad : ev.part === "bass" ? P.bass : ev.part === "lead" ? P.lead : P.arp;
      if (!patch) continue;
      if (!pool.admit(time, toneEnd(patch, time, dur), PRIO[ev.part])) continue;
      playTone(c, bus, patch, ev.midi, time, dur, ev.vel);
    }
  }
  const buf = await c.startRendering();
  return { left: buf.getChannelData(0), right: buf.getChannelData(1), bpm: track.bpm, name: track.name, dropped: pool.dropped };
}

(globalThis as unknown as { renderTrack: typeof renderTrack }).renderTrack = renderTrack;
