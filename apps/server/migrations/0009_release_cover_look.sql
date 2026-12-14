-- Release covers: the designed fallback look of a release (CoverLook, see packages/protocol/src/cover.ts),
-- computed once from the scrubbed release state (at publish, or on first gallery read for older
-- releases), and when the cover picture was last replaced by its owner (POST /api/releases/:id/cover).
-- Numbered 0009 (not 0008) to stay clear of a concurrently added 0008 migration; gaps are fine.
ALTER TABLE releases ADD COLUMN cover_look jsonb;
ALTER TABLE releases ADD COLUMN cover_updated_at timestamptz;
