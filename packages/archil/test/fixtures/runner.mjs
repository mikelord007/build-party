// Trusted test runner for LocalSandboxProvider. Modes are chosen by argv[2].
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [mode, ...rest] = process.argv.slice(2);
switch (mode) {
  case "echo-args":
    process.stdout.write(JSON.stringify(rest));
    break;
  case "env":
    process.stdout.write(JSON.stringify(Object.keys(process.env).sort()));
    break;
  case "spam":
    for (let i = 0; i < 100000; i++) process.stdout.write("x".repeat(1024));
    break;
  case "sleep":
    setTimeout(() => process.stdout.write("woke"), Number(rest[0] ?? 60000));
    break;
  case "exit":
    process.exit(Number(rest[0] ?? 0));
    break;
  case "write-job": {
    // rest: jobId, then pairs name=content
    const [jobId, ...files] = rest;
    const dir = join(process.cwd(), "..", "work", "jobs", jobId);
    mkdirSync(dir, { recursive: true });
    for (const f of files) {
      const [name, content] = f.split("=");
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
    process.stdout.write(process.cwd());
    break;
  }
  default:
    process.stderr.write(`unknown mode ${mode}`);
    process.exit(2);
}
