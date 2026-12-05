// Builds a CardContext (C8) for running one stub card without the engine: inputs staged from the role fixtures
// in contracts/fixtures/roles (one consistent pipeline run of all 16 stubs), the fake adapter behind
// callWorker, STUDIO_TOOLS=fixture media tools and, for upload/listing/shorts/publish, a fake PublishingPort over
// the fake YouTube replayer.
import { cpSync, existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cardSpec, mandatoryDenyRead, roleProducers } from "@studio/contracts";
import type { CardContext, CardName, Logger, MediaTools, OrderSettings, OwnerDecision, OwnerDefaults, OwnerEdit, Role, RoleInput, Selection, Verdict, VideoId } from "@studio/contracts";
import { sha256Hex } from "@studio/contracts/canonical";
import { FakeYouTube } from "@studio/youtube/fake";
import { FakeWorkerAdapter } from "./adapter.ts";
import { fixturesDir, readFixture, recordingManifest } from "./fixtures.ts";
import { fakePublishingPort, type FakePublishingPort } from "./publishing.ts";
import { mediaToolsFromEnv } from "./tools.ts";

export const FIXTURE_VIDEO_ID: VideoId = "vid_01JW0B00000000000000000000";
export const ROLES_DIR = join(fixturesDir, "roles");
export const PUBLISHING_CARDS: readonly CardName[] = ["upload", "listing", "shorts", "publish"];

/** contracts/fixtures/roles/index.json: role -> data-dir relative path and sha256 of the fixture pipeline run. */
export interface RoleIndex {
  schema: "fixture-roles/1";
  description: string;
  roles: Partial<Record<Role, { path: string; sha256: string }>>;
}

export const roleIndex = (): RoleIndex => readFixture<RoleIndex>("roles/index.json");

export const defaultOrderSettings = (): OrderSettings => readFixture<OrderSettings>("order-settings.json");

export interface LogLine {
  level: "debug" | "info" | "warn" | "error";
  message: string;
  fields?: Record<string, unknown>;
}

export function memoryLogger(lines: LogLine[]): Logger {
  const at = (level: LogLine["level"]) => (message: string, fields?: Record<string, unknown>) => void lines.push(fields ? { level, message, fields } : { level, message });
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}

/**
 * The source.recording input: the 60 s recording's manifest sha256 at <dataDir>/source/<file name>. The file is
 * not copied (it lives only in git-ignored media/); fixture tools never read it.
 */
export function sourceRecordingInput(dataDir: string): RoleInput {
  const m = recordingManifest();
  return { path: join(dataDir, "source", m.path.split("/").pop()!), sha256: m.sha256 };
}

/**
 * Copies the fixture files of the producers of `roles` (whole cards/<producer>/ folders, so referenced side files
 * such as previews and caption files come along) into dataDir and returns the CardContext inputs.
 */
export function stageInputs(roles: readonly Role[], dataDir: string): Partial<Record<Role, RoleInput>> {
  const index = roleIndex();
  const producers = roleProducers();
  const inputs: Partial<Record<Role, RoleInput>> = {};
  for (const role of roles) {
    if (role === "source.recording") {
      inputs[role] = sourceRecordingInput(dataDir);
      continue;
    }
    const entry = index.roles[role];
    const producer = producers.get(role);
    if (!entry || !producer) throw new Error(`no role fixture for ${role}; run the role fixture script (packages/workers-fake/README.md)`);
    const target = join(dataDir, "cards", producer);
    if (!existsSync(target)) cpSync(join(ROLES_DIR, "cards", producer), target, { recursive: true });
    const path = join(dataDir, entry.path);
    if (sha256Hex(readFileSync(path)) !== entry.sha256) throw new Error(`role fixture ${entry.path} does not match roles/index.json; regenerate the role fixtures`);
    inputs[role] = { path, sha256: entry.sha256 };
  }
  return inputs;
}

export interface CardContextOptions {
  /** A generator can own an isolated write root independent from its reproducible, logical data path. */
  workerRoot?: string;
  settings?: CardContext["settings"];
  confirmation?: CardContext["confirmation"];
  card: CardName;
  dataDir: string;
  videoId?: VideoId;
  attempt?: number;
  /** Default: staged from the role fixtures for the card's C11 input roles. */
  inputs?: Partial<Record<Role, RoleInput>>;
  selections?: Selection[];
  ownerDefaults?: OwnerDefaults;
  ownerEdits?: OwnerEdit[];
  reorder?: CardContext["reorder"];
  orderSettings?: OrderSettings;
  priorFailures?: Verdict[];
  decisions?: OwnerDecision[];
  adapter?: FakeWorkerAdapter;
  tools?: MediaTools;
  /** Default for upload/listing/shorts/publish: a fake port over a FakeYouTube seeded from the input roles. */
  publishing?: FakePublishingPort;
  /** Passed to the default fake port. */
  approved?: boolean;
  signal?: AbortSignal;
}

