// topic_suggestions and style_suggestions (C4, writer WS7b). Each refresh replaces the set; a row whose content did
// not change keeps its created_at, so re-running on the same data changes nothing.
import type { DatabaseSync } from "node:sqlite";
import type { StyleCandidate, StyleEvidence, StyleKind } from "./styles.ts";
import type { TopicCandidate, TopicEvidence } from "./topics.ts";

export interface StoredTopic {
  id: string;
  topic: string;
  rationale: string;
  evidence: TopicEvidence;
  evidence_json: string;
  created_at: string;
}

export interface StoredStyle {
  id: string;
  kind: StyleKind;
  value: number;
  rationale: string;
  evidence: StyleEvidence;
  evidence_json: string;
  created_at: string;
}

function replace<T extends { id: string }>(db: DatabaseSync, table: "topic_suggestions" | "style_suggestions", rows: T[], fingerprint: (row: T) => string, insert: (row: T, createdAt: string) => void, at: string): void {
  const before = new Map(
    (db.prepare(`SELECT * FROM ${table}`).all() as unknown as (T & { created_at: string; evidence_json: string })[]).map((r) => [r.id, r]),
  );
  db.exec("BEGIN");
  try {
    db.prepare(`DELETE FROM ${table}`).run();
    for (const row of rows) {
      const old = before.get(row.id);
      insert(row, old && fingerprint(old) === fingerprint(row) ? old.created_at : at);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function writeTopics(db: DatabaseSync, topics: TopicCandidate[], at: string): void {
  const insert = db.prepare("INSERT INTO topic_suggestions (id, topic, rationale, evidence_json, created_at) VALUES (?, ?, ?, ?, ?)");
  type Row = { id: string; topic: string; rationale: string; evidence_json: string };
  replace<Row>(
    db,
    "topic_suggestions",
    topics.map((t) => ({ id: t.id, topic: t.topic, rationale: t.rationale, evidence_json: JSON.stringify(t.evidence) })),
    (r) => JSON.stringify([r.topic, r.rationale, r.evidence_json]),
    (r, createdAt) => insert.run(r.id, r.topic, r.rationale, r.evidence_json, createdAt),
    at,
  );
}

export function writeStyles(db: DatabaseSync, styles: StyleCandidate[], at: string): void {
  const insert = db.prepare("INSERT INTO style_suggestions (id, kind, value, rationale, evidence_json, created_at) VALUES (?, ?, ?, ?, ?, ?)");
  type Row = { id: string; kind: StyleKind; value: number; rationale: string; evidence_json: string };
  replace<Row>(
    db,
    "style_suggestions",
    styles.map((s) => ({ id: s.id, kind: s.kind, value: s.value, rationale: s.rationale, evidence_json: JSON.stringify(s.evidence) })),
    (r) => JSON.stringify([r.kind, r.value, r.rationale, r.evidence_json]),
    (r, createdAt) => insert.run(r.id, r.kind, r.value, r.rationale, r.evidence_json, createdAt),
    at,
  );
}

export function readTopics(db: DatabaseSync): StoredTopic[] {
  const rows = db
    .prepare("SELECT id, topic, rationale, evidence_json, created_at FROM topic_suggestions ORDER BY json_extract(evidence_json, '$.rank'), id")
    .all() as unknown as Omit<StoredTopic, "evidence">[];
  return rows.map((r) => ({ ...r, evidence: JSON.parse(r.evidence_json) as TopicEvidence }));
}

export function readStyles(db: DatabaseSync): StoredStyle[] {
  const rows = db
    .prepare("SELECT id, kind, value, rationale, evidence_json, created_at FROM style_suggestions ORDER BY json_extract(evidence_json, '$.rank'), id")
    .all() as unknown as Omit<StoredStyle, "evidence">[];
  return rows.map((r) => ({ ...r, evidence: JSON.parse(r.evidence_json) as StyleEvidence }));
}
