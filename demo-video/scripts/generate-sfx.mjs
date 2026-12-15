// Generates the demo video's sound effects: pure Node, no dependencies, deterministic (seeded noise).
// Palette: dry, soft-attack, wooden / paper / felt. Writes 44.1 kHz mono 16-bit WAVs to public/sfx/.
// Usage: npm run sfx
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SR = 44100;
const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, "..", "public", "sfx");

// ---------- helpers ----------
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const buf = (sec) => new Float64Array(Math.round(sec * SR));
const noise = (n, seed) => {
  const r = mulberry32(seed);
  const o = new Float64Array(n);
  for (let i = 0; i < n; i++) o[i] = r() * 2 - 1;
  return o;
};

/** RBJ biquad; `freq` may be a number or a function of sample index (time-varying). */
function biquad(x, type, freq, q = 0.707) {
  const y = new Float64Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  let b0, b1, b2, a1, a2, lastF = -1;
  for (let i = 0; i < x.length; i++) {
    const f = typeof freq === "function" ? freq(i) : freq;
    if (f !== lastF) {
      lastF = f;
      const w = (2 * Math.PI * Math.min(f, SR * 0.45)) / SR;
      const cw = Math.cos(w), sw = Math.sin(w), al = sw / (2 * q);
      let nb0, nb1, nb2;
      if (type === "lowpass") [nb0, nb1, nb2] = [(1 - cw) / 2, 1 - cw, (1 - cw) / 2];
      else if (type === "highpass") [nb0, nb1, nb2] = [(1 + cw) / 2, -(1 + cw), (1 + cw) / 2];
      else [nb0, nb1, nb2] = [al, 0, -al]; // bandpass, 0 dB peak
      const a0 = 1 + al;
      b0 = nb0 / a0; b1 = nb1 / a0; b2 = nb2 / a0; a1 = (-2 * cw) / a0; a2 = (1 - al) / a0;
    }
    const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v;
    y[i] = v;
  }
  return y;
}

/** Decaying sine partial (wood / felt modes). attack in s (raised cosine), tau = decay time constant. */
function partial(o, { f, amp, tau, attack = 0.001, at = 0, fEnd, glide = 0.05 }) {
  const s0 = Math.round(at * SR);
  let ph = 0;
  for (let i = s0; i < o.length; i++) {
    const t = (i - s0) / SR;
    const fr = fEnd ? fEnd + (f - fEnd) * Math.exp(-t / glide) : f;
    ph += (2 * Math.PI * fr) / SR;
    const a = t < attack ? 0.5 - 0.5 * Math.cos((Math.PI * t) / attack) : 1;
    o[i] += amp * a * Math.exp(-t / tau) * Math.sin(ph);
  }
}
const mixInto = (o, x, gain = 1, at = 0) => {
  const s0 = Math.round(at * SR);
  for (let i = 0; i < x.length && s0 + i < o.length; i++) o[s0 + i] += x[i] * gain;
};
const envelope = (x, fn) => {
  for (let i = 0; i < x.length; i++) x[i] *= fn(i / SR);
  return x;
};
/** Soft fade-in / fade-out at the buffer edges (no clicks), then normalise peak to `db` dBFS. */
function finish(x, db, fadeIn = 0.001, fadeOut = 0.02) {
  const fi = Math.max(1, Math.round(fadeIn * SR)), fo = Math.max(1, Math.round(fadeOut * SR));
  for (let i = 0; i < fi; i++) x[i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / fi);
  for (let i = 0; i < fo; i++) x[x.length - 1 - i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / fo);
  let pk = 0;
  for (const v of x) pk = Math.max(pk, Math.abs(v));
  const k = pk > 0 ? 10 ** (db / 20) / pk : 1;
  for (let i = 0; i < x.length; i++) x[i] *= k;
  return x;
}
function wav(x) {
  const data = Buffer.alloc(x.length * 2);
  for (let i = 0; i < x.length; i++) data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767))), i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8);
  h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** One wooden strike: inharmonic bar modes (1 : 2.76 : 5.4) plus a short low-passed noise contact. */
function woodHit(o, f, amp, at, seed, tau = 0.014) {
  partial(o, { f, amp, tau, attack: 0.0012, at });
  partial(o, { f: f * 2.76, amp: amp * 0.35, tau: tau * 0.55, attack: 0.001, at });
  partial(o, { f: f * 5.4, amp: amp * 0.12, tau: tau * 0.3, attack: 0.001, at });
  const n = biquad(noise(Math.round(0.012 * SR), seed), "bandpass", f * 1.6, 1.2);
  envelope(n, (t) => Math.exp(-t / 0.0025));
  mixInto(o, n, amp * 0.5, at);
}

