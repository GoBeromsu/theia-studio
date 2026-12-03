-- Change 015: approved owner comment inserts are ledgered writes.
PRAGMA foreign_keys = OFF;
BEGIN;
CREATE TABLE publish_actions_new (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL REFERENCES videos(id),
  card TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('insert_comment','insert_video','update_listing','set_thumbnail','upsert_caption_track','set_privacy','revert_to_private','delete_video','studio_pin_comment','studio_end_screen','studio_related_video','studio_translated_thumbnail','studio_test_compare','studio_auto_dub')),
  status TEXT NOT NULL CHECK (status IN ('pending','done','failed')),
  target_youtube_id TEXT,
  request_json TEXT NOT NULL CHECK (json_valid(request_json)),
  readback_json TEXT CHECK (readback_json IS NULL OR json_valid(readback_json)),
  resumable_uri TEXT,
  idempotency_marker TEXT CHECK (idempotency_marker IS NULL OR idempotency_marker GLOB 'sx-*'),
  approval_id TEXT REFERENCES approvals(id),
  confirmation_id TEXT REFERENCES confirmations(id),
  error TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
) STRICT;
INSERT INTO publish_actions_new SELECT * FROM publish_actions;
DROP TABLE publish_actions;
ALTER TABLE publish_actions_new RENAME TO publish_actions;
CREATE INDEX publish_actions_pending ON publish_actions(status, created_at);
PRAGMA user_version = 4;
COMMIT;
PRAGMA foreign_keys = ON;
