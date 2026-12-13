/**
 * @buildparty/worker — versioned, tightly scoped tool runner (procgen, scatter, compose, optimise,
 * validate, preview, simulate, inspect) executed in a sandbox from a job directory, plus the
 * `WorkerClient` the server uses to run it.
 */
export * from "./contracts.js";
export { WORKER_VERSION } from "./version.js";
export { EXIT, WORKER_ERROR_CODES, WorkerError, type WorkerErrorCode, type ExitCode } from "./runtime/errors.js";
export {
  JOB_INPUT_NAME,
  JOB_OUTPUT_NAME,
  STATE_NAME,
  CANCEL_NAME,
  JobInput,
  WorkerLimits,
  WorldRef,
  WorkerJobOutput,
  JobErrorReport,
  toImportManifest,
  type JobInputInit,
  type ImportManifest,
  type ProgressLine,
  type WorkerLimitsInput,
} from "./runtime/job.js";
export { runJob, type RunOptions, type RunOutcome } from "./runtime/runner.js";
export { WorkerClient, runTool, DEFAULT_GUEST_ENTRY, DEFAULT_RUNNER_NAME, JOBS_ROOT_GUEST, type RunToolOptions, type RunToolResult } from "./client/worker-client.js";
export { type InstanceBatchDoc } from "./tools/scatter-instances.js";
export { type EntitiesDoc } from "./tools/emit.js";