// ---------- sounds ----------
const SFX = {
  // Wood block: a single dry knock, mid-high pitch, very short ring.
  tick() {
    const o = buf(0.08);
    woodHit(o, 1650, 1, 0, 11, 0.013);
    return finish(o, -6, 0.0008, 0.01);
  },
  // Cork pop: a hollow resonance that bends upward as the cork leaves, plus a puff of air.
  pop() {
    const o = buf(0.12);
    partial(o, { f: 520, fEnd: 900, glide: 0.012, amp: 1, tau: 0.022, attack: 0.0025 }); // starts low, rises to 900
    partial(o, { f: 1100, fEnd: 1850, glide: 0.012, amp: 0.18, tau: 0.012, attack: 0.002 });
    const air = biquad(biquad(noise(o.length, 21), "lowpass", 2500), "highpass", 300);
    envelope(air, (t) => (t < 0.003 ? t / 0.003 : Math.exp(-(t - 0.003) / 0.018)));
    mixInto(o, air, 0.35);
    return finish(o, -6, 0.002, 0.02);
  },
  // Two wooden blocks clacking: two strikes ~22 ms apart, slightly different pitches.
  snap() {
    const o = buf(0.15);
    woodHit(o, 1180, 1, 0, 31, 0.018);
    woodHit(o, 1420, 0.7, 0.022, 32, 0.016);
    const body = buf(0.15);
    partial(body, { f: 260, amp: 0.25, tau: 0.02, attack: 0.002 });
    mixInto(o, body);
    return finish(o, -6, 0.0008, 0.02);
  },
  // Soft paper whoosh: band-passed noise, gentle swell and fall, centre drifting up a little.
  whoosh() {
    const dur = 0.35;
    const n = noise(Math.round(dur * SR), 41);
    const N = n.length;
    const centre = (i) => 650 + 900 * Math.sin((Math.PI * i) / N) ** 1.5;
    let x = biquad(n, "bandpass", centre, 0.9);
    x = biquad(x, "lowpass", 3200, 0.707);
    x = biquad(x, "highpass", 250, 0.707);
    envelope(x, (t) => {
      const p = t / dur;
      return p < 0.55 ? Math.sin((Math.PI / 2) * (p / 0.55)) ** 2 : Math.cos((Math.PI / 2) * ((p - 0.55) / 0.45)) ** 1.5;
    });
    // A subtle paper texture: slow random amplitude flutter.
    const r = mulberry32(42);
    let g = 1, tgt = 1;
    for (let i = 0; i < x.length; i++) {
      if (i % 220 === 0) tgt = 0.75 + r() * 0.25;
      g += (tgt - g) * 0.01;
      x[i] *= g;
    }
    return finish(x, -6, 0.005, 0.03);
  },
  // Soft felt thud: low sine body with a slight pitch drop, padded attack, muffled noise contact.
  thud() {
    const o = buf(0.3);
    partial(o, { f: 95, fEnd: 58, glide: 0.03, amp: 1, tau: 0.075, attack: 0.006 });
    partial(o, { f: 190, fEnd: 140, glide: 0.02, amp: 0.25, tau: 0.03, attack: 0.005 });
    const felt = biquad(biquad(noise(o.length, 51), "lowpass", 380), "lowpass", 380);
    envelope(felt, (t) => (t < 0.004 ? t / 0.004 : Math.exp(-(t - 0.004) / 0.02)));
    mixInto(o, felt, 0.6);
    return finish(o, -6, 0.004, 0.04);
  },
  // Very short, quiet pencil scratch: grainy high band noise with irregular stroke pressure.
  draw() {
    const dur = 0.25;
    let x = noise(Math.round(dur * SR), 61);
    x = biquad(x, "bandpass", 4200, 0.8);
    x = biquad(x, "lowpass", 7000, 0.707);
    const r = mulberry32(62);
    let g = 0, tgt = 0;
    for (let i = 0; i < x.length; i++) {
      if (i % 160 === 0) tgt = r() < 0.75 ? 0.4 + r() * 0.6 : 0.1; // graphite grains catching the paper
      g += (tgt - g) * 0.05;
      const t = i / SR;
      const stroke = Math.sin(Math.PI * Math.min(1, t / dur)) ** 0.7;
      x[i] *= g * stroke;
    }
    return finish(x, -14, 0.01, 0.03);
  },
  // Tape stop: a warm tone (few harmonics, low-passed) whose pitch falls as the reel slows.
  "tape-stop"() {
    const dur = 0.3;
    const o = buf(dur);
    let ph = 0;
    for (let i = 0; i < o.length; i++) {
      const t = i / SR;
      const speed = Math.max(0, 1 - t / dur) ** 1.6;
      const f = 25 + 260 * speed;
      ph += (2 * Math.PI * f) / SR;
      const tone = Math.sin(ph) + 0.35 * Math.sin(2 * ph) + 0.15 * Math.sin(3 * ph);
      o[i] = tone * (0.35 + 0.65 * speed);
    }
    const x = biquad(o, "lowpass", (i) => 400 + 1800 * Math.max(0, 1 - i / o.length) ** 1.6, 0.707);
    return finish(x, -6, 0.004, 0.04);
  },
};

mkdirSync(outDir, { recursive: true });
for (const [name, fn] of Object.entries(SFX)) {
  const x = fn();
  writeFileSync(path.join(outDir, `${name}.wav`), wav(x));
  let pk = 0;
  for (const v of x) pk = Math.max(pk, Math.abs(v));
  console.log(`${name}.wav  ${((x.length / SR) * 1000).toFixed(0)} ms  peak ${(20 * Math.log10(pk)).toFixed(1)} dBFS`);
}
