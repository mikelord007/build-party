# Probe: AI planning providers + Meshy assets

Probe code: `probes/ai/` (standalone npm project, not in the pnpm workspace). Run date: 2026-12-13.
Docs read on that date; Claude reference material from the bundled `claude-api` skill (cached 2026-11-03), cross-checked against platform.claude.com.

**Legend:** ✅ **LIVE** = observed against the real API on 2026-12-13 · 📄 **DOC** = taken from official docs / installed `.d.ts` and exercised only through mocked transports that replay doc-derived shapes · ⛔ **BLOCKED** = needs a key we don't have.

## 1. Status at a glance

| Item | Status | Evidence |
|---|---|---|
| Anthropic: structured plan (`output_config.format`) validated by Zod | ✅ LIVE | `out/anthropic-2026-12-13T11-51-23-117Z.json` |
| Anthropic: agentic tool loop, 5 iterations, 5 tool calls | ✅ LIVE | same run |
| Anthropic: **parallel** tool calls (`inspectWorld` + `getTerrainHeight` in one turn, results returned in one user message) | ✅ LIVE | iteration 0 of the same run |
| Anthropic: strict tools (`strict: true`) accepted | ✅ LIVE | same run |
| Anthropic: prompt caching, within a loop and across calls | ✅ LIVE | cache read tokens grew each iteration; 2nd identical call: `cacheRead=2687`, `cacheWrite=0` |
| Anthropic: streaming (`messages.stream`, text deltas) | ✅ LIVE | 3,543 streamed chars |
| Anthropic: `count_tokens` with tools + output schema | ✅ LIVE | 3,876 input tokens, equal to the live run's first request (4 uncached + 3,872 cache write) |
| Anthropic: refusal fallback beta (`server-side-fallback-2026-07-01`, `fallbacks:"default"`) accepted | ✅ LIVE (accepted; no refusal was triggered) | every live request sent it |
| Anthropic: turn deadline → `timeout`, caller abort → `aborted` | ✅ LIVE | 1,514 ms deadline; abort on first event at 2,470 ms |
| Anthropic: 404 bad model → `invalid_request`, 401 bad key → `auth` | ✅ LIVE | `req_011Chyg8MhTKgLkYAtwbTSSP`, `req_011Chyg8PhFwYVBTAeS5D4bL` |
| Anthropic: `refusal`, `max_tokens`, `pause_turn`, 429, 529, 5xx, mid-stream `error` event | 📄 DOC (mocked) | `test/anthropic.test.ts` |
| OpenAI: Responses API loop, strict function tools, `text.format` json_schema, reasoning-item echo, errors | 📄 DOC (mocked) · ⛔ live | `test/openai.test.ts`; needs `OPENAI_API_KEY` |
| Meshy: create / poll / reconcile / delete / webhooks / download guards | 📄 DOC (fake HTTP server) · ⛔ live | `test/meshy.test.ts`; needs `MESHY_API_KEY` |
| `validateGlb` | ✅ unit-tested with hand-built GLBs | `test/glb.test.ts` |
| Fixture provider (offline, deterministic, `provider:"fixture"`, `model:null`) | ✅ | `npm run probe:fixture`, `test/fixture.test.ts` |
| Type-check against installed SDK types (`skipLibCheck: false`) | ✅ `tsc --noEmit` exit 0 | |
| Tests | ✅ 70/70 pass (6 files) | `npm test` |

## 2. Package versions (from `probes/ai/package-lock.json`)

| Package | Version |
|---|---|
| `@anthropic-ai/sdk` | 1.20.0 (sends `anthropic-version: 2026-10-21`; verified in a test) |
| `openai` | 7.74.0 |
| `zod` | 4.6.7 (both SDK helpers import `zod/v4`) |
| `typescript` | 7.0.2 |
| `vitest` | 5.1.2 |
| `tsx` | 4.23.16 |
| `@types/node` | 26.6.12 |
| Node | 22.14.0 (uses `AbortSignal.any`, `util.parseEnv`) |

