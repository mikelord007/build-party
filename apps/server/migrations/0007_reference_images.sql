-- Reference images for image-to-3D (POST /api/worlds/:worldId/branches/:branchId/reference-images).
-- The bytes live content-addressed on the world disk; this row records who uploaded which hash for
-- which world, so a job submit can only use the caller's own uploads.
CREATE TABLE reference_images (
  world_id     text NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  uploaded_by  text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hash         text NOT NULL CHECK (hash ~ '^sha256:[0-9a-f]{64}$'),
  branch_id    text NOT NULL,
  mime         text NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp')),
  blob_kind    text NOT NULL,
  bytes        integer NOT NULL CHECK (bytes > 0),
  width        integer,
  height       integer,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (world_id, uploaded_by, hash)
);
