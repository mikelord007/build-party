# Sandbox boundary: where generated and untrusted content runs

Scope: security acceptance items 7 (secrets) and 8 (sandbox boundary). The lead merges this into
`docs/security/REPORT.md`.

## What is untrusted

- Player prompts and selections (any member with the `prompt` role).
- Model output: plans, step arguments (`argsJson`), read-tool calls, behaviour documents, repair turns.
- Asset-provider output (Meshy GLB downloads) and uploaded images.

None of it is ever executed as code. It is data that is schema-validated and then interpreted by fixed
code that ships with the server/worker.

## The rule, and where it is enforced

| Layer | Enforcement | Evidence |
|---|---|---|
| Model picks a tool | Plan step `tool` is `z.enum(ACT_TOOLS)`; read-tool calls are looked up in a `Map` of the fixed read tools, unknown names get `unknownTool` and nothing runs | `apps/server/test/security-sandbox.test.ts` "model-chosen tools are an allow-list" |
| Worker picks a tool | `TOOL_REGISTRY` own-property lookup (`Object.hasOwn`), version and Zod args check; client refuses unknown tools before writing a job or spawning | `apps/worker/test/sandbox-boundary.test.ts`; `apps/worker/test/runtime.test.ts` "rejects invalid input with exit 2" |
| Behaviours | Data-only `BehaviourDoc` compiled by `@buildparty/game-sdk` (strict schema, unknown actions/fields rejected, budgets on repeat/nodes/spawns/depth) and run by a budgeted interpreter that suspends over-budget instances | `packages/game-sdk/test/compiler.test.ts` "enforces budgets...", `packages/game-sdk/test/runtime.test.ts` "suspends an over-budget behaviour...", `apps/server/test/security-sandbox.test.ts` "behaviours are data, not code" |
| Commands | No shell strings from user/model text. Archil: argv -> `quoteArgv` (one single-quoted word per item, `eval`/`source`/`exec`... refused as argv[0]). Local: only the registered runner may run, `shell: false` | `packages/archil/test/shell.test.ts`, `packages/archil/test/sandbox-boundary.test.ts`, `packages/archil/test/local-sandbox.test.ts` |
| Secrets into sandboxes | `assertNoSecrets` by env NAME (`SECRET_ENV_RE`) and, since this change, by VALUE for both providers in the agent workspace and alternatives (`config.secretValues` passed through) | `apps/server/test/security-sandbox.test.ts` "agent workspace (Archil mode, fake client)"; `apps/server/test/security-secrets.test.ts` (every spawn's env/argv recorded) |
| World access from a sandbox | Archil: world disk mounted `readOnly: true` at `/world` (branch locators are never mounted; their files are handed over as job inputs). Worker reads are confined (realpath + prefix checks) | `apps/server/test/security-sandbox.test.ts` (create request recorded); `apps/worker/test/runtime.test.ts` "refuses symlinks / junctions..." |

Grep (`apps/server/src`, `apps/worker/src`, `packages/*/src`, `scripts`) for `eval(`, `new Function`,
`Function(`, `node:vm`, `child_process`, `worker_threads`, dynamic `import(<variable>)`:

- `eval` / `new Function` / `vm`: none. (`Runtime.eval` in `packages/game-sdk/src/runtime.ts` is the
  interpreter's expression evaluator over the typed AST, not JS eval.)
- `child_process`:
  - `packages/archil/src/local/local-sandbox.ts`: spawns ONLY the registered runner entry with `process.execPath`, `shell: false`, env allow-list.
  - `apps/worker/src/client/worker-client.ts`: local job-root mode spawns the worker bundle with `PATH`/`SYSTEMROOT` only.
  - `apps/worker/src/tools/blender.ts`: optional Blender from PATH, `execFile`, fixed embedded script, argv list, minimal env.
  - `apps/server/src/db/embedded.ts`: embedded PostgreSQL binaries (dev only), fixed args.
  - `scripts/dev.ts`, `scripts/scan-secrets.ts`: developer tooling, fixed command lines.
- `node -e` with a constant script (sha256 of the uploaded bundle) runs INSIDE the Archil guest
  (`orchestrator/workspace.ts`, `alternatives/service.ts`); no user/model text is interpolated.
- Dynamic `import()` of a computed path: only `db/embedded.ts` (the platform package of embedded-postgres).

## Local mode: what runs in-process / on the host, and why it is acceptable

`STORAGE_PROVIDER=local` has NO isolation boundary. It is labelled `local` everywhere and is meant for
development and single-trusted-host use, not for hostile multi-tenant hosting.

In the server process:

1. The game-sdk behaviour compiler and interpreter (rooms and headless simulation). Input is a
   strict, data-only document; the interpreter has per-tick instruction budgets, spawn caps and
   suspension, so a hostile behaviour can at most waste its own budget.
2. Rapier physics (WASM) over validated entity data, and procgen prefab builds (`world/prefabs.ts`)
   from catalogue recipes with validated parameters: deterministic geometry from numbers.
3. Validation/parsing of untrusted binaries: GLB structural validation (`assets-provider/glb.ts`),
   PNG checks for uploads, import of worker outputs (hash-verified against the manifest).
4. AI provider HTTP calls and tool execution of the fixed read tools (pure queries over world state).

On the host as a child process (`LocalSandboxProvider`, provider label `local`):

5. The worker bundle (`apps/worker/dist/worker.bundle.mjs`), the only allow-listed runner. It runs the
   fixed tool set on a JSON job input validated by Zod; it never evaluates job content, never spawns a
   shell, reads/writes only its job directory and reads the pinned world revision directory. Env is an
   allow-list (`PATH`, `SYSTEMROOT`, `TEMP`...); no server credential is passed (tested by recording
   every spawn). It still runs with the server user's OS privileges: the confinement is in-code, not
   OS-enforced.

Why acceptable: no generated code is executed in either mode; the only code that runs is the code we
ship. Archil mode adds the OS/VM boundary (separate sandbox, read-only world mount, no control-plane
key) for hosting.

## Residual risks

- Local mode is not an isolation boundary: a bug in the worker's own parsers (GLB/PNG/procgen) runs
  with the server user's privileges. Use Archil mode for hosting untrusted users.
- In-process CPU/memory: GLB validation and prefab builds run in the server process (bounded by size
  and triangle budgets, but a slow path is a denial-of-service vector shared by all rooms).
- The checkpointer sandbox receives a short-lived, disk-scoped `ARCHIL_MOUNT_TOKEN` (not the account
  API key) and runs only a fixed script; it is unset after mount.
- Name-based env refusal (`SECRET_ENV_RE`) does not match `TOKEN`; value checks cover the server's
  own secrets, but a third-party token added later must be registered in `SECRET_ENV_VARS`.
- `scan:secrets` only knows the values in `.env` and the listed shapes; a key provided only via the
  deployment environment (not `.env`) is covered by name/shape checks only.
