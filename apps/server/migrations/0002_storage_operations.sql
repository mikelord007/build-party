-- Storage provider operation audit trail (feeds "Behind the world" and incident review).
-- One row per provider call (write, read, list, checkpoint, ...) as reported by the
-- @buildparty/archil operation log. Targets are already sanitised (shortened disk id + relative
-- path); never keys, tokens or URLs. Rows are written in batches and are best-effort: losing a
-- batch never affects world data.
CREATE TABLE storage_operations (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL,
  provider    text NOT NULL CHECK (provider IN ('local', 'archil')),
  op          text NOT NULL CHECK (char_length(op) <= 64),
  target      text NOT NULL CHECK (char_length(target) <= 300),
  -- Sanitised disk id the operation touched (`local-…abcd`), as it appears at the start of `target`.
  disk_tag    text,
  ms          real NOT NULL,
  ok          boolean NOT NULL,
  attempts    integer NOT NULL DEFAULT 1,
  error       text,
  detail      jsonb
);
CREATE INDEX storage_operations_disk_idx ON storage_operations (disk_tag, id DESC);
