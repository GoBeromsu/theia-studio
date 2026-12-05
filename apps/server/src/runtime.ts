// Runtime wiring: database, event hub, engine with its four injected dependencies (cards, worker adapters, media
// tools, the PublishingPort factory), the WS5a publishing service and the WS7a insight service (C13 ServerDeps,
// changes 003 and 006).
//   STUDIO_RUNTIME=fake: the @studio/engine/testing kit (fake cards, fake adapters, no media tools, fake
//     PublishingPort) with the real publishing and insight services over the fake YouTube replayer.
//   otherwise: cards/<card>/run.ts, native Theia order workers and explicit fixture adapters, the media tools
//     (STUDIO_TOOLS=fixture for the W0b fixture tools, else the real WS3 tools) and createPublishingPort.
//   YouTube: see youtube.ts (STUDIO_YOUTUBE=fake or the Google implementation).
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CardName, CardRunner, MediaTools, PublishingPortFactory } from "@studio/contracts";
import { CARD_NAMES, Engine, EventHub, createUvMediaTools, dataRoot, openDb, patchSettings, readSettings, type Db, type ServerDeps, type WorkerRegistry } from "@studio/engine";
import { fakeCards, fakePublishing, fakeWorkers, emptyScript, noMediaTools, testSettings, type FakeScript } from "@studio/engine/testing";
import { createInsight, type Insight } from "@studio/insight";
import { createSuggest, createCaptionFetcher, fixtureSource, ytDlpSource, type Suggest } from "@studio/insight/suggest";
import { createPublishingPort, type Publishing } from "@studio/publishing";
import { persistentChrome, type StudioBrowser } from "@studio/publishing/studio";
import type { FakeYouTube } from "@studio/youtube/fake";
import { fixtureMediaTools } from "@studio/workers-fake";
import { createOrderWorkers, THEIA_ORDER_ADAPTERS } from './order-workers.ts';
import { withOrderReviewEvidence } from './order-worker-evidence.ts';
import { youtubeFromEnv } from "./youtube.ts";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export interface RuntimeOptions {
  env?: NodeJS.ProcessEnv;
  /** Steering for the fake runtime (tests). */
  script?: FakeScript;
  log?: (level: "debug" | "info" | "warn" | "error", message: string, fields?: Record<string, unknown>) => void;
  /** A fake YouTube replayer that outlives this runtime (restart tests: the channel survives a server restart). */
  youtube?: FakeYouTube;
  /** Clock of the meta layer (video ages, diagnosis waits); a fixture channel is scored on its fixture day. */
  insightNow?: () => Date;
  /**
   * Observation of the worker adapter registry (`pnpm ic3`: the worker call log). Unlike Steering it is allowed with a
   * real channel, so the wrapper must hand every call to the adapter it wraps and return its answer unchanged.
   */
  observeWorkers?: (registry: WorkerRegistry, dataRoot: string) => WorkerRegistry;
}

/** Wraps a loaded cards/<card>/run.ts runner (test steering; see createSteeredRuntime). */
export type CardWrapper = (name: CardName, runner: CardRunner) => CardRunner;

/** Test-only seams of createSteeredRuntime (the `pnpm ic1` and `pnpm ic2` runners). */
export interface Steering {
  /** Wraps every loaded cards/<card>/run.ts runner. */
  wrapCard?: CardWrapper;
  /** Wraps the worker adapter registry (IC2: call log and answer cache). */
  wrapWorkers?: (registry: WorkerRegistry, dataRoot: string) => WorkerRegistry;
  /** The Studio browser of the publishing service (IC2: the local fake Studio page over the fake YouTube). */
  studioBrowser?: StudioBrowser;
}

export type AppDeps = ServerDeps & { publishing: Publishing; insight: Insight; suggest: Suggest; editorPublishMode?: "live" | "simulation" | "disabled";
  /** Asks the person at this computer before a live public switch. Absent = refuse. */
  ownerConfirm?: (q: { title: string; channelTitle: string }) => Promise<boolean> };

