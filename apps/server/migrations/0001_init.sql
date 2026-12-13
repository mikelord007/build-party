-- Build Party core schema.
-- Conventions: ids are protocol ids (opaque slugs, text); timestamps are timestamptz; content hashes are
-- `sha256:<64 hex>`; secrets (session tokens, invite codes, recovery tokens) are stored ONLY as SHA-256
-- hashes (bytea, 32 bytes). Rate limiting is done with in-memory token buckets in the API process
-- (src/http/rate-limit.ts); a `rate_limits` table is intentionally not used (no write per request). When
-- the API scales out to several processes, move the buckets to Redis or a table keyed by (scope, key).

-- ---------------------------------------------------------------------------------------------
-- Identity
-- ---------------------------------------------------------------------------------------------

CREATE TABLE users (
  id             text PRIMARY KEY,
  kind           text NOT NULL DEFAULT 'guest' CHECK (kind IN ('guest', 'account')),
  display_name   text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 40),
  avatar_colour  text NOT NULL CHECK (avatar_colour ~ '^#[0-9A-F]{6}$'),
  avatar         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now()
);

-- Durable credentials for a user (e.g. a verified email for magic links once an email provider is
-- configured). Only a hash of the normalised identifier is stored for lookup.
CREATE TABLE user_credentials (
  id               text PRIMARY KEY,
  user_id          text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('email')),
  identifier_hash  bytea NOT NULL CHECK (octet_length(identifier_hash) = 32),
  verified_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, identifier_hash)
);
CREATE INDEX user_credentials_user_idx ON user_credentials (user_id);

CREATE TABLE sessions (
  id               text PRIMARY KEY,
  user_id          text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash       bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_used_at     timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  revoked_at       timestamptz,
  revoked_reason   text CHECK (revoked_reason IN ('logout', 'rotated', 'revoked', 'recovered')),
  rotated_to       text REFERENCES sessions(id) ON DELETE SET NULL,
  user_agent_hash  bytea CHECK (user_agent_hash IS NULL OR octet_length(user_agent_hash) = 32)
);
CREATE INDEX sessions_user_active_idx ON sessions (user_id) WHERE revoked_at IS NULL;

-- One-time, expiring links that restore the same user on another device (copied by the owner, or
-- emailed once an email provider is plugged in).
CREATE TABLE recovery_links (
  id                     text PRIMARY KEY,
  user_id                text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash             bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  created_by_session_id  text REFERENCES sessions(id) ON DELETE SET NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  expires_at             timestamptz NOT NULL,
  used_at                timestamptz,
  used_by_session_id     text REFERENCES sessions(id) ON DELETE SET NULL,
  revoked_at             timestamptz
);
CREATE INDEX recovery_links_user_idx ON recovery_links (user_id);

-- ---------------------------------------------------------------------------------------------
-- Worlds, branches, membership, invites
-- ---------------------------------------------------------------------------------------------

CREATE TABLE worlds (
  id                   text PRIMARY KEY,
  title                text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
  description          text NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  owner_id             text NOT NULL REFERENCES users(id),
  visibility           text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'link', 'public')),
  created_from_prompt  text CHECK (char_length(created_from_prompt) <= 2000),
  start_empty          boolean NOT NULL DEFAULT false,
  terrain              jsonb,
  default_branch_id    text NOT NULL DEFAULT 'main',
  storage_provider     text NOT NULL,
  storage_disk_id      text NOT NULL,
  storage_region       text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  deleted_at           timestamptz
);
CREATE INDEX worlds_owner_idx ON worlds (owner_id) WHERE deleted_at IS NULL;

CREATE TABLE world_branches (
  world_id              text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  id                    text NOT NULL,
  name                  text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  -- Lineage inside the world: where this branch was cut from.
  source_branch_id      text,
  source_revision       integer CHECK (source_revision IS NULL OR source_revision >= 0),
  source_checkpoint_id  text,
  -- Head pointer: advanced only by advanceHead (compare-and-swap).
  head_revision         integer NOT NULL DEFAULT 0 CHECK (head_revision >= 0),
  head_revision_id      text,
  head_manifest_hash    text CHECK (head_manifest_hash ~ '^sha256:[0-9a-f]{64}$'),
  -- Writer lease: the single room process allowed to advance the head. The fencing token only ever
  -- increases, so a stale holder's commits are rejected after failover.
  lease_holder          text,
  lease_fencing_token   bigint NOT NULL DEFAULT 0 CHECK (lease_fencing_token >= 0),
  lease_expires_at      timestamptz,
  created_by            text REFERENCES users(id) ON DELETE SET NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  archived_at           timestamptz,
  PRIMARY KEY (world_id, id),
  FOREIGN KEY (world_id, source_branch_id) REFERENCES world_branches (world_id, id)
);