export interface CardHarness {
  ctx: CardContext;
  adapter: FakeWorkerAdapter;
  publishing: FakePublishingPort | undefined;
  logs: LogLine[];
}

/** Seeds the YouTube videos named by already-produced yt.* input roles, as an earlier upload would have left them. */
export function seedYouTubeFromInputs(youtube: FakeYouTube, inputs: Partial<Record<Role, RoleInput>>): void {
  const read = (role: Role): Record<string, unknown> | null => (inputs[role] ? (JSON.parse(readFileSync(inputs[role]!.path, "utf8")) as Record<string, unknown>) : null);
  const seen = new Set<string>();
  const seed = (id: string, title = "") => {
    if (seen.has(id) || youtube.video(id)) return;
    seen.add(id);
    youtube.seedVideo({ id, title });
  };
  const listing = read("yt.listing") as { youtube_video_id: string; digest_input: { title: string } } | null;
  if (listing) seed(listing.youtube_video_id, listing.digest_input.title);
  const videoId = read("yt.video_id") as { youtube_video_id: string } | null;
  if (videoId) seed(videoId.youtube_video_id);
  const shorts = read("yt.shorts_ids") as { shorts: { youtube_video_id: string }[] } | null;
  for (const s of shorts?.shorts ?? []) seed(s.youtube_video_id);
}

const worlds = new Map<string, FakePublishingPort>();

export async function createCardContext(opts: CardContextOptions): Promise<CardHarness> {
  const spec = cardSpec(opts.card);
  const dataDir = opts.dataDir;
  await mkdir(join(dataDir, "cards", opts.card), { recursive: true });
  const briefPath = join(dataDir, "video-brief.md");
  if (!existsSync(briefPath)) await writeFile(briefPath, "# Video brief (W0b fixture)\n\nA 60 second fixture recording; stub cards only.\n");
  const inputs = opts.inputs ?? stageInputs(spec.inputs.roles, dataDir);
  const adapter = opts.adapter ?? new FakeWorkerAdapter();
  let publishing = opts.publishing;
  if (!publishing && PUBLISHING_CARDS.includes(opts.card)) {
    // One fake YouTube per data dir, so repeated runs of a card in the same data dir see their earlier uploads.
    publishing = worlds.get(dataDir);
    if (!publishing) {
      const youtube = new FakeYouTube({ logFile: join(dataDir, "youtube-requests.jsonl") });
      seedYouTubeFromInputs(youtube, inputs);
      publishing = fakePublishingPort(youtube);
      worlds.set(dataDir, publishing);
    }
    publishing.approve(opts.approved ?? false);
  }
  const signal = opts.signal ?? new AbortController().signal;
  const logs: LogLine[] = [];
  // Outside the data dir, which is the read root (the worker adapters refuse overlapping read and write roots).
  const cwd = join(opts.workerRoot ?? `${dataDir}.workers`, "cards", opts.card, "work");
  await mkdir(cwd, { recursive: true });
  const ctx: CardContext = {
    videoId: opts.videoId ?? FIXTURE_VIDEO_ID,
    card: opts.card,
    attempt: opts.attempt ?? 1,
    dataDir,
    inputs,
    settings: opts.settings ?? { transcribe_language: "ko", shorts_count: 3, wrapup_note_path: null },
    ...(opts.confirmation ? { confirmation: opts.confirmation } : {}),
    selections: opts.selections ?? [],
    orderSettings: opts.orderSettings ?? defaultOrderSettings(),
    ownerDefaults: opts.ownerDefaults ?? {},
    ownerEdits: opts.ownerEdits ?? [],
    reorder: opts.reorder ?? null,
    briefPath,
    priorFailures: opts.priorFailures ?? [],
    decisions: opts.decisions ?? [],
    tools: opts.tools ?? mediaToolsFromEnv(),
    callWorker: (req) =>
      adapter.run({
        prompt: req.prompt,
        outputSchema: req.outputSchema,
        briefPath,
        cwd,
        sandbox: { network: "none", shell: false, writeRoot: cwd, readRoots: [dataDir], denyRead: mandatoryDenyRead(dataDir) },
        timeoutMs: req.timeoutMs ?? 600_000,
        signal,
      }),
    ...(publishing ? { publishing } : {}),
    signal,
    log: memoryLogger(logs),
  };
  return { ctx, adapter, publishing, logs };
}