export interface Runtime extends AppDeps {
  dbPath: string;
  /** The fake YouTube replayer, when the runtime uses it. */
  youtube: FakeYouTube | null;
}

/** STUDIO_DB, else <data_root>/studio.db (data_root from settings). */
function openDatabase(env: NodeJS.ProcessEnv): { db: Db; dbPath: string } {
  let dbPath = env.STUDIO_DB;
  if (!dbPath) {
    const probe = openDb(':memory:');
    try { dbPath = join(dataRoot(readSettings(probe)), 'studio.db'); } finally { probe.close(); }
  }
  mkdirSync(dirname(dbPath), { recursive: true });
  const fresh = dbPath === ':memory:' || !existsSync(dbPath) || statSync(dbPath).size === 0;
  const db = openDb(dbPath);
  // Change only new production defaults, never reinterpret or rewrite a previously saved connection.
  if (fresh && env.STUDIO_RUNTIME !== 'fake') patchSettings(db, THEIA_ORDER_ADAPTERS, Date.now());
  return { db, dbPath };
}

/** cards/<card>/run.ts default-exports (or exports `runner`) a CardRunner (C8, change 003). */
async function loadCards(): Promise<Record<CardName, CardRunner>> {
  const out: Partial<Record<CardName, CardRunner>> = {};
  for (const name of CARD_NAMES) {
    const mod = (await import(pathToFileURL(join(REPO_ROOT, "cards", name, "run.ts")).href)) as { default?: CardRunner; runner?: CardRunner };
    const runner = mod.default ?? mod.runner;
    if (!runner || typeof runner.run !== "function" || typeof runner.machineChecks !== "function") throw new Error(`cards/${name}/run.ts exports no CardRunner`);
    out[name] = runner;
  }
  return out as Record<CardName, CardRunner>;
}

export function createRuntime(opts: RuntimeOptions = {}): Promise<Runtime> {
  return assemble(opts, null);
}

/**
 * Test-only (the `pnpm ic1` runner): the real runtime with every loaded cards/<card>/run.ts runner passed through
 * `wrapCard`, which steers scenarios the real cards cannot produce on fixture input. Refused, before the database is
 * opened, unless YouTube is the fake replayer (STUDIO_RUNTIME=fake, STUDIO_YOUTUBE=fake or an `opts.youtube`), so a
 * steered card never reaches a real channel. The server entry (main.ts) uses createRuntime, which has no wrapper.
 */
export function createSteeredRuntime(opts: RuntimeOptions, steering: Steering): Promise<Runtime> {
  return assemble(opts, steering);
}

