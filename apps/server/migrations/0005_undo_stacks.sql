-- Per-user undo/redo history of a branch, persisted so it survives a page refresh and a server
-- restart (bounded: the server keeps the last 50 undo and 50 redo entries per user and branch).
-- `stack` = { undo: UndoEntry[], redo: UndoEntry[], ops: { <operationId>: <revisionId> } }; `ops`
-- lets the commit service reload operations older than its in-memory preload window.
CREATE TABLE undo_stacks (
  world_id    text NOT NULL,
  branch_id   text NOT NULL,
  user_id     text NOT NULL,
  stack       jsonb NOT NULL,
  -- Head revision when the stack was written; an older write never overwrites a newer one.
  revision    integer NOT NULL CHECK (revision >= 0),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (world_id, branch_id, user_id),
  FOREIGN KEY (world_id, branch_id) REFERENCES world_branches (world_id, id) ON DELETE CASCADE
);
