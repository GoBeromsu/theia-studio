// @studio/engine/testing: an engine wired to fake cards, fake worker adapters and a fake PublishingPort, for the
// engine tests, the server e2e test and the restart fixture server. Nothing here talks to YouTube or a real worker.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CardContext, CardName, CardRunner, OrderCreate, SettingsPatch } from "@studio/contracts";
import { openDb, type Db } from "../db.ts";
import { Engine, type TransitionRecord } from "../engine.ts";
import { EventHub } from "../events.ts";
import { patchSettings } from "../settings.ts";
import { fakeCards, noMediaTools } from "./fake-cards.ts";
import { fakePublishing, type FakePublishing } from "./fake-publishing.ts";
import { FAKE_VERIFY_ADAPTER, FAKE_WORK_ADAPTER, fakeWorkers, type WorkerCall } from "./fake-workers.ts";
import { emptyScript, type FakeScript } from "./script.ts";

export { fakeCards, noMediaTools } from "./fake-cards.ts";
export { fakePublishing, fakeYtId, type FakePublishing, type FakeConfirmation, type WriteLogEntry } from "./fake-publishing.ts";
export { fakeWorkers, FAKE_WORK_ADAPTER, FAKE_VERIFY_ADAPTER, type WorkerCall } from "./fake-workers.ts";
export { emptyScript, consume, cardFromCwd, type FakeScript, type ScriptedBlocker } from "./script.ts";

export interface TestKit {
  root: string;
  dbPath: string;
  db: Db;
  engine: Engine;
  events: EventHub;
  publishing: FakePublishing;
  script: FakeScript;
  /** The card runners the engine calls; a test may replace a runner's run or machineChecks. */
  cards: Record<CardName, CardRunner>;
  workerCalls: WorkerCall[];
  contexts: CardContext[];
  transitions: TransitionRecord[];
  /** A small fake recording inside the kit folder. */
  sourcePath: string;
  order(extra?: Partial<OrderCreate>): OrderCreate;
}

export interface TestKitOptions {
  /** Reuse a folder (restart tests); a new temp folder otherwise. */
  root?: string;
  script?: FakeScript;
  settings?: SettingsPatch;
  publishing?: FakePublishing;
  /** Throw inside this C5 transition (its transaction rolls back), to simulate a crash at that point. */
  crashOn?: (t: TransitionRecord) => boolean;
}

/** Settings for tests: fake adapters, data under the kit folder, short draft gate. */
export function testSettings(root: string, extra: SettingsPatch = {}): SettingsPatch {
  return { work_adapter: FAKE_WORK_ADAPTER, verify_adapter: FAKE_VERIFY_ADAPTER, data_root: join(root, "media"), draft_gate_timeout_ms: 60_000, ...extra };
}

export function createTestKit(opts: TestKitOptions = {}): TestKit {
  const root = opts.root ?? mkdtempSync(join(tmpdir(), "studio-engine-"));
  mkdirSync(join(root, "media"), { recursive: true });
  const dbPath = join(root, "studio.db");
  const db = openDb(dbPath);
  patchSettings(db, testSettings(root, opts.settings), Date.now());
  const script = opts.script ?? emptyScript();
  const workerCalls: WorkerCall[] = [];
  const contexts: CardContext[] = [];
  const cards = fakeCards(script);
  for (const card of Object.values(cards)) {
    const run = card.run;
    card.run = async (ctx) => { contexts.push(ctx); return run(ctx); };
  }
  const transitions: TransitionRecord[] = [];
  const events = new EventHub();
  let engine: Engine | undefined;
  const publishing = opts.publishing ?? fakePublishing((videoId) => engine?.currentRoles(videoId) ?? {}, db);
  engine = new Engine({
    db,
    cards,
    workers: fakeWorkers(script, join(root, "media"), workerCalls),
    tools: noMediaTools,
    port: publishing,
    events,
    onTransition: (t) => {
      if (opts.crashOn?.(t)) throw new Error(`simulated crash at ${t.card} ${t.from} -> ${t.to}`);
      transitions.push(t);
    },
  });
  const sourcePath = join(root, "recording.mov");
  writeFileSync(sourcePath, "fake 60s recording\n");
  return {
    root,
    dbPath,
    db,
    engine,
    events,
    publishing,
    script,
    cards,
    workerCalls,
    contexts,
    transitions,
    sourcePath,
    order: (extra = {}) => ({ source_path: sourcePath, settings: { loudness_target_lufs: -14, denoise_strength: "low", bgm: null }, ...extra }),
  };
}