## 3. Model IDs

| Provider | Default | Override | Why | Status |
|---|---|---|---|---|
| Anthropic | `claude-opus-5-5` | `ANTHROPIC_MODEL` | Current Opus and the recommended default in the models reference. 1M context, 128K output, $4/$20 per MTok, cache reads $0.20. Use the alias exactly; never add a date suffix. | ✅ LIVE: every response reported `model: "claude-opus-5-5"` |
| Anthropic (cheaper) | `claude-sonnet-5-5` / `claude-haiku-5-5` | `ANTHROPIC_MODEL` | For high-volume or low-stakes turns. Not exercised. | 📄 DOC |
| OpenAI | `gpt-6.3-astra` | `OPENAI_MODEL` | The structured-outputs guide says to start new projects on it, and it is in the installed SDK's `ResponsesModel` union. GPT-6-family tool calling requires the Responses API. | 📄 DOC |

Opus 5.5 behaviour that our adapter depends on:
- **Thinking is always on (adaptive).** Sending `thinking:{type:"disabled"}` or `budget_tokens` returns a 400. Depth is set with `output_config.effort`, whose default is `medium`, so we always send it. The probe uses `medium` and the adapter defaults to `high`.
- **Forced `tool_choice` (`any` or `tool`) returns a 400.** We only use `auto` and `none`.
- `temperature`, `top_p` and `top_k` are rejected; the SDK's create params no longer include them.
- No assistant prefill. Thinking blocks must be passed back unchanged, so we append the full `content`.

## 4. Verified request shapes

### 4.1 Anthropic: structured output + strict tools + caching + streaming (✅ LIVE)

```ts
// src/anthropic.ts (abridged). client.beta.* only because `fallbacks` is a beta param.
const stream = client.beta.messages.stream({
  model: "claude-opus-5-5",
  max_tokens: 8000,
  system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral", ttl: "5m" } }], // caches tools+system
  tools: tools.map(t => ({ name, description, input_schema: zodOutputFormat(t.input).schema, strict: true })),
  messages,                                   // volatile world context goes in the user turn
  output_config: { effort: "high", format: { type: "json_schema", schema: zodOutputFormat(BuildPlan).schema } },
  cache_control: { type: "ephemeral" },       // automatic breakpoint on the growing conversation
  tool_choice: { type: "auto" },              // "none" once the tool budget is spent
  betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
}, { signal, timeout });
stream.on("text", d => onEvent({ type: "text_delta", text: d }));
const msg = await stream.finalMessage();      // stream.request_id -> "req_011…"
```

- No beta header is needed for structured outputs. `output_format` is deprecated and only works with the `structured-outputs-2025-11-13` beta.
- `messages.parse()` + `zodOutputFormat()` (from `@anthropic-ai/sdk/helpers/zod`) is the SDK's one-shot helper. We use `zodOutputFormat(...).schema` for the conversion and validate ourselves, so the tool loop and the parse use the same path.
- Loop rules, all implemented:
  - Append the full assistant `content` unchanged (thinking and `fallback` blocks included).
  - Execute parallel `tool_use` blocks concurrently and return every `tool_result` in one user message, with `is_error:true` on failures.
  - `pause_turn`: echo the turn back with no extra user text, capped at 5.
  - `max_tokens`: throw and never run tools from that turn.
  - `refusal`: read `stop_details.category`.
  - `model_context_window_exceeded`: this is in the installed `StopReason` union.

Live run, "Build a castle on the selected hill" (effort `medium`, `max_tokens` 8000):

