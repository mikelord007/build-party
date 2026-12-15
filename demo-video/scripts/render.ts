// npm run render [-- --allow-placeholders] [-- --out=out/name.mp4] [extra remotion flags]
// Full-quality 1920x1080 H.264 render of BuildPartyDemo to out/. Refuses (exit 1) when any
// recording is missing unless --allow-placeholders is given.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { NARRATION } from "../src/config/narration";
import { resolveTimeline, requiredClipSeconds, type Manifest } from "../src/timeline/resolve";
import { CLIPS, type ClipId } from "../src/config/media";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "src", "generated", "manifest.json"), "utf8")) as Manifest;
const t = resolveTimeline(manifest);
const args = process.argv.slice(2);
const allow = args.includes("--allow-placeholders");
const outArg = args.find((a) => a.startsWith("--out="));
const passThrough = args.filter((a) => a !== "--allow-placeholders" && !a.startsWith("--out="));

const req = requiredClipSeconds(t);
const short = (Object.keys(CLIPS) as ClipId[]).filter((c) => {
  const r = manifest.recordings[CLIPS[c].file];
  return r?.durationSec && req[c] && r.durationSec + 0.05 < req[c].requiredSec;
});

const missing = t.missingClips;
if (missing.length) {
  const bar = "!".repeat(78);
  console.error(`\n${bar}\n!!  ${missing.length} RECORDING(S) MISSING. A render now would contain MISSING FOOTAGE placeholders.`);
  for (const c of missing) console.error(`!!    - public/recordings/${CLIPS[c].file}`);
  if (!allow) {
    console.error(`!!  Refusing to render. Add the recordings (see RECORDING_GUIDE.md), or re-run with\n!!    npm run render -- --allow-placeholders\n${bar}\n`);
    process.exit(1);
  }
  console.error(`!!  --allow-placeholders given: rendering anyway. The output name ends in -PLACEHOLDERS\n!!  and every frame carries a coral "PREVIEW RENDER" strip.\n${bar}\n`);
}
if (short.length) console.warn(`WARNING: footage shorter than the config needs: ${short.map((c) => CLIPS[c].file).join(", ")} (run npm run check-assets)`);
const voMissing = NARRATION.filter((l) => !manifest.voiceover[l.id]).length;
if (voMissing) console.warn(`WARNING: ${voMissing}/${NARRATION.length} voiceover files missing; those lines are subtitles only.`);
if (!manifest.music) console.warn("WARNING: no music in public/music/.");

const out = outArg ? outArg.slice(6) : missing.length ? "out/build-party-demo-PLACEHOLDERS.mp4" : "out/build-party-demo.mp4";
const cmd = ["remotion", "render", "src/index.ts", "BuildPartyDemo", out, "--codec=h264", "--crf=16", "--pixel-format=yuv420p", "--audio-bitrate=320k", ...passThrough];
console.log(`> npx ${cmd.join(" ")}`);
const res = spawnSync("npx", cmd, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
process.exit(res.status ?? 1);
