// Test harness: studio.db from the C4 migrations, WS1 rows seeded by hand, the Google implementation over the
// in-memory YouTube HTTP double, and real role files.
import { globSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { hardBlockerId } from "@studio/contracts/canonical";
import type { BundleDigestInput, CardName, CardOutput, HardBlocker, HardBlockerScope, Role } from "@studio/contracts";
import { FakeYouTubeApi } from "@studio/youtube/google/testing";
import { CHUNK_QUANTUM, createGoogleYouTube } from "@studio/youtube/google/write";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { createPublishingPort, type BundleContent, type EventInput, type Logger, type PrivacyAlarm, type Publishing, type StudioExecutor } from "../src/index.ts";

export const contractsDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../../contracts");

export const VIDEO = "vid_01JCZ0000000000000000000AB";
export const sha = (c: string) => c.repeat(64).slice(0, 64);

export function openDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const m of readdirSync(join(contractsDir, "db/migrations")).filter((f) => /^[0-9]{4}_.+\.sql$/.test(f)).sort()) db.exec(readFileSync(join(contractsDir, "db/migrations", m), "utf8"));
  return db;
}

export function digestInput(): BundleDigestInput {
  return {
    schema: "bundle-digest-input/1",
    video_id: VIDEO,
    final_video_sha256: sha("9"),
    title: "제목",
    description: "설명",
    tags: ["a", "b"],
    thumbnails: { a: sha("1"), b: sha("2"), c: null },
    translated_thumbnails: [{ language: "en", sha256: sha("3") }],
    localizations: [{ language: "en", title: "Title", description: "Desc" }],
    caption_tracks: [{ language: "ko", name: "한국어", sha256: sha("4") }],
    shorts: [{ file_sha256: sha("5"), title: "쇼츠", description: "", tags: [] }],
    studio_plan: { end_screen: [{ kind: "subscribe", target: null }], pinned_comment: "고정 댓글", related_video: "dQw4w9WgXcQ" },
  };
}

export interface Harness {
  db: DatabaseSync;
  api: FakeYouTubeApi;
  pub: Publishing;
  events: EventInput[];
  content: { current: BundleContent | null };
  dataDir: string;
  /** Same DB and YouTube, fresh process state (server restart). */
  restart(opts?: { studio?: StudioExecutor; ic3?: boolean; log?: Logger }): Publishing;
}

let attemptSeq = 0;

export function makeHarness(opts: { studio?: StudioExecutor; api?: FakeYouTubeApi; onPrivacyAlarm?: (a: PrivacyAlarm) => void; ic3?: boolean; log?: Logger } = {}): Harness {
  const db = openDb();
  const api = opts.api ?? new FakeYouTubeApi();
  const dataDir = mkdtempSync(join(tmpdir(), "publishing-"));
  const events: EventInput[] = [];
  const content: { current: BundleContent | null } = {
    current: { digestInput: digestInput(), finalVideo: { path: "cards/render/final.mp4", sha256: sha("9"), duration_ms: 60000 }, thumbnails: [{ slot: "a", path: "cards/thumbnail/a.png", sha256: sha("1") }] },
  };
  const now = "2026-11-14T00:00:00Z";
  db.prepare("INSERT INTO videos (id, title, status, source_path, created_at, updated_at) VALUES (?, 't', 'awaiting_approval', '/src.mov', ?, ?)").run(VIDEO, now, now);
  const build = (studio?: StudioExecutor, ic3 = opts.ic3, log = opts.log) =>
    createPublishingPort({
      db,
      youtube: (meter) => createGoogleYouTube({ auth: { accessToken: async () => "test-token" }, meter, fetch: api.fetch, chunkSize: CHUNK_QUANTUM }),
      events: { emit: (e) => events.push(e) },
      videoDir: (v) => join(dataDir, v),
      studio,
      onPrivacyAlarm: opts.onPrivacyAlarm,
      ic3,
      log,
    });
  const h = { db, api, pub: build(opts.studio), events, content, dataDir, restart: (o?: { studio?: StudioExecutor; ic3?: boolean; log?: Logger }) => build(o?.studio, o?.ic3, o?.log) };
  seedCard(h, "listing", "ready");
  seedCard(h, "shorts", "ready");
  writeBundle(h);
  return h;
}

/** Writes the fixture content as the same role files and passed attempt outputs used by cards. */
export function writeBundle(h: Harness): void {
  for (const card of ["listing", "shorts"] as const) {
    const r = h.db.prepare("SELECT a.id, a.output_json FROM cards c JOIN attempts a ON a.id = c.current_attempt_id WHERE c.video_id = ? AND c.card = ?").get(VIDEO, card) as { id: string; output_json: string };
    const output = JSON.parse(r.output_json) as CardOutput;
    output.outputs = [];
    const put = (role: Role, value: unknown) => {
      const path = `cards/${card}/${role}.json`;
      writeFileSync(join(h.dataDir, VIDEO, path), JSON.stringify(value));
      output.outputs.push({ role, path, sha256: sha("a") });
    };
    const c = h.content.current;
    if (c && card === "listing") put("yt.listing", { schema: "yt-listing/1", youtube_video_id: "dQw4w9WgXcQ", digest_input: { ...c.digestInput, shorts: [] }, final_video: c.finalVideo, thumbnails: c.thumbnails });
    if (c && card === "shorts") {
      put("shorts.files", { schema: "shorts-files/1", files: c.digestInput.shorts.map((s, i) => ({ window_id: `${i}`, file: { path: `cards/shorts/${i}.mp4`, sha256: s.file_sha256 } })) });
      put("shorts.meta", { schema: "shorts-meta/1", shorts: c.digestInput.shorts.map(({ file_sha256, ...s }, i) => ({ window_id: `${i}`, ...s })) });
    }
    h.db.prepare("UPDATE attempts SET output_json = ? WHERE id = ?").run(JSON.stringify(output), r.id);
  }
}

