// Renders one track of the Build Party in-game music engine (copied into scripts/music-engine/) offline
// in headless Chromium (OfflineAudioContext, 44.1 kHz stereo) and writes public/music/track.wav (16-bit
// PCM, peak-normalised to -1 dBFS) + public/music/track.json.
// Usage: npm run music [-- --track bouncy-castle --seconds 160 --seed 7 --intro 4]
import { build } from "esbuild";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const trackId = arg("track", "bouncy-castle");
const seconds = Number(arg("seconds", 160));
const seed = Number(arg("seed", 7));
const introBars = Number(arg("intro", 4));

function loadPlaywright() {
  const tries = [path.join(root, "package.json"), path.resolve(root, "..", "package.json")];
  if (process.env.PLAYWRIGHT_DIR) tries.unshift(path.join(process.env.PLAYWRIGHT_DIR, "package.json"));
  for (const p of tries) {
    try {
      return createRequire(p)("playwright");
    } catch {
      /* next */
    }
  }
  // pnpm store fallback (repo root node_modules/.pnpm/playwright@*/node_modules/playwright).
  const req = createRequire(path.resolve(root, "..", "package.json"));
  const fs = req("node:fs");
  const store = path.resolve(root, "..", "node_modules", ".pnpm");
  const dir = fs.existsSync(store) ? fs.readdirSync(store).find((d) => /^playwright@/.test(d)) : null;
  if (dir) return createRequire(path.join(store, dir, "node_modules", "playwright", "package.json"))("playwright");
  throw new Error("playwright not found; set PLAYWRIGHT_DIR to a folder containing node_modules/playwright");
}

const bundle = await build({
  entryPoints: [path.join(here, "music-engine", "render.ts")],
  bundle: true,
  write: false,
  format: "iife",
  target: "es2022",
});
const code = bundle.outputFiles[0].text;

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ headless: true });
let res;
try {
  const page = await browser.newPage();
  await page.setContent("<!doctype html><html><body></body></html>");
  await page.addScriptTag({ content: code });
  const t0 = Date.now();
  res = await page.evaluate(async (o) => {
    const r = await globalThis.renderTrack(o);
    // Interleave to Int16 after normalising here, so only a compact array crosses the bridge.
    let peak = 0;
    let bad = 0;
    for (const ch of [r.left, r.right])
      for (let i = 0; i < ch.length; i++) {
        const v = ch[i];
        if (!Number.isFinite(v)) bad++;
        else if (Math.abs(v) > peak) peak = Math.abs(v);
      }
    const target = Math.pow(10, -1 / 20);
    const k = peak > 0 ? target / peak : 1;
    const n = r.left.length;
    const pcm = new Int16Array(n * 2);
    let ss = 0;
    for (let i = 0; i < n; i++) {
      const l = Number.isFinite(r.left[i]) ? r.left[i] * k : 0;
      const rr = Number.isFinite(r.right[i]) ? r.right[i] * k : 0;
      ss += l * l + rr * rr;
      pcm[2 * i] = Math.max(-32768, Math.min(32767, Math.round(l * 32767)));
      pcm[2 * i + 1] = Math.max(-32768, Math.min(32767, Math.round(rr * 32767)));
    }
    // Base64 the bytes (chunked) to move them out of the page.
    const bytes = new Uint8Array(pcm.buffer);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return { b64: btoa(bin), frames: n, rawPeak: peak, gain: k, rmsDb: 20 * Math.log10(Math.sqrt(ss / (2 * n)) || 1e-9), bad, bpm: r.bpm, name: r.name, dropped: r.dropped };
  }, { trackId, seconds, seed, introBars });
  console.log(`rendered in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
} finally {
  await browser.close();
}

const data = Buffer.from(res.b64, "base64");
const sr = 44100;
const h = Buffer.alloc(44);
h.write("RIFF", 0);
h.writeUInt32LE(36 + data.length, 4);
h.write("WAVE", 8);
h.write("fmt ", 12);
h.writeUInt32LE(16, 16);
h.writeUInt16LE(1, 20);
h.writeUInt16LE(2, 22);
h.writeUInt32LE(sr, 24);
h.writeUInt32LE(sr * 4, 28);
h.writeUInt16LE(4, 32);
h.writeUInt16LE(16, 34);
h.write("data", 36);
h.writeUInt32LE(data.length, 40);
const outDir = path.join(root, "public", "music");
mkdirSync(outDir, { recursive: true });
writeFileSync(path.join(outDir, "track.wav"), Buffer.concat([h, data]));
const durationSec = Math.round((res.frames / sr) * 1000) / 1000;
writeFileSync(
  path.join(outDir, "track.json"),
  JSON.stringify(
    { bpm: res.bpm, durationSec, source: "Build Party in-game music engine (original, synthesised; no third-party samples)", trackId },
    null,
    2,
  ) + "\n",
);
console.log(
  `${trackId} ("${res.name}") ${res.bpm} bpm, ${durationSec} s; raw peak ${(20 * Math.log10(res.rawPeak)).toFixed(1)} dBFS -> -1 dBFS, RMS ${res.rmsDb.toFixed(1)} dBFS, non-finite ${res.bad}, dropped voices ${res.dropped}`,
);
