// `pnpm ic3 --resume <work dir>` (docs/briefs/ic3-resume.md step 3): what a resume reopens from a stopped run's work
// dir, checked before anything starts. The work dir keeps its database (studio.db: the video, its cards, attempts,
// owner decisions and publish_actions), the card outputs under data/, and the channel snapshot taken before the order
// (snapshot-before.json), which the after-checks compare against. A resume orders nothing: it reuses the video.
// Refused, with the reason, when:
//   - the work dir, its database, its before snapshot or the video's source blob is missing;
//   - the database holds no video or more than one;
//   - the video is already past awaiting_approval (publishing, published, done): IC3 stops before approval;
//   - the run was the other kind (a --fake work dir resumed without --fake, or the reverse);
//   - --lang names another language than the video's;
//   - a --fake run whose fake channel already took a write: the fake replayer does not persist its channel, so the
//     after snapshot could not show that write.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ChannelSnapshot } from "./snapshot.ts";
import type { Ic3Summary } from "./report.ts";

/** Video statuses after awaiting_approval (C7 VideoStatus): only reachable through the owner's approval. */
export const PAST_APPROVAL = ["publishing", "published", "done"] as const;

export class ResumeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResumeRefused";
  }
}

export interface ResumeTarget {
  work: string;
  dbPath: string;
  dataDir: string;
  videoId: string;
  status: string;
  lang: string;
  /** When the original order was placed (videos.created_at). */
  orderedAt: string;
  /** The ordered file as the engine stored it: <data>/<video>/blobs/<sha256><ext>. */
  sourceBlob: string;
  sourceSha256: string;
  workAdapter: string;
  before: ChannelSnapshot;
  beforeFile: string;
  /** The source section of the original run (source.json), when the run got that far. */
  source: Ic3Summary["source"];
}

interface VideoRow {
  id: string;
  status: string;
  transcribe_language: string;
  source_sha256: string | null;
  created_at: string;
}

export function inspectResume(workArg: string, o: { fake: boolean; lang: string | null }): ResumeTarget {
  const work = resolve(workArg);
  if (!existsSync(work)) throw new ResumeRefused(`work dir ${workArg} does not exist`);
  const dbPath = join(work, "studio.db");
  if (!existsSync(dbPath)) throw new ResumeRefused(`work dir ${workArg} has no studio.db: nothing to resume`);
  const beforeFile = join(work, "snapshot-before.json");
  if (!existsSync(beforeFile)) throw new ResumeRefused(`work dir ${workArg} has no snapshot-before.json: the after-checks need the channel snapshot taken before the original order, and a new one would hide what that run already wrote`);
  let before: ChannelSnapshot;
  try {
    before = JSON.parse(readFileSync(beforeFile, "utf8")) as ChannelSnapshot;
  } catch (err) {
    throw new ResumeRefused(`snapshot-before.json in ${workArg} does not parse: ${(err as Error).message}`);
  }
  if (before.schema !== "ic3-channel-snapshot/1") throw new ResumeRefused(`snapshot-before.json in ${workArg} is not an ic3-channel-snapshot/1`);
  if (before.source !== (o.fake ? "fake" : "google")) {
    throw new ResumeRefused(`work dir ${workArg} is from a ${before.source === "fake" ? "--fake" : "real"} run; resume it ${before.source === "fake" ? "with" : "without"} --fake`);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  let videos: VideoRow[];
  let workAdapter: string;
  let writes: number;
  try {
    writes = (db.prepare("SELECT count(*) AS n FROM publish_actions WHERE status = 'done'").get() as { n: number }).n;
    videos = db.prepare("SELECT id, status, transcribe_language, source_sha256, created_at FROM videos ORDER BY created_at").all() as unknown as VideoRow[];
    const row = db.prepare("SELECT value_json FROM settings WHERE key = 'work_adapter'").get() as { value_json: string } | undefined;
    workAdapter = row ? (JSON.parse(row.value_json) as string) : "";
  } finally {
    db.close();
  }
  if (videos.length !== 1) throw new ResumeRefused(`studio.db in ${workArg} holds ${videos.length} videos; an IC3 work dir holds exactly one`);
  const v = videos[0]!;
  if ((PAST_APPROVAL as readonly string[]).includes(v.status)) {
    throw new ResumeRefused(`video ${v.id} is already ${v.status}, past awaiting_approval; IC3 stops at the approval screen and never resumes after it`);
  }
  if ((workAdapter === "fake") !== o.fake) throw new ResumeRefused(`work dir ${workArg} ran with work adapter ${workAdapter}; resume it ${workAdapter === "fake" ? "with" : "without"} --fake`);
  if (o.lang !== null && o.lang !== v.transcribe_language) throw new ResumeRefused(`--lang ${o.lang} differs from the video's language ${v.transcribe_language}; leave --lang out or pass ${v.transcribe_language}`);
  if (o.fake && writes > 0) throw new ResumeRefused(`the fake channel of ${workArg} already took ${writes} write(s); the fake replayer does not keep its channel between processes, so a resume could not check them: run pnpm ic3 --fake again`);
  if (!v.source_sha256) throw new ResumeRefused(`video ${v.id} has no stored source`);
  const dataDir = join(work, "data");
  const blobs = join(dataDir, v.id, "blobs");
  const blob = existsSync(blobs) ? readdirSync(blobs).find((f) => f.startsWith(v.source_sha256!)) : undefined;
  if (!blob) throw new ResumeRefused(`the ordered source of ${v.id} (blobs/${v.source_sha256}.*) is missing under ${workArg}/data`);

  let source: Ic3Summary["source"] = null;
  const sourceFile = join(work, "source.json");
  if (existsSync(sourceFile)) {
    try {
      const s = JSON.parse(readFileSync(sourceFile, "utf8")) as NonNullable<Ic3Summary["source"]> & Record<string, unknown>;
      source = { kind: s.kind, recording: s.recording, order_file: s.order_file, sha256: s.sha256, duration_s: s.duration_s, voice: s.voice, audio_streams: s.audio_streams, sync: s.sync, ffmpeg_command: s.ffmpeg_command, encode_s: s.encode_s };
    } catch {
      source = null;
    }
  }
  return {
    work,
    dbPath,
    dataDir,
    videoId: v.id,
    status: v.status,
    lang: v.transcribe_language,
    orderedAt: v.created_at,
    sourceBlob: join(blobs, blob),
    sourceSha256: v.source_sha256,
    workAdapter,
    before,
    beforeFile,
    source,
  };
}