CREATE TABLE memberships (
  world_id        text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  user_id         text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('owner', 'builder', 'player', 'spectator')),
  granted_by      text REFERENCES users(id) ON DELETE SET NULL,
  via_invite_id   text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  last_opened_at  timestamptz,
  PRIMARY KEY (world_id, user_id)
);
-- Exactly one owner per world (ownership transfer demotes first, then promotes, in one transaction).
CREATE UNIQUE INDEX memberships_one_owner_idx ON memberships (world_id) WHERE role = 'owner';
CREATE INDEX memberships_user_idx ON memberships (user_id, last_opened_at DESC);

CREATE TABLE invites (
  id          text PRIMARY KEY,
  world_id    text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('builder', 'player', 'spectator')),
  code_hash   bytea NOT NULL UNIQUE CHECK (octet_length(code_hash) = 32),
  created_by  text NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  max_uses    integer NOT NULL CHECK (max_uses >= 1),
  uses        integer NOT NULL DEFAULT 0 CHECK (uses >= 0 AND uses <= max_uses),
  revoked_at  timestamptz,
  revoked_by  text REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX invites_world_idx ON invites (world_id, created_at DESC);

-- ---------------------------------------------------------------------------------------------
-- Revisions, operations, outbox
-- ---------------------------------------------------------------------------------------------

CREATE TABLE revisions (
  world_id        text NOT NULL,
  branch_id       text NOT NULL,
  number          integer NOT NULL CHECK (number >= 1),
  id              text NOT NULL UNIQUE,
  manifest_hash   text NOT NULL CHECK (manifest_hash ~ '^sha256:[0-9a-f]{64}$'),
  parent_number   integer CHECK (parent_number IS NULL OR parent_number = number - 1),
  operation_ids   text[] NOT NULL DEFAULT '{}',
  author_id       text REFERENCES users(id) ON DELETE SET NULL,
  label           text NOT NULL DEFAULT '' CHECK (char_length(label) <= 140),
  thumbnail_hash  text CHECK (thumbnail_hash ~ '^sha256:[0-9a-f]{64}$'),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (world_id, branch_id, number),
  FOREIGN KEY (world_id, branch_id) REFERENCES world_branches (world_id, id) ON DELETE CASCADE
);

-- Idempotency: an operation id is applied at most once per world/branch; a retry gets the stored result.
CREATE TABLE operations (
  world_id         text NOT NULL,
  branch_id        text NOT NULL,
  operation_id     text NOT NULL,
  revision_number  integer NOT NULL,
  author_id        text REFERENCES users(id) ON DELETE SET NULL,
  result           jsonb NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (world_id, branch_id, operation_id),
  FOREIGN KEY (world_id, branch_id, revision_number) REFERENCES revisions (world_id, branch_id, number) ON DELETE CASCADE
);

-- Room notifications written in the SAME transaction as a head advance (transactional outbox).
CREATE TABLE outbox (
  id               bigserial PRIMARY KEY,
  world_id         text NOT NULL,
  branch_id        text NOT NULL,
  topic            text NOT NULL CHECK (char_length(topic) BETWEEN 1 AND 64),
  payload          jsonb NOT NULL,
  revision_number  integer,
  created_at       timestamptz NOT NULL DEFAULT now(),
  delivered_at     timestamptz,
  attempts         integer NOT NULL DEFAULT 0,
  last_error       text,
  FOREIGN KEY (world_id, branch_id) REFERENCES world_branches (world_id, id) ON DELETE CASCADE
);
CREATE INDEX outbox_pending_idx ON outbox (id) WHERE delivered_at IS NULL;

