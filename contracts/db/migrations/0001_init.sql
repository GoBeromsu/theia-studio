-- C4 migration 0001 (W0a). SQLite, WAL. Database: studio.db.
-- Each table names its only writer ("writer:"); every other workstream reads only.
-- Ids are <prefix>_<ULID> (EntityId) except videos.id (vid_<ULID>). Timestamps are RFC 3339 UTC TEXT.
-- JSON columns hold the contract shapes named in their comments and must be valid JSON.
-- Open blockers are not stored: latest attempt's hard_blockers minus blockers whose latest decision row for the
-- same blocker_id and sha256 is "yes" (C4, C5).

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- writer: WS1
CREATE TABLE videos (
  id               TEXT PRIMARY KEY CHECK (id GLOB 'vid_*'),
  title            TEXT,
  status           TEXT NOT NULL CHECK (status IN ('producing','awaiting_draft','uploading','awaiting_approval','publishing','published','done')),
  source_path      TEXT NOT NULL,
  source_sha256    TEXT,
  current_order_id TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
) STRICT;

-- writer: WS1. One row per order (initial order, card re-order, selection change, owner edit). Attempt and call
-- counters restart per order. status=discarded after a declined delete_reupload (C5).
CREATE TABLE orders (
  id            TEXT PRIMARY KEY,
  video_id      TEXT NOT NULL REFERENCES videos(id),
  kind          TEXT NOT NULL CHECK (kind IN ('initial','reorder','selection','owner_edit')),
  card          TEXT CHECK (card IN ('preflight','cut','transcript','audio','captions','motion','thumbnail','metadata','assemble','review','render','upload','listing','shorts','publish','wrapup')),
  note          TEXT,
  segments_json TEXT CHECK (segments_json IS NULL OR json_valid(segments_json)),
  settings_json TEXT NOT NULL CHECK (json_valid(settings_json)), -- order-settings.schema.json
  status        TEXT NOT NULL CHECK (status IN ('active','done','discarded')),
  calls         INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
  created_at    TEXT NOT NULL,
  finished_at   TEXT
) STRICT;
CREATE INDEX orders_video ON orders(video_id, created_at);

-- writer: WS1. One row per (video, card). current_attempt_id is the "current attempt" marker that a declined
-- delete_reupload moves back to the last done attempt (attempt rows are never deleted).
CREATE TABLE cards (
  id                 TEXT PRIMARY KEY,
  video_id           TEXT NOT NULL REFERENCES videos(id),
  card               TEXT NOT NULL CHECK (card IN ('preflight','cut','transcript','audio','captions','motion','thumbnail','metadata','assemble','review','render','upload','listing','shorts','publish','wrapup')),
  state              TEXT NOT NULL CHECK (state IN ('blocked','ready','running','verifying','done','failed','needs_owner','rate_limited','stale','held')),
  order_id           TEXT REFERENCES orders(id),
  attempt            INTEGER NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 3),
  current_attempt_id TEXT,
  rate_limit_wait_ms INTEGER NOT NULL DEFAULT 0 CHECK (rate_limit_wait_ms >= 0),
  updated_at         TEXT NOT NULL,
  UNIQUE (video_id, card)
) STRICT;

-- writer: WS1. Edges per video for the board: kind=order (22) and kind=data (37), copied from cards.json.
CREATE TABLE card_edges (
  video_id  TEXT NOT NULL REFERENCES videos(id),
  from_node TEXT NOT NULL,
  to_node   TEXT NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('order','data')),
  PRIMARY KEY (video_id, from_node, to_node, kind)
) STRICT;

-- writer: WS1. One row per attempt. output_json = card-output/1 envelope, verdict_json = verify-verdict/1,
-- usage_json = {"calls":n,"wait_ms":n,"input_tokens"?:n,"output_tokens"?:n}. input_digest per C1.
CREATE TABLE attempts (
  id             TEXT PRIMARY KEY,
  card_id        TEXT NOT NULL REFERENCES cards(id),
  video_id       TEXT NOT NULL REFERENCES videos(id),
  card           TEXT NOT NULL,
  order_id       TEXT NOT NULL REFERENCES orders(id),
  attempt        INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 3),
  status         TEXT NOT NULL CHECK (status IN ('running','verifying','passed','failed','needs_owner')),
  input_digest   TEXT NOT NULL,
  output_json    TEXT CHECK (output_json IS NULL OR json_valid(output_json)),
  verdict_json   TEXT CHECK (verdict_json IS NULL OR json_valid(verdict_json)),
  usage_json     TEXT NOT NULL DEFAULT '{"calls":0,"wait_ms":0}' CHECK (json_valid(usage_json)),
  work_adapter   TEXT,
  verify_adapter TEXT,
  started_at     TEXT NOT NULL,
  finished_at    TEXT
) STRICT;
CREATE INDEX attempts_card ON attempts(card_id, started_at);

