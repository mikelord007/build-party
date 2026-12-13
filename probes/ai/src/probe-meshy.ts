/**
 * npm run probe:meshy — LIVE Meshy run (spends credits): one-call Text-to-3D, untextured GLB,
 * poll with backoff, download immediately, validateGlb, print the report.
 *
 * Idempotent across re-runs: the task id is persisted in probes/ai/.state/meshy-tasks.json under
 * MESHY_PROBE_KEY (default "probe-castle-v1"); a re-run resumes/reconciles instead of creating
 * a second task. Use a new MESHY_PROBE_KEY to force a fresh task.
 *
 * Meshy's shared test-mode API key was retired on 2026-09-16 (docs "Deprecations"), so this
 * needs a real MESHY_API_KEY.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProbeEnv } from "./env.ts";
import { FileTaskStore, MeshyClient, MeshyError } from "./meshy.ts";

loadProbeEnv();
const key = process.env["MESHY_API_KEY"];
if (!key) {
  console.error("[probe:meshy] MESHY_API_KEY is not set. Nothing was sent.");
  console.error("[probe:meshy] Meshy's shared test-mode key was retired 2026-09-16; create a key at the Meshy API Keys page and set MESHY_API_KEY.");
  process.exit(2);
}

const here = dirname(fileURLToPath(import.meta.url));
const store = new FileTaskStore(join(here, "..", ".state", "meshy-tasks.json"));
const client = new MeshyClient({ apiKey: key, store });
const idem = process.env["MESHY_PROBE_KEY"] ?? "probe-castle-v1";

try {
  const t0 = Date.now();
  const created = await client.textTo3D(
    { prompt: "a small low-poly stone castle with four towers", should_texture: false, target_formats: ["glb"], target_polycount: 20000, should_remesh: true },
    idem,
  );
  console.log(`[probe:meshy] task ${created.id} status=${created.status} (key ${idem})`);
  const done = await client.waitForTask(created.id, {
    deadlineAt: Date.now() + 20 * 60_000,
    onProgress: (t) => console.log(`  ${t.status} ${t.progress ?? 0}%${t.preceding_tasks ? ` queue=${t.preceding_tasks}` : ""}`),
  });
  console.log(`[probe:meshy] SUCCEEDED in ${Date.now() - t0} ms; expires_at=${done.expires_at ?? "null (text-to-3d: still deleted 3 days after finish)"}`);
  const { bytes, report } = await client.fetchGlb(done, { maxBytes: 64 * 1024 * 1024 });
  const out = join(here, "..", "out");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `meshy-${done.id}.glb`), bytes);
  writeFileSync(join(out, `meshy-${done.id}.json`), JSON.stringify({ task: { ...done, output: { ...done.output, model_urls: "[signed URLs omitted]" } }, report }, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
} catch (err) {
  if (err instanceof MeshyError) {
    console.error(`[probe:meshy] MeshyError kind=${err.kind} status=${err.extra.status ?? "-"} code=${err.extra.code ?? "-"} task=${err.extra.taskId ?? "-"}: ${err.message}`);
    process.exit(1);
  }
  throw err;
}