| iter | stop | blocks | in | out | cache write | cache read | request id |
|---|---|---|---|---|---|---|---|
| 0 | tool_use | thinking, **inspectWorld + getTerrainHeight (parallel)** | 4 | 306 | 3,872 | 0 | req_011Chyg8nwkK37Qhkw8wXdbP |
| 1 | tool_use | thinking, getTerrainHeight | 2 | 192 | 774 | 3,872 | req_011Chyg9LbFnynP3Gb3wroK6 |
| 2 | tool_use | thinking, generateStructure | 2 | 720 | 351 | 4,646 | req_011Chyg9VjBTyVhFePpNBq8d |
| 3 | tool_use | proposeChanges | 2 | 150 | 774 | 4,997 | req_011ChygA8W1jqQ6EhRmVm8zT |
| 4 | end_turn | text (BuildPlan JSON) | 2 | 1,702 | 191 | 5,771 | req_011ChygALGSXBZDFR9avGugh |

- Total: 12 uncached in, 3,070 out (432 of them thinking, from `usage.output_tokens_details.thinking_tokens`), 5,962 cache write, 19,286 cache read.
- Wall-clock: 34.6 s.
- The plan passed Zod validation and was grounded in the tools: anchor heights came from `getTerrainHeight`, the oak tree was kept in the courtyard, and a river-avoid constraint was added.

Cache across calls, from `npm run probe:anthropic:extras -- cache` (effort `low`): run 1 had `cacheWrite=2687 cacheRead=0` and took 5,239 ms. Run 2 had `cacheWrite=0 cacheRead=2687` and took 1,511 ms.

### 4.2 OpenAI Responses API (📄 DOC; blocked live)

```ts
const { data: stream, request_id } = await client.responses.create({
  model: "gpt-6.3-astra",
  instructions: SYSTEM_PROMPT,
  input,                                              // user msg, then echoed output items + function_call_output
  tools: [{ type: "function", name, description, strict: true,
            parameters: zodResponsesFunction({ name, parameters: zod }).parameters }],
  tool_choice: "auto", parallel_tool_calls: true,
  text: { format: { type: "json_schema", name: "build_plan", strict: true, schema: zodTextFormat(BuildPlan, "build_plan").schema } },
  reasoning: { effort: "medium" }, max_output_tokens: 8000,
  store: false, include: ["reasoning.encrypted_content"],   // stateless; reasoning items must be passed back
  prompt_cache_key: "bp-<sha256(system+tools)>", stream: true,
}, { signal, timeout }).withResponse();
// events: response.output_text.delta -> text; response.completed|incomplete|failed -> final Response; "error"
// function_call item: { type:"function_call", call_id, name, arguments: "<json string>" }
// reply item:         { type:"function_call_output", call_id, output: "<string>" }
```

- Refusal is a `{type:"refusal", refusal}` content part.
- Truncation is `status:"incomplete"` with `incomplete_details.reason` set to `max_output_tokens` or `content_filter`.
- `max_tool_calls` limits only built-in tools, so our client enforces the custom-function budget.

## 5. JSON Schema rules the app's schemas must follow

The rules are enforced by `lintPortableSchema()` and `checkAnthropicRequestBudget()` in `src/schema.ts`.

