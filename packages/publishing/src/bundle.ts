// ApprovalBundle (C6, approval-bundle/1, AC29) and the approval gate state. The bundle is everything the approval
// screen shows: final video, title, description, tags, thumbnails, pinned comment, per-card check results and every
// blocker with its full decision history (notes included).
//
// Bundle content is assembled from validated listing and shorts role files in the video folder.
import { globSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import cardsJson from "@studio/contracts/cards.json" with { type: "json" };
import { bundleDigest } from "@studio/contracts/canonical";
import type {
  Approval,
  ApprovalBundle,
  ApprovalBundleFinalVideo,
  ApprovalBundleThumbnail,
  ApprovalGateState,
  BundleDigestInput,
  CardCheckSummary,
  CardOutput,
  MachineChecks,
  Sha256,
  VerifyVerdict,
  VideoId,
  YtListingFile,
  ShortsFilesFile,
  ShortsMetaFile,
} from "@studio/contracts";
import { BlockerDecisions, latestAttempts } from "./blockers.ts";
import { row, rows, type SqlDb } from "./db.ts";

export interface BundleContent {
  digestInput: BundleDigestInput;
  finalVideo: ApprovalBundleFinalVideo;
  thumbnails: ApprovalBundleThumbnail[];
}

export interface BundleSource {
  /** Current bundle content of the video, or null while there is no final video (render/upload not done). */
  content(videoId: VideoId): Promise<BundleContent | null>;
}

const contractsDir = dirname(fileURLToPath(import.meta.resolve("@studio/contracts/cards.json")));
const ajv = new Ajv2020({ strict: true, strictTypes: false, allErrors: true });
(addFormatsModule as unknown as (a: Ajv2020) => unknown)(ajv);
ajv.addKeyword({ keyword: "tsType", schemaType: "string" });
for (const rel of globSync("schemas/**/*.schema.json", { cwd: contractsDir })) ajv.addSchema(JSON.parse(readFileSync(join(contractsDir, rel), "utf8")));
ajv.addSchema(JSON.parse(readFileSync(join(contractsDir, "gen/bundle.schema.json"), "utf8")));

/** Reads only passed role outputs; all role paths must remain inside the video folder. */
export class RoleBundleSource implements BundleSource {
  private readonly db: SqlDb;
  private readonly videoDir: VideoDir;
  constructor(db: SqlDb, videoDir: VideoDir) {
    this.db = db;
    this.videoDir = videoDir;
  }

  async content(videoId: VideoId): Promise<BundleContent | null> {
    const attempts = rows<{ card: string; output_json: string }>(this.db,
      `SELECT card, output_json FROM attempts WHERE video_id = ? AND status = 'passed' AND output_json IS NOT NULL ORDER BY started_at DESC, rowid DESC`, videoId);
    const output = (card: string) => {
      const a = attempts.find((a) => a.card === card);
      if (!a?.output_json) return undefined;
      const o = JSON.parse(a.output_json) as CardOutput;
      return o.status === "passed" ? o : undefined;
    };
    const readRole = async <T>(o: CardOutput | undefined, role: string, title: string): Promise<T | null> => {
      const file = o?.outputs.find((f) => f.role === role);
      if (!file) return null;
      const root = resolve(this.videoDir(videoId));
      const target = resolve(root, file.path);
      const rel = relative(root, target);
      if (rel.startsWith("../") || rel === ".." || isAbsolute(rel)) throw new Error(`invalid ${role} path: ${file.path}`);
      const value: unknown = JSON.parse(await readFile(target, "utf8"));
      const validate = ajv.getSchema(`https://youtube-agent-studio.local/contracts/schemas/bundle.schema.json#/$defs/${title}`);
      if (!validate) throw new Error(`missing contracts schema ${title}`);
      if (!validate(value)) throw new Error(`invalid ${role} role file ${file.path}: ${ajv.errorsText(validate.errors)}`);
      return value as T;
    };
    const listing = await readRole<YtListingFile>(output("listing"), "yt.listing", "YtListingFile");
    if (!listing) return null;
    const shortsOutput = output("shorts");
    const files = await readRole<ShortsFilesFile>(shortsOutput, "shorts.files", "ShortsFilesFile");
    const meta = await readRole<ShortsMetaFile>(shortsOutput, "shorts.meta", "ShortsMetaFile");
    if (!!files !== !!meta) throw new Error("shorts.files and shorts.meta must both be present");
    const shorts = (meta?.shorts ?? []).map(({ window_id, title, description, tags }) => {
      const file = files?.files.find((f) => f.window_id === window_id);
      if (!file) throw new Error(`shorts.meta window ${window_id} has no shorts.files entry`);
      return { file_sha256: file.file.sha256, title, description, tags };
    });
    return { digestInput: { ...listing.digest_input, shorts }, finalVideo: listing.final_video, thumbnails: listing.thumbnails };
  }
}

export class BundleError extends Error {
  readonly code: "video_not_found" | "no_final_video";
  constructor(code: BundleError["code"], message: string) {
    super(message);
    this.name = "BundleError";
    this.code = code;
  }
}

const CARD_ORDER: string[] = (cardsJson as { cards: { name: string }[] }).cards.map((c) => c.name);

/** Cards that must be done before the approval button can be used (ApprovalGateState "waiting"). */
const GATE_CARDS = ["listing", "shorts"];

export type VideoDir = (videoId: VideoId) => string;

/** Default data folder of a video: <settings.data_root>/<video_id> (common.schema.json RelPath). */
export function settingsVideoDir(db: SqlDb): VideoDir {
  return (videoId) => {
    const r = row<{ value_json: string }>(db, "SELECT value_json FROM settings WHERE key = 'data_root'");
    if (!r) throw new Error("settings.data_root is missing");
    const root = (JSON.parse(r.value_json) as string).replace(/^~(?=$|\/)/, homedir());
    return join(root, videoId);
  };
}

export interface ApprovalRow {
  id: string;
  video_id: VideoId;
  digest: Sha256;
  digest_input_json: string;
  approved_at: string;
}

export class Bundles {
  readonly #db: SqlDb;
  readonly #source: BundleSource;
  readonly #blockers: BlockerDecisions;
  readonly #videoDir: VideoDir;

  constructor(db: SqlDb, source: BundleSource, blockers: BlockerDecisions, videoDir: VideoDir) {
    this.#db = db;
    this.#source = source;
    this.#blockers = blockers;
    this.#videoDir = videoDir;
  }

  videoExists(videoId: string): boolean {
    return row(this.#db, "SELECT 1 AS x FROM videos WHERE id = ?", videoId) !== undefined;
  }

  /** Bundle content and its digest; BundleError when the video or its final video is missing. */
  async current(videoId: VideoId): Promise<{ content: BundleContent; digest: Sha256 }> {
    if (!this.videoExists(videoId)) throw new BundleError("video_not_found", `video ${videoId} not found`);
    const content = await this.#source.content(videoId);
    if (!content) throw new BundleError("no_final_video", `video ${videoId} has no final video yet`);
    if (content.digestInput.video_id !== videoId) throw new Error(`bundle source returned digest input for ${content.digestInput.video_id}, not ${videoId}`);
    if (content.digestInput.final_video_sha256 !== content.finalVideo.sha256) throw new Error("bundle source: final_video_sha256 differs from the final video file");
    return { content, digest: bundleDigest(content.digestInput) };
  }

  /** Newest approval row whose digest equals `digest` (an approval is valid while the digest matches, C6). */
  approvalFor(videoId: VideoId, digest: Sha256): ApprovalRow | undefined {
    return row<ApprovalRow>(this.#db, "SELECT * FROM approvals WHERE video_id = ? AND digest = ? ORDER BY approved_at DESC, rowid DESC LIMIT 1", videoId, digest);
  }

  latestApproval(videoId: VideoId): ApprovalRow | undefined {
    return row<ApprovalRow>(this.#db, "SELECT * FROM approvals WHERE video_id = ? ORDER BY approved_at DESC, rowid DESC LIMIT 1", videoId);
  }

  gate(videoId: VideoId, digest: Sha256): ApprovalGateState {
    for (const card of GATE_CARDS) {
      const r = row<{ state: string }>(this.#db, "SELECT state FROM cards WHERE video_id = ? AND card = ?", videoId, card);
      if (r?.state !== "done") return "waiting";
    }
    if (this.#blockers.open(videoId).length > 0) return "locked";
    if (this.approvalFor(videoId, digest)) return "approved";
    return "ready";
  }

  async checks(videoId: VideoId): Promise<CardCheckSummary[]> {
    const dir = this.#videoDir(videoId);
    const out: CardCheckSummary[] = [];
    for (const a of latestAttempts(this.#db, videoId)) {
      if (!a.output_json) continue;
      const output = JSON.parse(a.output_json) as CardOutput;
      const machine = JSON.parse(await readFile(join(dir, output.checks.machine), "utf8")) as MachineChecks;
      const verdict = a.verdict_json ? (JSON.parse(a.verdict_json) as VerifyVerdict).verdict : null;
      out.push({ card: a.card, machine: machine.rows, verdict });
    }
    return out.sort((x, y) => CARD_ORDER.indexOf(x.card) - CARD_ORDER.indexOf(y.card));
  }

  async bundle(videoId: VideoId): Promise<ApprovalBundle> {
    const { content, digest } = await this.current(videoId);
    const latest = this.latestApproval(videoId);
    const approval: Approval | null = latest ? toApproval(latest, digest) : null;
    const di = content.digestInput;
    return {
      schema: "approval-bundle/1",
      video_id: videoId,
      gate: this.gate(videoId, digest),
      digest,
      digest_input: di,
      final_video: content.finalVideo,
      title: di.title,
      description: di.description,
      tags: di.tags,
      thumbnails: content.thumbnails,
      pinned_comment: di.studio_plan.pinned_comment,
      checks: await this.checks(videoId),
      blockers: this.#blockers.views(videoId),
      approval,
    };
  }
}

export function toApproval(r: ApprovalRow, currentDigest: Sha256): Approval {
  return { id: r.id, video_id: r.video_id, digest: r.digest, approved_at: r.approved_at, valid: r.digest === currentDigest };
}
