-- C4 migration 0003 (IC1 fixes; changes 004, 009, 010).
-- writer: W0a seeds; WS1 (API route PUT /settings) updates the settings rows; WS1 writes videos.transcribe_language.

-- change 009: the insight tuning values that were constants in packages/insight (S5).
INSERT INTO settings (key, value_json, updated_at) VALUES
  ('insight', '{"outlier":{"sample_size":60,"bucket_bounds_days":[7,30,90,365],"min_bucket_size":5,"threshold":3.0,"shorts_max_duration_ms":180000},"diagnosis":{"min_impressions":1000,"wait_hours":72},"discover":{"queries_per_run":3,"enrich_max":10}}', '2026-11-20T00:00:00Z'),
-- change 010: diagnosis baselines the insight charts draw.
  ('diagnosis_baselines', '{"ctr":0.05,"retention_30s":0.5}', '2026-11-20T00:00:00Z');

-- change 004: transcribe language per video, set at order creation (default settings.transcribe_language), never
-- auto-detected. Rows from before this migration take the settings value.
ALTER TABLE videos ADD COLUMN transcribe_language TEXT;
UPDATE videos SET transcribe_language = (SELECT json_extract(value_json, '$') FROM settings WHERE key = 'transcribe_language');

-- change 010: where my_video_stats.ctr came from (writer WS7a): api from Analytics, manual from PUT
-- /insight/my-videos/:youtube_video_id/manual-ctr; an API refresh never overwrites a manual value.
ALTER TABLE my_video_stats ADD COLUMN ctr_source TEXT CHECK (ctr_source IS NULL OR ctr_source IN ('api','manual'));
UPDATE my_video_stats SET ctr_source = 'api' WHERE ctr IS NOT NULL;

PRAGMA user_version = 3;
