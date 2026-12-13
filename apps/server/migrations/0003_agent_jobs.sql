-- Personal agents (src/orchestrator): durable orchestration state next to the protocol job record.
-- Additive only: new tables plus new nullable/defaulted columns on `sandboxes`.

-- Orchestrator-private state of one job: frozen plan, step checkpoints (resume from the last
-- verified step after a crash or lease takeover), clarification, preview and result. Never sent
-- to other users; the protocol JobRecord in `jobs.record` stays the source of truth for status.
CREATE TABLE agent_job_state (
  job_id         text PRIMARY KEY REFERENCES jobs(job_id) ON DELETE CASCADE,
  kind           text NOT NULL DEFAULT 'prompt' CHECK (kind IN ('prompt', 'world_create', 'world_piece')),
  parent_job_id  text REFERENCES jobs(job_id) ON DELETE SET NULL,
  group_id       text NOT NULL,
  options        jsonb NOT NULL DEFAULT '{}'::jsonb,
  plan           jsonb,
  plan_meta      jsonb,
  checkpoint     jsonb NOT NULL DEFAULT '{}'::jsonb,
  clarification  jsonb,
  preview        jsonb,
  result         jsonb,
  -- Prompt-free one-line label shown to everyone (built from templates, never from prompt text).
  public_label   text NOT NULL DEFAULT 'Agent is working',
  -- What the job is waiting for ('clarification', 'decision', 'dependency:<tag>'), if anything.
  waiting_on     text,
  -- A planning/committing job that may be claimed again (answer received, preview accepted).
  resumable      boolean NOT NULL DEFAULT false,
  produces       text[] NOT NULL DEFAULT '{}',
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_job_state_parent_idx ON agent_job_state (parent_job_id) WHERE parent_job_id IS NOT NULL;
CREATE INDEX agent_job_state_resumable_idx ON agent_job_state (job_id) WHERE resumable;

-- Private progress stream per job (truthful labels from real events) for replay after refresh.
CREATE TABLE agent_job_progress (
  id       bigserial PRIMARY KEY,
  job_id   text NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  at       timestamptz NOT NULL DEFAULT now(),
  kind     text NOT NULL CHECK (char_length(kind) BETWEEN 1 AND 40),
  payload  jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX agent_job_progress_job_idx ON agent_job_progress (job_id, id);

-- Workspace sandboxes: bundle verification, session expiry and provider details.
ALTER TABLE sandboxes ADD COLUMN bundle_sha256 text;
ALTER TABLE sandboxes ADD COLUMN expires_at timestamptz;
ALTER TABLE sandboxes ADD COLUMN meta jsonb NOT NULL DEFAULT '{}'::jsonb;
