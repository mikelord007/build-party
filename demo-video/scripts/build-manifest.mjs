// Scans public/ for recordings, voiceover, music and SFX, measures their durations with
// Mediabunny, and writes src/generated/manifest.json. The browser side (Studio / render)
// cannot stat files, so this manifest is how the video knows what exists.
// Runs automatically before `dev`, `render`, `preview` and `check-assets`.
// Re-run (`npm run manifest`) after dropping new files in while Studio is open.

import { readdirSync, existsSync, writeFileSync, readFileSync, mkdirSync, statSync } from "node:fs";
import { join, dirname, extname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { Input, ALL_FORMATS, FilePathSource } from "mediabunny";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pub = join(root, "public");
const outFile = join(root, "src", "generated", "manifest.json");

const list = (dir, exts) =>
  existsSync(join(pub, dir))
    ? readdirSync(join(pub, dir)).filter((f) => exts.includes(extname(f).toLowerCase()) && statSync(join(pub, dir, f)).size > 0)
    : [];

const measure = async (path) => {
  const input = new Input({ formats: ALL_FORMATS, source: new FilePathSource(path) });
  try {
    const durationSec = await input.computeDuration();
    let width = null;
    let height = null;
    try {
      const v = await input.getPrimaryVideoTrack();
      if (v) {
        width = v.displayWidth;
        height = v.displayHeight;
      }
    } catch {
      /* audio-only */
    }
    return { durationSec: Math.round(durationSec * 1000) / 1000, width, height, error: null };
  } catch (err) {
    return { durationSec: null, width: null, height: null, error: String(err?.message ?? err) };
  } finally {
    input.dispose?.();
  }
};

const manifest = { recordings: {}, voiceover: {}, music: null, sfx: {} };

for (const f of list("recordings", [".mp4", ".mov", ".webm", ".mkv"])) {
  manifest.recordings[f] = await measure(join(pub, "recordings", f));
}
for (const f of list("voiceover", [".mp3", ".wav", ".m4a", ".aac", ".ogg"])) {
  const id = basename(f, extname(f));
  // Prefer mp3 over wav if both exist.
  if (manifest.voiceover[id] && extname(f).toLowerCase() !== ".mp3") continue;
  const m = await measure(join(pub, "voiceover", f));
  manifest.voiceover[id] = { file: f, durationSec: m.durationSec, error: m.error };
}
for (const candidate of ["track.mp3", "track.wav"]) {
  if (existsSync(join(pub, "music", candidate)) && statSync(join(pub, "music", candidate)).size > 0) {
    const m = await measure(join(pub, "music", candidate));
    let meta = {};
    try {
      meta = JSON.parse(readFileSync(join(pub, "music", "track.json"), "utf8"));
    } catch {
      /* optional */
    }
    manifest.music = { file: candidate, durationSec: m.durationSec, bpm: meta.bpm ?? null, error: m.error };
    break;
  }
}
for (const f of list("sfx", [".wav", ".mp3"])) {
  manifest.sfx[basename(f, extname(f))] = f;
}

mkdirSync(dirname(outFile), { recursive: true });
const json = JSON.stringify(manifest, null, 2) + "\n";
const prev = existsSync(outFile) ? readFileSync(outFile, "utf8") : "";
if (prev !== json) writeFileSync(outFile, json);
console.log(
  `manifest: ${Object.keys(manifest.recordings).length} recordings, ${Object.keys(manifest.voiceover).length} voiceover files, music ${manifest.music ? manifest.music.file : "none"}, ${Object.keys(manifest.sfx).length} sfx`,
);