-- writer: WS1. Draft confirmation gate (plan section 3): timer starts when review is done, restarts on owner
-- write activity, opens on owner confirm or timeout, never closes again.
CREATE TABLE draft_gate (
  video_id               TEXT PRIMARY KEY REFERENCES videos(id),
  state                  TEXT NOT NULL CHECK (state IN ('waiting','counting','held','open')),
  timer_started_at       TEXT,
  last_owner_activity_at TEXT,
  deadline_at            TEXT,
  timeout_ms             INTEGER NOT NULL CHECK (timeout_ms > 0),
  opened_at              TEXT,
  opened_by              TEXT CHECK (opened_by IN ('owner','timer'))
) STRICT;

-- writer: WS1 (API route PUT /videos/:id/selections). Append-only history; the current value of a slot is the
-- latest row whose order is not discarded. value NULL = exclude (빼기).
CREATE TABLE selections (
  id         TEXT PRIMARY KEY,
  video_id   TEXT NOT NULL REFERENCES videos(id),
  slot       TEXT NOT NULL CHECK (slot = 'captions.style' OR slot = 'thumbnail.pick' OR slot = 'meta.title' OR (slot GLOB 'motion.seg.[0-9]*' AND substr(slot, 12) NOT GLOB '*[^0-9]*')),
  value      TEXT,
  order_id   TEXT REFERENCES orders(id),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX selections_slot ON selections(video_id, slot, created_at);

-- writer: WS1 (API route POST /videos/:id/owner-edits). Owner requests on cut ranges.
CREATE TABLE owner_edits (
  id         TEXT PRIMARY KEY,
  video_id   TEXT NOT NULL REFERENCES videos(id),
  kind       TEXT NOT NULL CHECK (kind IN ('restore','rerequest')),
  target_id  TEXT NOT NULL CHECK (target_id GLOB 'rm_[0-9]*' OR target_id GLOB 'seg_[0-9]*'),
  note       TEXT,
  order_id   TEXT NOT NULL REFERENCES orders(id),
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','discarded')),
  created_at TEXT NOT NULL
) STRICT;

-- writer: WS1. Candidates indexed from card outputs (caption styles, motion per segment, thumbnails, titles).
CREATE TABLE candidates (
  id           TEXT PRIMARY KEY,
  video_id     TEXT NOT NULL REFERENCES videos(id),
  card         TEXT NOT NULL,
  slot         TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  label        TEXT NOT NULL,
  preview_path TEXT NOT NULL,
  sha256       TEXT NOT NULL,
  attempt_id   TEXT NOT NULL REFERENCES attempts(id),
  created_at   TEXT NOT NULL,
  UNIQUE (attempt_id, slot, candidate_id)
) STRICT;

-- writer: WS1 only (engine). source=selection on PublishingPort.onApprovalRecorded; source=diagnosis on
-- insight.diagnosis_ready. Latest row per slot wins (owner-default.schema.json).
CREATE TABLE owner_defaults (
  id              TEXT PRIMARY KEY,
  slot            TEXT NOT NULL,
  value_json      TEXT NOT NULL CHECK (json_valid(value_json)),
  source          TEXT NOT NULL CHECK (source IN ('selection','diagnosis')),
  source_video_id TEXT,
  rationale       TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL
) STRICT;
CREATE INDEX owner_defaults_slot ON owner_defaults(slot, created_at);

-- writer: WS7a. Next-video default proposals from my-video diagnosis (stage order ctr -> retention_30s -> topic).
CREATE TABLE diagnosis_findings (
  id               TEXT PRIMARY KEY,
  youtube_video_id TEXT NOT NULL,
  video_id         TEXT,
  stage            TEXT NOT NULL CHECK (stage IN ('ctr','retention_30s','topic')),
  slot             TEXT NOT NULL,
  value_json       TEXT NOT NULL CHECK (json_valid(value_json)),
  evidence_json    TEXT NOT NULL CHECK (json_valid(evidence_json)),
  created_at       TEXT NOT NULL
) STRICT;

-- writer: WS5a (engine asks through PublishingPort.requestConfirmation).
CREATE TABLE confirmations (
  id          TEXT PRIMARY KEY,
  video_id    TEXT NOT NULL REFERENCES videos(id),
  kind        TEXT NOT NULL CHECK (kind IN ('delete_reupload','auto_dub_change')),
  status      TEXT NOT NULL CHECK (status IN ('pending','accepted','declined')),
  order_id    TEXT,
  detail_json TEXT NOT NULL CHECK (json_valid(detail_json)),
  created_at  TEXT NOT NULL,
  resolved_at TEXT
) STRICT;

-- writer: WS5a. An approval is valid while digest equals the current bundle digest (C6).
CREATE TABLE approvals (
  id                TEXT PRIMARY KEY,
  video_id          TEXT NOT NULL REFERENCES videos(id),
  digest            TEXT NOT NULL,
  digest_input_json TEXT NOT NULL CHECK (json_valid(digest_input_json)), -- bundle-digest-input/1
  approved_at       TEXT NOT NULL
) STRICT;

-- writer: WS5a. Owner yes/no per blocker, bound to the blocker's target.sha256. Rows are never updated or
-- deleted; the latest row for (blocker_id, sha256) wins. No rows for machine_check blockers.
CREATE TABLE blocker_decisions (
  id         TEXT PRIMARY KEY,
  blocker_id TEXT NOT NULL CHECK (blocker_id GLOB 'hb_*'),
  video_id   TEXT NOT NULL REFERENCES videos(id),
  decision   TEXT NOT NULL CHECK (decision IN ('yes','no')),
  note       TEXT,
  sha256     TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX blocker_decisions_lookup ON blocker_decisions(blocker_id, sha256, created_at);
CREATE TRIGGER blocker_decisions_no_update BEFORE UPDATE ON blocker_decisions
BEGIN SELECT RAISE(ABORT, 'blocker_decisions rows are append-only'); END;
CREATE TRIGGER blocker_decisions_no_delete BEFORE DELETE ON blocker_decisions
BEGIN SELECT RAISE(ABORT, 'blocker_decisions rows are append-only'); END;

-- writer: WS5a. Every YouTube write / Studio action, recorded pending before it runs (4.5 rule 6).
CREATE TABLE publish_actions (
  id                 TEXT PRIMARY KEY,
  video_id           TEXT NOT NULL REFERENCES videos(id),
  card               TEXT,
  kind               TEXT NOT NULL CHECK (kind IN ('insert_video','update_listing','set_thumbnail','upsert_caption_track','set_privacy','revert_to_private','delete_video','studio_pin_comment','studio_end_screen','studio_related_video','studio_translated_thumbnail','studio_test_compare','studio_auto_dub')),
  status             TEXT NOT NULL CHECK (status IN ('pending','done','failed')),
  target_youtube_id  TEXT,
  request_json       TEXT NOT NULL CHECK (json_valid(request_json)),
  readback_json      TEXT CHECK (readback_json IS NULL OR json_valid(readback_json)),
  resumable_uri      TEXT,
  idempotency_marker TEXT CHECK (idempotency_marker IS NULL OR idempotency_marker GLOB 'sx-*'),
  approval_id        TEXT REFERENCES approvals(id),
  confirmation_id    TEXT REFERENCES confirmations(id),
  error              TEXT,
  created_at         TEXT NOT NULL,
  finished_at        TEXT
) STRICT;
CREATE INDEX publish_actions_pending ON publish_actions(status, created_at);

-- writer: WS5a. API unit spend per Pacific day.
CREATE TABLE quota_ledger (
  id                TEXT PRIMARY KEY,
  day               TEXT NOT NULL,
  api               TEXT NOT NULL CHECK (api IN ('data','analytics')),
  method            TEXT NOT NULL,
  units             INTEGER NOT NULL CHECK (units >= 0),
  purpose           TEXT NOT NULL CHECK (purpose IN ('publish','readback','privacy_watch','insight','discover')),
  publish_action_id TEXT REFERENCES publish_actions(id),
  created_at        TEXT NOT NULL
) STRICT;
CREATE INDEX quota_ledger_day ON quota_ledger(day);

-- writer: WS5a. privacy_watch observations every 15 minutes (4.5 rule 7).
CREATE TABLE privacy_watch (
  id               TEXT PRIMARY KEY,
  youtube_video_id TEXT NOT NULL,
  video_id         TEXT,
  observed_status  TEXT NOT NULL CHECK (observed_status IN ('private','unlisted','public')),
  approved_public  INTEGER NOT NULL CHECK (approved_public IN (0,1)),
  action           TEXT NOT NULL CHECK (action IN ('none','reverted','alarm')),
  checked_at       TEXT NOT NULL
) STRICT;

-- writer: WS7a. Reference channels (and the owner's own channel, is_mine=1).
CREATE TABLE channels (
  id                  TEXT PRIMARY KEY,
  youtube_channel_id  TEXT NOT NULL UNIQUE,
  title               TEXT NOT NULL,
  handle              TEXT,
  uploads_playlist_id TEXT NOT NULL,
  source              TEXT NOT NULL CHECK (source IN ('owner','discovery')),
  is_mine             INTEGER NOT NULL DEFAULT 0 CHECK (is_mine IN (0,1)),
  registered_at       TEXT NOT NULL,
  last_collected_at   TEXT
) STRICT;

-- writer: WS7a. Reference videos with outlier score in their age bucket.
CREATE TABLE ref_videos (
  id               TEXT PRIMARY KEY,
  channel_id       TEXT NOT NULL REFERENCES channels(id),
  youtube_video_id TEXT NOT NULL UNIQUE,
  title            TEXT NOT NULL,
  published_at     TEXT NOT NULL,
  duration_ms      INTEGER,
  is_short         INTEGER NOT NULL CHECK (is_short IN (0,1)),
  thumbnail_url    TEXT NOT NULL,
  age_bucket       TEXT NOT NULL,
  score            REAL,
  captions_path    TEXT,
  first_seen_at    TEXT NOT NULL
) STRICT;

-- writer: WS7a.
CREATE TABLE ref_video_snapshots (
  id           TEXT PRIMARY KEY,
  ref_video_id TEXT NOT NULL REFERENCES ref_videos(id),
  views        INTEGER NOT NULL CHECK (views >= 0),
  likes        INTEGER,
  comments     INTEGER,
  snapshot_at  TEXT NOT NULL
) STRICT;

-- writer: WS7a. Analytics for the owner's published videos.
CREATE TABLE my_video_stats (
  id               TEXT PRIMARY KEY,
  youtube_video_id TEXT NOT NULL,
  video_id         TEXT,
  impressions      INTEGER,
  ctr              REAL CHECK (ctr IS NULL OR (ctr >= 0 AND ctr <= 1)),
  views            INTEGER NOT NULL CHECK (views >= 0),
  retention_30s    REAL CHECK (retention_30s IS NULL OR (retention_30s >= 0 AND retention_30s <= 1)),
  period_start     TEXT NOT NULL,
  period_end       TEXT NOT NULL,
  collected_at     TEXT NOT NULL
) STRICT;

-- writer: WS7a.
CREATE TABLE folders (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

-- writer: WS7a.
CREATE TABLE folder_items (
  folder_id TEXT NOT NULL REFERENCES folders(id),
  kind      TEXT NOT NULL CHECK (kind IN ('ref_video','channel','my_video')),
  ref_id    TEXT NOT NULL,
  added_at  TEXT NOT NULL,
  PRIMARY KEY (folder_id, kind, ref_id)
) STRICT;

-- writer: WS7a. Channel discovery candidates (basis featured | search).
CREATE TABLE channel_suggestions (
  id                 TEXT PRIMARY KEY,
  youtube_channel_id TEXT NOT NULL,
  title              TEXT NOT NULL,
  basis              TEXT NOT NULL CHECK (basis IN ('featured','search')),
  basis_ref          TEXT NOT NULL,
  rank_score         REAL NOT NULL,
  registered         INTEGER NOT NULL DEFAULT 0 CHECK (registered IN (0,1)),
  created_at         TEXT NOT NULL
) STRICT;

-- writer: WS7b.
CREATE TABLE topic_suggestions (
  id            TEXT PRIMARY KEY,
  topic         TEXT NOT NULL,
  rationale     TEXT NOT NULL,
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
  created_at    TEXT NOT NULL
) STRICT;

-- writer: WS7b.
CREATE TABLE style_suggestions (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('speech_rate','hook_length','caption_density')),
  value         REAL NOT NULL,
  rationale     TEXT NOT NULL,
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
  created_at    TEXT NOT NULL
) STRICT;

-- writer: W0a creates and seeds; WS1 (API route PUT /settings) updates. One row per Settings key
-- (api/engine.schema.json#/$defs/Settings).
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO settings (key, value_json, updated_at) VALUES
  ('draft_gate_timeout_ms', '7200000', '2026-11-14T00:00:00Z'),
  ('concurrency_per_video', '3', '2026-11-14T00:00:00Z'),
  ('rate_limit_wait_cap_ms', '21600000', '2026-11-14T00:00:00Z'),
  ('budget', '{"order_alarm_calls":30,"order_cap_calls":60,"video_alarm_calls":100}', '2026-11-14T00:00:00Z'),
  ('shorts_count', '3', '2026-11-14T00:00:00Z'),
  ('work_adapter', '"claude-cli"', '2026-11-14T00:00:00Z'),
  ('verify_adapter', '"codex-cli"', '2026-11-14T00:00:00Z'),
  ('data_root', '"~/StudioData"', '2026-11-14T00:00:00Z'),
  ('default_order_settings', '{"bgm":null,"denoise_strength":"medium","loudness_target_lufs":-14}', '2026-11-14T00:00:00Z'),
  ('discover_daily_quota_units', '1000', '2026-11-14T00:00:00Z');

PRAGMA user_version = 1;
