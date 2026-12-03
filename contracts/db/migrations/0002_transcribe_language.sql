-- C4 migration 0002 (change 002, spike S2): default language for the C9 transcribe tool.
-- writer: W0a seeds; WS1 (API route PUT /settings) updates. The owner must confirm the ko default:
-- S2's only real recording was English speech.
INSERT INTO settings (key, value_json, updated_at) VALUES
  ('transcribe_language', '"ko"', '2026-11-14T00:00:00Z');

PRAGMA user_version = 2;