async function assemble(opts: RuntimeOptions, steering: Steering | null): Promise<Runtime> {
  const env = opts.env ?? process.env;
  const fakeRuntime = env.STUDIO_RUNTIME === "fake";
  const yt = youtubeFromEnv(env, fakeRuntime, opts.youtube);
  const wrapCard = steering?.wrapCard ?? null;
  if (steering && !yt.fake) throw new Error("createSteeredRuntime: steered cards run only against the fake YouTube replayer (STUDIO_YOUTUBE=fake), never a real channel");
  const { db, dbPath } = openDatabase(env);
  const events = new EventHub();
  if (env.STUDIO_DATA_ROOT) patchSettings(db, { data_root: env.STUDIO_DATA_ROOT }, Date.now());
  let engine: Engine | undefined;

  const publishing = createPublishingPort({
    db,
    youtube: yt.publishing,
    // IC3 mode passes no Studio browser, so no Studio step can execute whatever the gate says.
    studioBrowser: env.STUDIO_IC3 === "1" ? undefined : steering?.studioBrowser ?? (!fakeRuntime && !yt.fake ? persistentChrome({ dataRoot: dataRoot(readSettings(db)) }) : undefined),
    events: { emit: (e) => void events.publish(e) },
    // IC3 mode (`pnpm ic3`): the publishing gate refuses approval and every post-approval action.
    ic3: env.STUDIO_IC3 === "1",
    log: {
      info: (m, f) => opts.log?.("info", m, f),
      warn: (m, f) => opts.log?.("warn", m, f),
      error: (m, f) => opts.log?.("error", m, f),
    },
  });
  let cards: Record<CardName, CardRunner>;
  let workers: WorkerRegistry;
  let tools: MediaTools;
  let port: PublishingPortFactory;
  if (fakeRuntime) {
    // Fake runtime: everything under STUDIO_DATA_ROOT (or next to the database).
    const root = env.STUDIO_DATA_ROOT ?? dirname(dbPath);
    patchSettings(db, testSettings(root, env.STUDIO_DRAFT_GATE_MS ? { draft_gate_timeout_ms: Number(env.STUDIO_DRAFT_GATE_MS) } : {}), Date.now());
    const script = opts.script ?? emptyScript();
    if (env.STUDIO_FAKE_DELAY_MS) for (const c of CARD_NAMES) script.delayMs[c] = Number(env.STUDIO_FAKE_DELAY_MS);
    cards = fakeCards(script);
    workers = fakeWorkers(script, dataRoot(readSettings(db)), []);
    tools = noMediaTools;
    port = fakePublishing((videoId) => engine?.currentRoles(videoId) ?? {}, db);
  } else {
    cards = await loadCards();
    cards.review = withOrderReviewEvidence(cards.review);
    if (wrapCard) for (const name of CARD_NAMES) cards[name] = wrapCard(name, cards[name]);
    workers = createOrderWorkers(db, env, receipt => {
      opts.log?.('info', 'theia.order.worker', { ...receipt });
      const row = db.prepare('SELECT attempt FROM cards WHERE video_id=? AND card=?').get(receipt.video, receipt.card);
      if (typeof row?.attempt === 'number') events.publish({ type: 'card.log', video_id: receipt.video, card: receipt.card as CardName, attempt: row.attempt,
        level: 'info', message: `Theia ${receipt.phase}: ${receipt.runtime}@${receipt.version}, ${receipt.engine}; one local model call (token count unavailable).` });
    });
    tools = env.STUDIO_TOOLS === "fixture" ? fixtureMediaTools() : createUvMediaTools({ repoRoot: REPO_ROOT, env });
    port = publishing;
  }
  const root = dataRoot(readSettings(db));
  if (steering?.wrapWorkers) workers = steering.wrapWorkers(workers, root);
  if (opts.observeWorkers) workers = opts.observeWorkers(workers, root);
  const suggest = createSuggest({ db, dataRoot: root, captions: createCaptionFetcher({
    dataRoot: root,
    source: yt.fake ? fixtureSource(join(REPO_ROOT, "contracts/fixtures/youtube/captions")) : ytDlpSource(),
    ...(yt.fake ? { minIntervalMs: 0 } : {}),
  }) });
  const insight = createInsight({ db, suggest, youtube: yt.insightRead, ledger: publishing.ledger, sse: (e) => events.publish(e), shorts: yt.shorts, ...(opts.insightNow ? { now: opts.insightNow } : {}) });
  insight.onDiagnosisReady((e) => engine?.diagnosisReady(e.findings.map((f) => f.id)));
  engine = new Engine({ db, cards, workers, tools, port, events, log: opts.log });
  return {
    db,
    dbPath,
    engine,
    events,
    port,
    publishing,
    insight,
    suggest,
    diagnosis: { diagnosisReady: (ids) => engine!.diagnosisReady(ids) },
    youtube: yt.fake,
    editorPublishMode: env.STUDIO_IC3 === "1" ? "disabled" : yt.fake ? "simulation" : "live",
    ownerConfirm: (await import("./editor/owner-confirm.ts")).nativeOwnerConfirm,
  };
}
