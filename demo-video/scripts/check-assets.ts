// npm run check-assets
// Lists missing recordings / voiceover / music / SFX and footage that is too short for the
// current config. Run after `scripts/build-manifest.mjs` (the npm script does both).
// Exit code 0; pass --strict to exit 1 when anything required is missing or short.

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { CLIPS, type ClipId } from "../src/config/media";
import { NARRATION } from "../src/config/narration";
import { SCENE_ORDER, SCENES } from "../src/config/timeline";
import { requiredClipSeconds, resolveTimeline, type Manifest } from "../src/timeline/resolve";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "src", "generated", "manifest.json"), "utf8")) as Manifest;
const t = resolveTimeline(manifest);
const req = requiredClipSeconds(t);

const pad = (s: string, n: number) => (s.length >= n ? s : s + " ".repeat(n - s.length));
let problems = 0;

console.log("\nRECORDINGS  (public/recordings/)");
console.log(pad("  file", 32) + pad("status", 12) + pad("length", 10) + pad("needs", 10) + "used by");
for (const id of Object.keys(CLIPS) as ClipId[]) {
  const c = CLIPS[id];
  const rec = manifest.recordings[c.file];
  const need = req[id]?.requiredSec ?? 0;
  let status = "OK";
  if (!rec) status = "MISSING";
  else if (rec.error || !rec.durationSec) status = "UNREADABLE";
  else if (rec.durationSec + 0.05 < need) status = "TOO SHORT";
  if (status !== "OK") problems++;
  const len = rec?.durationSec ? `${rec.durationSec.toFixed(1)}s` : "-";
  console.log(pad(`  ${c.file}`, 32) + pad(status, 12) + pad(len, 10) + pad(`${need.toFixed(1)}s`, 10) + (req[id]?.shots.join(", ") ?? "(unused)"));
  if (rec && rec.width && rec.height && (rec.width !== 1920 || rec.height !== 1080)) {
    console.log(`      note: ${rec.width}x${rec.height}, expected 1920x1080 (it will be scaled to cover)`);
  }
  if (status === "TOO SHORT") console.log(`      fix: record more, or lower inSec / rate for ${req[id].shots.join(", ")} in src/config/media.ts`);
}
const extra = Object.keys(manifest.recordings).filter((f) => !Object.values(CLIPS).some((c) => c.file === f));
if (extra.length) console.log(`  unrecognised files (ignored): ${extra.join(", ")}`);

console.log("\nVOICEOVER  (public/voiceover/<id>.mp3 or .wav)");
let voMissing = 0;
for (const line of NARRATION) {
  const v = manifest.voiceover[line.id];
  if (!v) voMissing++;
  const status = v ? (v.durationSec ? `OK ${v.durationSec.toFixed(1)}s (planned ${line.estSec}s)` : "UNREADABLE") : `MISSING (subtitle only, planned ${line.estSec}s)`;
  console.log(`  ${pad(line.id, 8)} ${pad(status, 34)} "${line.text.length > 60 ? line.text.slice(0, 57) + "..." : line.text}"`);
}
const unusedVo = Object.keys(manifest.voiceover).filter((id) => !NARRATION.some((l) => l.id === id));
if (unusedVo.length) console.log(`  not in the script (ignored): ${unusedVo.join(", ")}`);

console.log("\nMUSIC  (public/music/track.mp3 or track.wav)");
console.log(manifest.music ? `  OK ${manifest.music.file} ${manifest.music.durationSec?.toFixed(1)}s${manifest.music.bpm ? `, ${manifest.music.bpm} bpm` : ""}` : "  MISSING (run `npm run music` to render the game's own track, or drop in track.mp3)");

console.log("\nSFX  (public/sfx/)");
const wanted = ["tick", "pop", "snap", "whoosh", "thud", "draw", "tape-stop"];
const missingSfx = wanted.filter((n) => !manifest.sfx[n]);
console.log(missingSfx.length ? `  MISSING: ${missingSfx.join(", ")} (run \`npm run sfx\`)` : `  OK: ${wanted.join(", ")}`);

console.log("\nTIMELINE");
for (const id of SCENE_ORDER) {
  const s = t.scenes[id];
  const base = SCENES[id].segments.reduce((a, b) => a + b.sec, 0);
  const sec = s.durationInFrames / t.fps;
  console.log(`  ${id}  ${pad(SCENES[id].title, 36)} ${sec.toFixed(1)}s${Math.abs(sec - base) > 0.05 ? `  (planned ${base.toFixed(1)}s, stretched for voiceover)` : ""}`);
}
console.log(`  total ${(t.totalFrames / t.fps).toFixed(1)}s (${t.totalFrames} frames)`);

const missingRec = t.missingClips.length;
console.log(
  `\nSUMMARY: ${missingRec}/${Object.keys(CLIPS).length} recordings missing, ${problems - missingRec} short/unreadable, ${voMissing}/${NARRATION.length} voiceover files missing, music ${manifest.music ? "ok" : "missing"}, sfx ${missingSfx.length ? "incomplete" : "ok"}.`,
);
if (missingRec) console.log("Production render is blocked until all recordings exist (or pass --allow-placeholders to `npm run render`).");
if (process.argv.includes("--strict") && (problems > 0 || voMissing > 0 || !manifest.music)) process.exit(1);