-- Named saves and checkpoints pointing at a revision.
CREATE TABLE checkpoints (
  id           text PRIMARY KEY,
  world_id     text NOT NULL,
  branch_id    text NOT NULL,
  revision     integer NOT NULL CHECK (revision >= 0),
  revision_id  text,
  kind         text NOT NULL DEFAULT 'named_save' CHECK (kind IN ('named_save', 'checkpoint')),
  name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  note         text CHECK (char_length(note) <= 500),
  created_by   text REFERENCES users(id) ON DELETE SET NULL,
  created_via  text NOT NULL DEFAULT 'manual' CHECK (created_via IN ('manual', 'agent')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (world_id, branch_id) REFERENCES world_branches (world_id, id) ON DELETE CASCADE
);
CREATE INDEX checkpoints_branch_idx ON checkpoints (world_id, branch_id, revision DESC);

-- ---------------------------------------------------------------------------------------------
-- Publishing and lineage
-- ---------------------------------------------------------------------------------------------

-- A release grants play access to a pinned, scrubbed revision. It never grants access to the
-- original world (see src/worlds/release-access.ts).
CREATE TABLE releases (
  id                      text PRIMARY KEY,
  world_id                text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  branch_id               text NOT NULL,
  revision                integer NOT NULL CHECK (revision >= 0),
  revision_id             text NOT NULL,
  visibility              text NOT NULL CHECK (visibility IN ('private', 'link', 'public')),
  remix                   text NOT NULL DEFAULT 'none' CHECK (remix IN ('none', 'withAttribution', 'open')),
  scrubbed_manifest_hash  text NOT NULL CHECK (scrubbed_manifest_hash ~ '^sha256:[0-9a-f]{64}$'),
  title                   text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
  description             text NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  thumbnail_hash          text CHECK (thumbnail_hash ~ '^sha256:[0-9a-f]{64}$'),
  show_behind_the_world   boolean NOT NULL DEFAULT false,
  play_count              bigint NOT NULL DEFAULT 0 CHECK (play_count >= 0),
  published_by            text REFERENCES users(id) ON DELETE SET NULL,
  published_at            timestamptz NOT NULL DEFAULT now(),
  unpublished_at          timestamptz,
  FOREIGN KEY (world_id, branch_id) REFERENCES world_branches (world_id, id) ON DELETE CASCADE
);
CREATE INDEX releases_public_idx ON releases (published_at DESC) WHERE visibility = 'public' AND unpublished_at IS NULL;
CREATE INDEX releases_world_idx ON releases (world_id);

CREATE TABLE lineage (
  child_world_id     text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  child_branch_id    text NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('fork', 'remix')),
  -- Sources survive deletion of the source world as plain values (attribution must not disappear).
  source_world_id    text NOT NULL,
  source_branch_id   text NOT NULL,
  source_revision    integer NOT NULL CHECK (source_revision >= 0),
  source_revision_id text,
  source_release_id  text REFERENCES releases(id) ON DELETE SET NULL,
  created_by         text REFERENCES users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (child_world_id, child_branch_id)
);
CREATE INDEX lineage_source_idx ON lineage (source_world_id);
CREATE INDEX lineage_release_idx ON lineage (source_release_id) WHERE source_release_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------------
-- Jobs and agents
-- ---------------------------------------------------------------------------------------------

CREATE TABLE jobs (
  job_id            text PRIMARY KEY,
  creator_id        text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  world_id          text NOT NULL,
  branch_id         text NOT NULL,
  idempotency_key   text NOT NULL,
  base_revision     integer NOT NULL CHECK (base_revision >= 0),
  status            text NOT NULL CHECK (status IN ('queued', 'planning', 'generating', 'validating', 'preview',
                                                    'committing', 'applied', 'failed', 'cancelled', 'conflict')),
  cost_category     text NOT NULL CHECK (cost_category IN ('free', 'cheap', 'standard', 'expensive')),
  -- Protocol fence (bumped on cancel/retry); distinct from the worker lease token below.
  fence             integer NOT NULL DEFAULT 0,
  retry_count       integer NOT NULL DEFAULT 0,
  -- Full protocol JobRecord (source of truth for the job document; columns above are for querying).
  record            jsonb NOT NULL,
  -- Worker lease.
  lease_worker_id   text,
  lease_token       bigint NOT NULL DEFAULT 0 CHECK (lease_token >= 0),
  lease_expires_at  timestamptz,
  deadline_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (creator_id, idempotency_key),
  FOREIGN KEY (world_id, branch_id) REFERENCES world_branches (world_id, id) ON DELETE CASCADE
);
CREATE INDEX jobs_queue_idx ON jobs (created_at) WHERE status = 'queued';
CREATE INDEX jobs_lease_idx ON jobs (lease_expires_at) WHERE lease_worker_id IS NOT NULL;
CREATE INDEX jobs_world_idx ON jobs (world_id, branch_id, created_at DESC);
CREATE INDEX jobs_creator_active_idx ON jobs (creator_id) WHERE status NOT IN ('applied', 'cancelled', 'failed');