/** Seeds a card row in `state` with a passed latest attempt carrying these blockers (WS1 does this for real). */
export function seedCard(h: Harness, card: CardName, state: string, blockers: HardBlocker[] = []): string {
  const at = `2026-11-14T00:00:${String(++attemptSeq).padStart(2, "0")}Z`;
  const cardId = `card_${card}`;
  const attemptId = `att_${attemptSeq}`;
  const exists = h.db.prepare("SELECT 1 FROM cards WHERE id = ?").get(cardId);
  if (!exists) {
    h.db.prepare("INSERT OR IGNORE INTO orders (id, video_id, kind, settings_json, status, created_at) VALUES ('ord_1', ?, 'initial', '{}', 'active', ?)").run(VIDEO, at);
    h.db.prepare("INSERT INTO cards (id, video_id, card, state, order_id, attempt, updated_at) VALUES (?, ?, ?, ?, 'ord_1', 1, ?)").run(cardId, VIDEO, card, state, at);
  } else h.db.prepare("UPDATE cards SET state = ? WHERE id = ?").run(state, cardId);
  const machine = `cards/${card}/checks-${attemptSeq}.json`;
  mkdirSync(join(h.dataDir, VIDEO, "cards", card), { recursive: true });
  writeFileSync(
    join(h.dataDir, VIDEO, machine),
    JSON.stringify({ schema: "machine-checks/1", card, rows: [{ id: `${card}.ok`, pass: true, severity: "minor", detail: "ok", evidence: null }] }),
  );
  const output: CardOutput = {
    schema: "card-output/1",
    video_id: VIDEO,
    card,
    attempt: 1,
    status: "passed",
    outputs: [],
    checks: { machine, verdict: null },
    defaults_taken: [],
    hard_blockers: blockers,
    usage: { calls: 1, wait_ms: 0 },
  };
  h.db
    .prepare("INSERT INTO attempts (id, card_id, video_id, card, order_id, attempt, status, input_digest, output_json, verdict_json, started_at) VALUES (?, ?, ?, ?, 'ord_1', 1, 'passed', 'x', ?, ?, ?)")
    .run(attemptId, cardId, VIDEO, card, JSON.stringify(output), JSON.stringify({ verdict: "pass" }), at);
  h.db.prepare("UPDATE cards SET current_attempt_id = ? WHERE id = ?").run(attemptId, cardId);
  if ((card === "listing" || card === "shorts") && h.db.prepare("SELECT 1 FROM cards WHERE video_id = ? AND card = 'shorts'").get(VIDEO)) writeBundle(h);
  return attemptId;
}

export function blocker(card: CardName, scope: HardBlockerScope, rule: string, role: Role, targetSha: string): HardBlocker {
  return { id: hardBlockerId(card, scope, rule, targetSha), scope, rule, target: { role, sha256: targetSha }, detail: `${rule} found` };
}

/** listing and shorts done, no blockers: the approval gate is ready. */
export function seedReady(h: Harness): void {
  seedCard(h, "render", "done");
  seedCard(h, "listing", "done");
  seedCard(h, "shorts", "done");
  writeBundle(h);
}

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;

/** Validator for a contracts bundle type ($defs/<Title> of gen/bundle.schema.json). */
export function validator(title: string) {
  const ajv = new Ajv2020({ strict: true, strictTypes: false, allErrors: true });
  addFormats(ajv);
  ajv.addKeyword({ keyword: "tsType", schemaType: "string" });
  for (const rel of globSync("schemas/**/*.schema.json", { cwd: contractsDir })) ajv.addSchema(JSON.parse(readFileSync(join(contractsDir, rel), "utf8")) as object);
  ajv.addSchema(JSON.parse(readFileSync(join(contractsDir, "gen/bundle.schema.json"), "utf8")) as object);
  const v = ajv.getSchema(`https://youtube-agent-studio.local/contracts/schemas/bundle.schema.json#/$defs/${title}`);
  if (!v) throw new Error(`no type ${title}`);
  return v;
}

/** Ledger rows equal the HTTP requests the YouTube double received, method by method (AC14). */
export function ledgerMethods(h: Harness): string[] {
  return (h.db.prepare("SELECT method FROM quota_ledger ORDER BY rowid").all() as { method: string }[]).map((r) => r.method);
}

export const tmpFile = (dir: string, name: string, bytes: Buffer) => {
  const p = join(dir, name);
  writeFileSync(p, bytes);
  return p;
};
