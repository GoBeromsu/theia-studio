-- C4 migration 0005 (change 014 item 4, Q4): where the wrapup card writes the project note, relative to the
-- video's data folder. null means cards/wrapup/project-note.md. writer: W0a seeds; WS1 (PUT /settings) updates.
INSERT INTO settings (key, value_json, updated_at) VALUES
  ('wrapup_note_path', 'null', '2026-11-14T00:00:00Z');

PRAGMA user_version = 5;
