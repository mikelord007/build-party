-- Named saves, forks, imports, alternatives and publishing (src/branching, src/publish, src/alternatives).
-- Additive only: new tables plus new nullable/defaulted columns on existing tables.

-- Named saves: the provider checkpoint behind a save and the exact manifest it captured.
ALTER TABLE checkpoints ADD COLUMN manifest_hash text CHECK (manifest_hash IS NULL OR manifest_hash ~ '^sha256:[0-9a-f]{64}$');
ALTER TABLE checkpoints ADD COLUMN provider text;
ALTER TABLE checkpoints ADD COLUMN provider_checkpoint text;
-- `<diskId>` or `<diskId>@<branch>` the checkpoint was taken on.
ALTER TABLE checkpoints ADD COLUMN storage_locator text;
ALTER TABLE checkpoints ADD COLUMN thumbnail_hash text CHECK (thumbnail_hash IS NULL OR thumbnail_hash ~ '^sha256:[0-9a-f]{64}$');
ALTER TABLE checkpoints ADD COLUMN timings jsonb;

-- Lineage: exact checkpoint a fork was cut from, and how the child's storage was made.
ALTER TABLE lineage ADD COLUMN source_checkpoint_id text;
ALTER TABLE lineage ADD COLUMN storage_mode text CHECK (storage_mode IS NULL OR storage_mode IN ('branch', 'copy'));
ALTER TABLE lineage ADD COLUMN storage_locator text;
ALTER TABLE lineage ADD COLUMN timings jsonb;

-- Releases: scrubbed release files on the source disk (releases/<id>/revision.json + manifest.json).
-- `format` NULL = legacy row that points at the draft revision directly.
ALTER TABLE releases ADD COLUMN format text CHECK (format IS NULL OR format IN ('scrubbed-v1'));
ALTER TABLE releases ADD COLUMN release_manifest_hash text CHECK (release_manifest_hash IS NULL OR release_manifest_hash ~ '^sha256:[0-9a-f]{64}$');
ALTER TABLE releases ADD COLUMN creator_name text;
ALTER TABLE releases ADD COLUMN file_count integer;
ALTER TABLE releases ADD COLUMN total_bytes bigint;
ALTER TABLE releases ADD COLUMN storage_locator text;
CREATE INDEX releases_publisher_idx ON releases (published_by, published_at DESC);

-- "Bring to my world": one row per import (preview, applied, rejected, reverted).
CREATE TABLE imports (
  id                  text PRIMARY KEY,
  world_id            text NOT NULL,
  branch_id           text NOT NULL,
  created_by          text REFERENCES users(id) ON DELETE SET NULL,
  status              text NOT NULL CHECK (status IN ('preview', 'applied', 'rejected', 'reverted', 'failed')),
  source_world_id     text NOT NULL,
  source_branch_id    text NOT NULL,
  source_revision     integer NOT NULL CHECK (source_revision >= 0),
  source_revision_id  text,
  source_release_id   text,
  source_creator_name text,
  source_title        text,
  entity_ids          text[] NOT NULL DEFAULT '{}',
  root_ids            text[] NOT NULL DEFAULT '{}',
  detail              jsonb NOT NULL DEFAULT '{}'::jsonb,
  applied_revision    integer,
  operation_id        text,
  revert_operation_id text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (world_id, branch_id) REFERENCES world_branches (world_id, id) ON DELETE CASCADE
);
CREATE INDEX imports_world_idx ON imports (world_id, branch_id, created_at DESC);

-- Alternatives ("give me three castles"): held-aside variants, never applied until chosen.
CREATE TABLE alternative_sets (
  id               text PRIMARY KEY,
  world_id         text NOT NULL,
  branch_id        text NOT NULL,
  created_by       text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind             text NOT NULL,
  status           text NOT NULL CHECK (status IN ('running', 'ready', 'failed', 'chosen', 'discarded')),
  base_revision    integer NOT NULL CHECK (base_revision >= 0),
  base_revision_id text NOT NULL,
  base_manifest_hash text NOT NULL,
  target           jsonb NOT NULL,
  provider         text NOT NULL,
  fanout           jsonb NOT NULL DEFAULT '{}'::jsonb,
  variants         jsonb NOT NULL DEFAULT '[]'::jsonb,
  chosen           jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (world_id, branch_id) REFERENCES world_branches (world_id, id) ON DELETE CASCADE
);
CREATE INDEX alternative_sets_world_idx ON alternative_sets (world_id, branch_id, created_by, created_at DESC);
CREATE INDEX alternative_sets_creator_day_idx ON alternative_sets (created_by, created_at);
