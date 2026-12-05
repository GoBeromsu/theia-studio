// Runs all 16 stub cards once, in C11 topological order, on the 60 s fixture without the engine: the fake adapter,
// STUDIO_TOOLS=fixture tools and one fake YouTube behind a fake PublishingPort (approved just before publish, as
// the approval gate would). It produces the role fixtures in contracts/fixtures/roles and is the smoke test that
// keeps them in step with the stubs.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { cardSpec, topologicalCards } from "@studio/contracts";
import type { CardName, CardOutput, CardRunner, CheckRow, Role, RoleInput } from "@studio/contracts";
import { FakeYouTube } from "@studio/youtube/fake";
import { FakeWorkerAdapter } from "../src/adapter.ts";
import { fixturesDir, repoRoot } from "../src/fixtures.ts";
import { PUBLISHING_CARDS, createCardContext, sourceRecordingInput } from "../src/harness.ts";
import { fakePublishingPort } from "../src/publishing.ts";
import { fixtureMediaTools } from "../src/tools.ts";

/** Shared fixture-generation root: absolute EDL paths must agree across generated fixture sets. */
export const FIXTURE_DATA_DIR = "/tmp/studio-fixture-run";

export interface PipelineResult {
  dataDir: string;
  outputs: Partial<Record<CardName, CardOutput>>;
  checks: Partial<Record<CardName, CheckRow[]>>;
  youtube: FakeYouTube;
  adapter: FakeWorkerAdapter;
}

export async function loadRunner(card: CardName): Promise<CardRunner> {
  const mod = (await import(pathToFileURL(join(repoRoot, "cards", card, "run.ts")).href)) as { default: CardRunner };
  return mod.default;
}

export async function runPipeline(dataDir: string, script?: string, workerRoot?: string): Promise<PipelineResult> {
  const youtube = new FakeYouTube({ logFile: join(dataDir, "youtube-requests.jsonl"), state: join(fixturesDir, "youtube", "state.json") });
  const publishing = fakePublishingPort(youtube);
  const adapter = new FakeWorkerAdapter({ script });
  const tools = fixtureMediaTools();
  const produced: Partial<Record<Role, RoleInput>> = { "source.recording": sourceRecordingInput(dataDir) };
  const outputs: PipelineResult["outputs"] = {};
  const checks: PipelineResult["checks"] = {};
  for (const card of topologicalCards()) {
    const spec = cardSpec(card);
    const inputs = Object.fromEntries(spec.inputs.roles.map((r) => [r, produced[r]])) as Partial<Record<Role, RoleInput>>;
    for (const r of spec.inputs.roles) if (!inputs[r]) throw new Error(`${card}: input ${r} was not produced`);
    if (card === "publish") publishing.approve(true);
    const { ctx } = await createCardContext({ card, dataDir, inputs, adapter, tools, ...(workerRoot ? { workerRoot } : {}), ...(PUBLISHING_CARDS.includes(card) ? { publishing } : {}) });
    const runner = await loadRunner(card);
    const out = await runner.run(ctx);
    const rows = await runner.machineChecks(ctx, out);
    const failed = rows.filter((r) => !r.pass && r.severity !== "minor");
    if (failed.length > 0) throw new Error(`${card}: machine checks failed: ${JSON.stringify(failed)}`);
    outputs[card] = out;
    checks[card] = rows;
    for (const o of out.outputs) produced[o.role] = { path: join(dataDir, o.path), sha256: o.sha256 };
  }
  return { dataDir, outputs, checks, youtube, adapter };
}