CREATE TABLE job_events (
  id          bigserial PRIMARY KEY,
  job_id      text NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  type        text NOT NULL,
  event       jsonb NOT NULL,
  status      text NOT NULL,
  fence       integer NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX job_events_job_idx ON job_events (job_id, id);

-- Private per user + world + branch agent summaries. Never exposed to other users.
CREATE TABLE agent_memory (
  user_id     text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  world_id    text NOT NULL,
  branch_id   text NOT NULL,
  summary     text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 20000),
  version     integer NOT NULL DEFAULT 1,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, world_id, branch_id),
  FOREIGN KEY (world_id, branch_id) REFERENCES world_branches (world_id, id) ON DELETE CASCADE
);

CREATE TABLE chat_messages (
  id          text PRIMARY KEY,
  world_id    text NOT NULL,
  branch_id   text NOT NULL,
  scope       text NOT NULL CHECK (scope IN ('private_agent', 'team')),
  -- For private_agent threads: the user whose thread this is (only they may read it).
  owner_id    text REFERENCES users(id) ON DELETE CASCADE,
  author_id   text REFERENCES users(id) ON DELETE SET NULL,
  author_kind text NOT NULL CHECK (author_kind IN ('user', 'agent', 'system')),
  body        text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  job_id      text REFERENCES jobs(job_id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (scope = 'team' OR owner_id IS NOT NULL),
  FOREIGN KEY (world_id, branch_id) REFERENCES world_branches (world_id, id) ON DELETE CASCADE
);
CREATE INDEX chat_team_idx ON chat_messages (world_id, branch_id, created_at) WHERE scope = 'team';
CREATE INDEX chat_private_idx ON chat_messages (owner_id, world_id, branch_id, created_at) WHERE scope = 'private_agent';

-- External provider tasks (e.g. Meshy) for reconciliation after restarts.
CREATE TABLE provider_tasks (
  id           text PRIMARY KEY,
  provider     text NOT NULL,
  external_id  text NOT NULL,
  job_id       text REFERENCES jobs(job_id) ON DELETE SET NULL,
  kind         text NOT NULL,
  status       text NOT NULL,
  request      jsonb NOT NULL DEFAULT '{}'::jsonb,
  result       jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, external_id)
);
CREATE INDEX provider_tasks_open_idx ON provider_tasks (provider, updated_at) WHERE status NOT IN ('succeeded', 'failed', 'cancelled');

-- Per user/world/branch agent workspace.
CREATE TABLE sandboxes (
  id                   text PRIMARY KEY,
  user_id              text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  world_id             text NOT NULL,
  branch_id            text NOT NULL,
  provider             text NOT NULL,
  provider_sandbox_id  text,
  status               text NOT NULL CHECK (status IN ('creating', 'ready', 'busy', 'stopped', 'failed', 'deleted')),
  last_used_at         timestamptz NOT NULL DEFAULT now(),
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, world_id, branch_id),
  FOREIGN KEY (world_id, branch_id) REFERENCES world_branches (world_id, id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------------------------
-- Usage, audit
-- ---------------------------------------------------------------------------------------------

-- Idempotent per (job, category): a job is never billed twice for the same thing.
CREATE TABLE usage_ledger (
  id                     bigserial PRIMARY KEY,
  job_id                 text NOT NULL,
  category               text NOT NULL DEFAULT 'job' CHECK (char_length(category) BETWEEN 1 AND 40),
  user_id                text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  world_id               text NOT NULL,
  day                    date NOT NULL,
  provider               text NOT NULL,
  jobs                   integer NOT NULL DEFAULT 1 CHECK (jobs >= 0),
  input_tokens           bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens          bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  estimated_cost_micros  bigint NOT NULL DEFAULT 0 CHECK (estimated_cost_micros >= 0),
  created_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, category)
);
CREATE INDEX usage_user_day_idx ON usage_ledger (user_id, day);
CREATE INDEX usage_world_day_idx ON usage_ledger (world_id, day);
CREATE INDEX usage_day_idx ON usage_ledger (day);

CREATE TABLE audit_log (
  id             bigserial PRIMARY KEY,
  at             timestamptz NOT NULL DEFAULT now(),
  actor_user_id  text REFERENCES users(id) ON DELETE SET NULL,
  action         text NOT NULL,
  world_id       text,
  target_type    text,
  target_id      text,
  request_id     text,
  -- Keyed hash of the client IP (never the raw address).
  ip_hash        bytea,
  details        jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_world_idx ON audit_log (world_id, at DESC) WHERE world_id IS NOT NULL;
CREATE INDEX audit_actor_idx ON audit_log (actor_user_id, at DESC);