| Rule | Why |
|---|---|
| Root is `type:"object"`, not `anyOf` | OpenAI |
| `additionalProperties:false` on every object | Both (the Anthropic SDK adds it automatically; OpenAI's converter does too) |
| **Every property is required; model "optional" as `.nullable()`** | OpenAI's `zodTextFormat` / `zodResponsesFunction` throw on `.optional()` (verified). On Anthropic, optional fields count toward a 24-per-request budget. |
| No maps or records. Use an array of `{name, valueJson}` (as our plan `args` does) | With `additionalProperties:false`, a record can only ever be `{}` |
| No recursion (`$ref: "#"` or self-referencing `$defs`) | Anthropic does not support it (OpenAI does) |
| No `oneOf`, `allOf`, `not`, `if/then/else`, `patternProperties`, `dependent*`, `prefixItems` | Anthropic: no `oneOf`/`not`; OpenAI: no `allOf`/`not`/`if`/`dependent*` |
| `minItems` only 0 or 1; no `maxItems` | Anthropic |
| `min/max`, `minLength/maxLength`, `multipleOf` are **not enforced** by Anthropic's grammar (the SDK moves them into `description`); OpenAI enforces them | Always re-validate with Zod client-side. Every adapter does this for tool inputs and the final output. Verified: `limit: 500` vs `.max(50)` → is_error tool_result |
| String `format` only from `date-time, time, date, duration, email, hostname, ipv4, ipv6, uuid` (Anthropic also allows `uri`) | Intersection |
| `pattern`: simple regexes only (no lookaround, backrefs or `\b`) | Anthropic |
| Enum casing is not guaranteed by Anthropic, so compare case-insensitively and avoid values that differ only by case | Anthropic structured-outputs docs |
| **Per Anthropic request:** ≤ 20 strict tools, ≤ 24 optional params, ≤ 16 union-typed params (each nullable field counts), summed over all tools + output schema; 180 s compile timeout; "Schema is too complex for compilation" 400 | Anthropic. Our request uses 5 strict tools, 0 optional and 3 unions |
| OpenAI: ≤ 5000 properties, ≤ 10 nesting levels, ≤ 1000 enum values, ≤ 120,000 chars of names+enums+consts | OpenAI |
| First use of a new schema pays grammar compilation; Anthropic caches it 24 h from last use. Changing the tool set or schema structure invalidates it | Anthropic |

## 6. Prompt caching placement

- **Anthropic** (✅ LIVE):
  - Render order is `tools → system → messages`.
  - One `cache_control` breakpoint on the last `system` block caches tools and system together.
  - A top-level `cache_control:{type:"ephemeral"}` auto-caches the growing conversation. That makes 2 of the 4 allowed breakpoints.
  - Keep tools, system and the output schema byte-identical across requests: the adapter builds them once per turn, and a test asserts equality. The output schema matters because structured outputs inject a system prompt, so changing `output_config.format` invalidates the cache.
  - Put the world snapshot in the user turn, never in `system`.
  - The minimum cacheable prefix on Opus 5.5 is 512 tokens; ours is about 3.9K.
  - Switching `tool_choice` to `none` at budget exhaustion may cost one cache miss.
- **OpenAI** (📄 DOC): caching is automatic for repeated prefixes. We send a stable `prompt_cache_key` derived from system+tools and read `usage.input_tokens_details.cached_tokens`.

## 7. Error taxonomy (`AgentError.kind`)

| kind | Anthropic source | OpenAI source | retryable | Status |
|---|---|---|---|---|
| `auth` | 401 `AuthenticationError`, 403 `PermissionDeniedError`, 402 `PaymentRequiredError` | 401, 403, 429 `insufficient_quota` | no | ✅ LIVE 401 (Anthropic) |
| `rate_limit` | 429 `RateLimitError` (after SDK retries) | 429 | yes | 📄 |
| `overloaded` | 529 `OverloadedError`, or mid-stream `error.type == "overloaded_error"` | 503 | yes | 📄 |
| `invalid_request` | 400, 404, 413, 422; `model_context_window_exceeded`; schema over complexity budget | 400, 404, 409, 422 | no | ✅ LIVE 404 (Anthropic) |
| `timeout` | turn deadline; `APIConnectionTimeoutError`; 408; 504 | same | yes | ✅ LIVE (deadline) |
| `aborted` | caller `AbortSignal` → `APIUserAbortError` | same | no | ✅ LIVE |
| `refusal` | `stop_reason:"refusal"` + `stop_details.category` (`cyber`, `bio`, `frontier_llm`, `reasoning_extraction`, `general_harms`, `cryptanalysis`, null) | refusal content part, or `incomplete_details.reason == "content_filter"` | no | 📄 |
| `output_truncated` | `stop_reason:"max_tokens"` | `status:"incomplete"` / `max_output_tokens` | no | 📄 |
| `output_invalid` | final JSON fails Zod | same | no | 📄 |
| `budget_exhausted` | iteration cap or too many `pause_turn` resumes | iteration cap | no | 📄 |
| `server` / `network` | other 5xx / `APIConnectionError` | same | yes | 📄 |

Notes:
- The SDKs already retry 408/409/429/5xx/connection errors (`maxRetries` defaults to 2, set per client), so don't add a retry loop around them.
- Errors raised mid-stream are not retried and arrive as a plain `APIError` with no HTTP status, so map them by `err.type`.
- Mapping order matters: `OverloadedError` and `GatewayTimeoutError` subclass `InternalServerError`, and `APIConnectionTimeoutError` subclasses `APIConnectionError`.
- Every error carries `requestId`: `err.requestID`, or `stream.request_id` for streams.

## 8. Meshy (📄 DOC; live run blocked on `MESHY_API_KEY`)

Base URL is `https://api.meshy.ai`. Auth is `Authorization: Bearer <key>`. Always call https directly: http→https redirects only work for GET.

| Method + path | Key fields | Response / statuses | Doc |
|---|---|---|---|
| `POST /openapi/v2/text-to-3d` | `prompt` (≤800 chars), `ai_model` (`latest`, `meshy-7.5`, `meshy-7.1`, …), `should_texture`, `texture_model` (`meshy-7`, `meshy-n1`, `meshy-6-lite`; required unless `should_texture:false`), `should_remesh`, `topology`, `target_polycount`, `target_formats` (default: all formats) | 202 + task object (legacy `result` = id) + `Retry-After` + `Location`. **`mode:"preview"/"refine"` + `preview_task_id` deprecated 2026-12-02, retire 2027-03-15**; use one call with `should_texture` | https://docs.meshy.ai/en/api/v2/text-to-3d |
| `POST /openapi/v2/image-to-3d` | `image_url` or `input_task_id`, plus mesh/texture fields; `target_formats` default `["glb"]` | 202 + task | https://docs.meshy.ai/en/api/v2/image-to-3d |
| `POST /openapi/v2/rigging` | `input_task_id` or `model_url`, `animation_type` (`biped`/`quadruped`), `height_meters` | 202; output `rigged_character_glb_url`/fbx, `basic_animations`; ≤380,000 triangles; list type `rig` | https://docs.meshy.ai/api/v2/rigging.md |
| `POST /openapi/v2/animations` | `rig_task_id` + one of `action_id`, `action_ids`, `motion_task_id` | 202; list type `animate`; library at `GET /openapi/v2/animations/library` | https://docs.meshy.ai/api/v2/animation.md |
| `GET /openapi/v2/tasks/{id}` | n/a | task: `id, type, status, progress, created_at/started_at/finished_at` (ms), `expires_at`, `preceding_tasks`, `consumed_credits`, `task_error{type,code,message,doc_url}`, `input` (echo), `output{model_urls{glb,…}, thumbnail_url, texture_urls[], face_count}`; `Retry-After` while PENDING or IN_PROGRESS (default 5 s if missing) | https://docs.meshy.ai/en/api/v2/tasks |
| `GET /openapi/v2/tasks?type=&page_num=&page_size=(≤100)&sort_by=` | n/a | `{data, has_more}` | same |
| `GET /openapi/v2/tasks/{id}/stream` | n/a | SSE `message` (task) / `error`; repeats every 10 s; closes on final status or after about 31 min | same |
| `DELETE /openapi/v2/tasks/{id}` | n/a | 200 with empty body. Refunds a PENDING task; **409 `task_in_progress`** for IN_PROGRESS. **No cancel route** (`CANCELED` is final but unused by v2) | same |

- **Statuses:** `PENDING`, `IN_PROGRESS`, then one of the final statuses `SUCCEEDED`, `FAILED` or `CANCELED`.
- **Expiry:**
  - Output URLs are signed and stop working at `expires_at`, which is 3 days after finish.
  - `expires_at` is always `null` for Text-to-3D, but those files are still deleted after 3 days (Enterprise keeps them).
  - **Download on SUCCEEDED and store our own copy.** Don't reuse expired URLs; send the `input_task_id` while the task still exists.
- **Asset host:** `assets.meshy.ai` is the only host the docs name and our allowlist default. Confirm it on the first live run.
- **Rate limits:** 20 req/s (Enterprise 100). Concurrent tasks: Pro 10, Premium 30, Ultra 100, Studio 60 (or 20), Enterprise 100. Headers are `X-RateLimit-Limit`, `-Remaining`, `-Reset` and `Retry-After`. 429 codes (type `rate_limited`):
  - `rate_limit_exceeded`: wait `Retry-After`, then retry.
  - `pending_task_limit_reached`: queue upstream.
  - `concurrent_task_limit_reached`: queue upstream.
- **Errors:** the body is `{type, code, message, doc_url}`; branch on `code`, never on `message`. Codes by status:
  - 400: `parameter_*`, `input_task_expired`, …
  - 401: `api_key_*`
  - 402: `insufficient_credits`, …
  - 403: `moderation_blocked_*`, `ip_not_authorized`
  - 404: `task_not_found`
  - 409: `task_in_progress`
  - 5xx: `internal_error`, `service_unavailable`
- **Webhooks:**
  - Configured in the dashboard; payload v2 is the task object.
  - Headers are `Meshy-Webhook-Version`, `X-MESHY-API-WEBHOOK-SECRET-KEY` and `X-MESHY-API-WEBHOOK-USER-ID`, plus `Meshy-Webhook-Test: true` on tests.
  - **There is no HMAC signature, only the shared secret echoed in a header.** We compare it in constant time over sha256 digests.
  - Respond with a status below 400 within about 25 s.
  - Deliveries are retried (IN_PROGRESS ×4, final ×9), can arrive out of order and can be duplicated. Dedupe on `(id, status)` and never let IN_PROGRESS overwrite a final status (`shouldApplyWebhook`).
  - HTTPS public endpoints only.
- **Idempotency:** Meshy documents no `Idempotency-Key`, so `MeshyClient` handles it:
  - It persists `{key, fingerprint, state:"sending", sentAt}` before POST.
  - On an uncertain outcome (network error, timeout, 5xx), or at restart with a `sending` record, it lists recent tasks of that type and adopts the one whose echoed `input` matches, created after `sentAt − 2 min` and not claimed by another key. Only then does it retry.
  - 4xx marks the key `rejected`.
  - Tests cover a server that creates the task and then drops the socket (exactly one task is created).
- **Polling:** full-jitter exponential backoff, floored by `Retry-After`, capped at 30 s. On the deadline it throws `timeout` with the `taskId` so the caller can resume; it never re-creates.
- **Downloads:**
  - Only `https` URLs on allowlisted hosts, with no userinfo and no non-443 port.
  - Redirects are followed manually and each hop is re-checked.
  - The Meshy API key is never sent to the asset host.
  - Content-Type must be one of `model/gltf-binary`, `application/octet-stream` or `binary/octet-stream`. That set is an assumption because the CDN's type is undocumented; confirm it live.
  - `Content-Length` is checked against the size cap and the streamed byte count is enforced. 403/404/410 → `expired`.
  - Then `validateGlb`.
- **Test mode:** the shared test-mode API key was **retired on 2026-09-16** (https://docs.meshy.ai/api/deprecations.md). There is no free live path, so the probe needs a real key and spends credits.

### `validateGlb(bytes, budgets)`

It checks:
- **Container:** magic, version 2, header length vs actual (truncated or trailing bytes), chunk bounds and 4-byte alignment, JSON chunk first, at most one BIN chunk.
- **References:** `buffers[].uri` and `images[].uri` must be embedded; external references are rejected.
- **Bounds:** `bufferView` ranges, and `accessor` byte ranges including `byteStride`.
- **Extensions:** `extensionsRequired` is checked against a supported set (Draco and meshopt are rejected).
- **Budgets:** bytes, triangles (mode 4/5/6), vertices, texture count and texture dimensions (PNG IHDR / JPEG SOF parsed from bufferViews).

It reports:
- a world-space bounding box from node TRS/matrix applied to POSITION min/max;
- a units heuristic (>1000 m extent → cm/mm; <1 cm → too small);
- skins, joints and animations.

It never throws.

## 9. What ran

```
cd probes/ai
npm install
npx tsc --noEmit                         # exit 0 against real SDK .d.ts (skipLibCheck false)
npm test                                 # 6 files, 70 tests, all pass
npm run probe:fixture                    # offline plan, labelled FIXTURE
npm run probe:anthropic                  # LIVE (key loaded from repo-root .env; only the provider vars are read)
npm run probe:anthropic:extras -- tokens errors cache timeout abort   # LIVE
npm run probe:openai                     # exit 2: "OPENAI_API_KEY is not set"
npm run probe:meshy                      # exit 2: "MESHY_API_KEY is not set"
```

Live spend was 9 billed generation requests (5 in the main run, 2 cache, 1 aborted, 1 deadline-cut), plus free `count_tokens` and two failed-auth/404 calls. Transcripts in `probes/ai/out/` redact thinking signatures and encrypted reasoning, and are scrubbed for key values; a check confirmed no key in any output or source file.

## 10. Blocked, and the command to run when unblocked

| Blocked item | Needs | Command |
|---|---|---|
| OpenAI live loop (structured output, parallel function calls, cached_tokens, request id) | `OPENAI_API_KEY` (optional `OPENAI_MODEL`) | `cd probes/ai && npm run probe:openai` |
| Meshy live text-to-3D → poll → download → `validateGlb`; confirm asset host and content-type | `MESHY_API_KEY` (spends credits; idempotent via `MESHY_PROBE_KEY`, default `probe-castle-v1`, state in `probes/ai/.state/`) | `cd probes/ai && npm run probe:meshy` |
| Anthropic refusal / `pause_turn` / 529 live paths | can't be triggered on demand | covered by doc-derived mocks only |

## 11. Pitfalls found

1. **Opus 5.5 rejects `thinking:{type:"disabled"}`, `budget_tokens`, forced `tool_choice` and sampling params.** Effort defaults to `medium` if you don't send it.
2. **Anthropic structured outputs silently drop numeric and length constraints** (they move into the description). Without client-side Zod validation a `.max(50)` is only a hint.
3. **`.optional()` breaks OpenAI strict mode**; `.nullable()` works on both but each nullable field uses one of Anthropic's 16 union slots per request.
4. **Free-form `args` objects are impossible in strict mode**; use `[{name, valueJson}]`.
5. **Mid-stream errors are not retried by the SDK and have no HTTP status**; map them by `type`.
6. Parallel tool results must go back in **one** user message. Splitting them degrades parallel calling.
7. Structured output plus tools: the grammar applies only to the final text, so tool calls and thinking stay free-form. Parse only on `end_turn`.
8. Changing `output_config.format` or the tool list invalidates both the prompt cache and the grammar cache. Keep them fixed per agent type.
9. Meshy webhooks have **no signature**; anyone who learns the secret can forge deliveries. Keep the endpoint path unguessable as well, and re-fetch the task by id before acting on a final status.
10. Meshy Text-to-3D `expires_at` is `null`, yet the files still disappear after 3 days.
11. Meshy has no cancel route. DELETE fails with 409 while IN_PROGRESS, so cancellation means "delete once final" (PENDING deletes refund credits).
12. Meshy preview/refine still works today but retires 2027-03-15. Legacy v1 routes that have v2 versions are deprecated.
13. OpenAI `max_tool_calls` does not cap custom function calls; enforce the budget client-side, as both adapters do.
