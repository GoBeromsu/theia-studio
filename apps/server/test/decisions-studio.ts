// Change 021 exercises real cards, decision routes and the engine with scripted workers, C9 fixture media and
// fake YouTube. Each scenario gets a separate database because blocker IDs depend on the target's content hash.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CardBoard, CardView, MediaTools, OrderCreate, Video } from "@studio/contracts";
import { sha256Hex } from "@studio/contracts/canonical";
import { SCRIPT_ENV } from "@studio/workers-fake";
import { buildServer } from "../src/app.ts";
import { STUDIO_CLIENT_HEADERS } from "../src/local-guard.ts";
import { createSteeredRuntime, type Runtime } from "../src/runtime.ts";

// The canned probe describes a different recording. Keep its synthetic stream metadata, but measure the
// actual ordered blob's bytes: preflight must still reject a source whose digest no longer matches the order.
function syntheticProbe(tools: MediaTools): MediaTools {
  return { async run(name, input, opts) {
    const result = await tools.run(name, input, opts);
    if (input.schema !== "tool.probe.in/1" || result.exitCode === 1) return result;
    return { ...result, output: { ...result.output, sha256: sha256Hex(await readFile(input.source)) } };
  } };
}

export interface Studio {
  rt: Runtime;
  videoId: string;
  card(name: string): Promise<CardView>;
  status(): Promise<string>;
  reviewAttempts(): number;
  decide(id: string, decision: "yes" | "no", note?: string): Promise<unknown>;
  /** Until the engine is idle (the decision route kicks it from its response hook). */
  settle(): Promise<void>;
  close(): Promise<void>;
}

export async function until(what: string, fn: () => Promise<boolean>, timeoutMs = 240_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

export async function studio(script: string): Promise<Studio> {
  const root = mkdtempSync(join(tmpdir(), "studio-decisions-"));
  const saved = process.env[SCRIPT_ENV];
  process.env[SCRIPT_ENV] = script;
  const source = join(root, "recording.mp4");
  writeFileSync(source, "Synthetic source for the 60 s C9 decision fixture.\n");
  const env = { STUDIO_DB: join(root, "studio.db"), STUDIO_DATA_ROOT: join(root, "data"), STUDIO_YOUTUBE: "fake", STUDIO_TOOLS: "fixture" };
  const rt = await createSteeredRuntime({ env }, {
    wrapCard: (name, card) => name !== "preflight" ? card : { ...card, run: (ctx) => card.run({ ...ctx, tools: syntheticProbe(ctx.tools) }) },
  });
  const app = await buildServer(rt);
  await rt.publishing.recoverPending();
  await rt.engine.start();
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${base}${path}`, { method, headers: { ...STUDIO_CLIENT_HEADERS }, ...(body !== undefined ? { headers: { ...STUDIO_CLIENT_HEADERS, "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
    const out = (await res.json()) as T;
    if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${JSON.stringify(out)}`);
    return out;
  };
  await call("PUT", "/settings", { work_adapter: "fake", verify_adapter: "api-fake-verifier", draft_gate_timeout_ms: 500 });
  const order: OrderCreate = { source_path: source, settings: { loudness_target_lufs: -14, denoise_strength: "low", bgm: null }, transcribe_language: "en" };
  const video = await call<Video>("POST", "/videos", order);
  return {
    rt,
    videoId: video.id,
    card: async (name) => (await call<CardBoard>("GET", `/videos/${video.id}/cards`)).cards.find((c) => c.card === name)!,
    status: async () => (await call<Video>("GET", `/videos/${video.id}`)).status,
    reviewAttempts: () => (rt.db.prepare("SELECT count(*) AS n FROM attempts WHERE video_id = ? AND card = 'review'").get(video.id) as { n: number }).n,
    decide: (id, decision, note) => call("POST", `/blockers/${id}/decision`, note ? { decision, note } : { decision }),
    settle: async () => {
      for (let i = 0; i < 3; i++) {
        await rt.engine.whenIdle();
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    close: async () => {
      await rt.engine.stop();
      await app.close();
      rt.db.close();
      rmSync(root, { recursive: true, force: true });
      if (saved === undefined) delete process.env[SCRIPT_ENV];
      else process.env[SCRIPT_ENV] = saved;
    },
  };
}

/** Until review is needs_owner after its 3 attempts and the engine is idle. */
export async function reviewNeedsOwner(s: Studio): Promise<void> {
  await until(`review needs_owner on ${s.videoId}`, async () => (await s.card("review")).state === "needs_owner");
  await s.settle();
}
