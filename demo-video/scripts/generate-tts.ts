// npm run tts -- --confirm-spend [--only=vo-04a,vo-04b] [--force] [--dry-run]
//
// Generates the narration with ElevenLabs into public/voiceover/<id>.mp3.
// THIS COSTS MONEY (ElevenLabs bills per character). It refuses to run unless:
//   - you pass --confirm-spend, and
//   - ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID are set in the environment
//     (it never reads any .env file).
// Existing files are skipped unless --force. --dry-run prints what would be sent and the
// character count, without calling the API.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { NARRATION } from "../src/config/narration";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "public", "voiceover");
const args = process.argv.slice(2);
const only = args
  .find((a) => a.startsWith("--only="))
  ?.slice(7)
  .split(",");
const force = args.includes("--force");
const dry = args.includes("--dry-run");

const lines = NARRATION.filter(
  (l) =>
    (!only || only.includes(l.id)) &&
    (force || !existsSync(join(outDir, `${l.id}.mp3`))),
);
const chars = lines.reduce((a, l) => a + l.text.length, 0);
console.log(`${lines.length} line(s), ${chars} characters to synthesise.`);
for (const l of lines) console.log(`  ${l.id}: ${l.text}`);
if (dry || lines.length === 0) process.exit(0);

if (!args.includes("--confirm-spend")) {
  console.error(
    "\nRefusing: this calls a paid API. Re-run with --confirm-spend once you have approved the cost.",
  );
  process.exit(1);
}
const key = process.env.ELEVENLABS_API_KEY;
const voice = process.env.ELEVENLABS_VOICE_ID;
if (!key || !voice) {
  console.error(
    "\nRefusing: set ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID in the environment (not read from .env).",
  );
  process.exit(1);
}
const model = process.env.ELEVENLABS_MODEL ?? "eleven_multilingual_v2";

const run = async () => {
  mkdirSync(outDir, { recursive: true });
  for (const l of lines) {
    const res = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`,
      {
        method: "POST",
        headers: {
          "xi-api-key": key,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
        },
        body: JSON.stringify({
          text: l.text,
          model_id: model,
          // Conversational, a little excited, dry: lower stability gives more natural variation.
          voice_settings: {
            stability: 0.4,
            similarity_boost: 0.8,
            style: 0.35,
            use_speaker_boost: true,
          },
        }),
      },
    );
    if (!res.ok) {
      console.error(`  ${l.id}: HTTP ${res.status} ${await res.text()}`);
      process.exit(1);
    }
    writeFileSync(
      join(outDir, `${l.id}.mp3`),
      Buffer.from(await res.arrayBuffer()),
    );
    console.log(`  wrote voiceover/${l.id}.mp3`);
  }
  console.log("Done. Run `npm run check-assets` to see the new timings.");
};
run().catch((e) => {
  console.error(e);
  process.exit(1);
});
