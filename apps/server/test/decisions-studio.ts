// Shared by the change 021 end-to-end tests (review-decisions*.test.ts): a real server over its own database with the
// real cards and the real media tools (as `pnpm ic3 --fake`), the fake worker adapter following one script, the fake
// YouTube replayer, and one order of the 60 s fixture. One studio per test file: vitest runs files in their own
// workers, and a blocker id is hb_sha256(card, scope, rule, target sha256), so two videos of the same recording in one
// database would share their review blockers' ids.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CardBoard, CardView, OrderCreate, Video } from "@studio/contracts";
import { SCRIPT_ENV } from "@studio/workers-fake";
import { buildServer } from "../src/app.ts";
import { STUDIO_CLIENT_HEADERS } from "../src/local-guard.ts";
import { recordingFixture } from "./recording-fixture.ts";
import { createRuntime, type Runtime } from "../src/runtime.ts";

const narratedRecording = recordingFixture("narration");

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
  const RECORDING = narratedRecording();
  const root = mkdtempSync(join(tmpdir(), "studio-decisions-"));
  const saved = process.env[SCRIPT_ENV];
  process.env[SCRIPT_ENV] = script;
  // The real media tools run uv and ffmpeg from PATH.
  const env: NodeJS.ProcessEnv = { ...process.env, STUDIO_DB: join(root, "studio.db"), STUDIO_DATA_ROOT: join(root, "data"), STUDIO_YOUTUBE: "fake", STUDIO_TOOLS: "real" };
  for (const k of ["STUDIO_RUNTIME", "STUDIO_YOUTUBE_LOG", "STUDIO_YOUTUBE_STATE", "STUDIO_IC3"]) delete env[k];
  const rt = await createRuntime({ env });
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
  const order: OrderCreate = { source_path: RECORDING, settings: { loudness_target_lufs: -14, denoise_strength: "low", bgm: null }, transcribe_language: "en" };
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
