-- Per-entity import attribution for "Bring to my world" (GET /api/worlds/:worldId/imports).
-- One row per entity an APPLIED import added to the target world (descendants included); rows of an
-- import are deleted when it is reverted. Source fields are plain values (attribution survives the
-- deletion of the source world or release).
CREATE TABLE entity_imports (
  world_id           text NOT NULL,
  branch_id          text NOT NULL,
  entity_id          text NOT NULL,
  import_id          text NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
  source_world_id    text NOT NULL,
  source_branch_id   text NOT NULL,
  source_revision    integer NOT NULL CHECK (source_revision >= 0),
  source_release_id  text,
  source_title       text NOT NULL DEFAULT '' CHECK (char_length(source_title) <= 80),
  imported_by        text REFERENCES users(id) ON DELETE SET NULL,
  applied_revision   integer,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (world_id, branch_id, entity_id, import_id),
  FOREIGN KEY (world_id, branch_id) REFERENCES world_branches (world_id, id) ON DELETE CASCADE
);
CREATE INDEX entity_imports_world_idx ON entity_imports (world_id, branch_id, created_at DESC);

-- Backfill from imports applied before this migration (target ids are the values of detail.idMap).
INSERT INTO entity_imports (world_id, branch_id, entity_id, import_id, source_world_id, source_branch_id, source_revision, source_release_id, source_title, imported_by, applied_revision, created_at)
SELECT i.world_id, i.branch_id, m.value, i.id, i.source_world_id, i.source_branch_id, i.source_revision, i.source_release_id,
       left(COALESCE(i.source_title, ''), 80), i.created_by, i.applied_revision, i.updated_at
FROM imports i
CROSS JOIN LATERAL jsonb_each_text(CASE WHEN jsonb_typeof(i.detail->'idMap') = 'object' THEN i.detail->'idMap' ELSE '{}'::jsonb END) AS m
WHERE i.status = 'applied'
ON CONFLICT DO NOTHING;

-- Revision "via" (agent | human) is derived from the operations of a revision: index that lookup.
CREATE INDEX operations_revision_idx ON operations (world_id, branch_id, revision_number);
