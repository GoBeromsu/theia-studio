// Server e2e over HTTP + SSE with the fake runtime: a fixture order reaches awaiting_approval (AC1a-b), every SSE
// payload validates against contracts/schemas/events, error bodies, AC19 over HTTP (GETs do not reset the draft
// timer), and C5 restart recovery with a real process kill (SIGKILL) and restart.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { CardBoard, OrderCreate, SseEvent, Video } from "@studio/contracts";
import { check } from "@studio/engine";
import { buildServer } from "../src/app.ts";
import { STUDIO_CLIENT_HEADERS } from "../src/local-guard.ts";
import { createRuntime, createSteeredRuntime, type CardWrapper, type Runtime } from "../src/runtime.ts";

const here = dirname(fileURLToPath(import.meta.url));
const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const c of cleanups.reverse()) await c();
});

async function waitFor(what: string, fn: () => Promise<boolean> | boolean, timeoutMs = 30_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await fn()) return;
    } catch {
      // not up yet
    }
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function fixture(): { root: string; source: string; env: NodeJS.ProcessEnv } {
  const root = mkdtempSync(join(tmpdir(), "studio-server-"));
  const source = join(root, "recording.mov");
  writeFileSync(source, "fake 60s recording\n");
  return { root, source, env: { STUDIO_RUNTIME: "fake", STUDIO_DB: join(root, "studio.db"), STUDIO_DATA_ROOT: root } };
}

async function boot(env: NodeJS.ProcessEnv): Promise<{ base: string; rt: Runtime }> {
  const rt = await createRuntime({ env });
  const app = await buildServer(rt);
  await rt.engine.start();
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(async () => {
    await rt.engine.stop();
    await app.close();
    rt.db.close();
  });
  return { base: address, rt };
}

const order = (source: string): OrderCreate => ({
  source_path: source,
  settings: { loudness_target_lufs: -14, denoise_strength: "low", bgm: null },
});

async function json<T>(res: Response): Promise<T> {
  const body = (await res.json()) as T;
  return body;
}

/** Reads SSE events from GET /events into an array until aborted. */
function sse(base: string, query = ""): { events: SseEvent[]; stop: () => void } {
  const ac = new AbortController();
  const events: SseEvent[] = [];
  void (async () => {
    const res = await fetch(`${base}/events${query}`, { signal: ac.signal });
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += value;
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = chunk.split("\n").find((l) => l.startsWith("data: "));
        if (data) events.push(JSON.parse(data.slice(6)) as SseEvent);
      }
    }
  })().catch(() => {});
  return { events, stop: () => ac.abort() };
}

describe("HTTP + SSE", () => {
  it("drives a fixture order to awaiting_approval over the C7 routes; every SSE payload is schema-valid", async () => {
    const f = fixture();
    const { base } = await boot(f.env);
    const stream = sse(base);
    await new Promise((r) => setTimeout(r, 100));

    const bad = await fetch(`${base}/videos`, { method: "POST", headers: { ...STUDIO_CLIENT_HEADERS, "content-type": "application/json" }, body: JSON.stringify({ source_path: "" }) });
    expect(bad.status).toBe(400);
    expect(await json<{ error: { code: string } }>(bad)).toMatchObject({ error: { code: "invalid_body" } });
    expect((await fetch(`${base}/videos/vid_nope`)).status).toBe(404);
    const missing = await fetch(`${base}/videos`, { method: "POST", headers: { ...STUDIO_CLIENT_HEADERS, "content-type": "application/json" }, body: JSON.stringify(order(join(f.root, "nope.mov"))) });
    expect(missing.status).toBe(404);

    const created = await fetch(`${base}/videos`, { method: "POST", headers: { ...STUDIO_CLIENT_HEADERS, "content-type": "application/json" }, body: JSON.stringify(order(f.source)) });
    expect(created.status).toBe(200);
    const video = await json<Video>(created);
    expect(check("Video", video)).toBeNull();

    await waitFor("review done", async () => (await json<CardBoard>(await fetch(`${base}/videos/${video.id}/cards`))).cards.find((c) => c.card === "review")!.state === "done");
    const confirm = await fetch(`${base}/videos/${video.id}/draft-gate`, { method: "POST", headers: { ...STUDIO_CLIENT_HEADERS, "content-type": "application/json" }, body: JSON.stringify({ action: "confirm" }) });
    expect(confirm.status).toBe(200);
    await waitFor("awaiting_approval", async () => (await json<Video>(await fetch(`${base}/videos/${video.id}`))).status === "awaiting_approval");

    const board = await json<CardBoard>(await fetch(`${base}/videos/${video.id}/cards`));
    expect(check("CardBoard", board)).toBeNull();
    for (const c of board.cards.filter((x) => x.card !== "publish" && x.card !== "wrapup")) {
      expect(c.state, c.card).toBe("done");
      expect(c.outputs.every((o) => /^[0-9a-f]{64}$/.test(o.sha256))).toBe(true);
    }
    const reorder409 = await fetch(`${base}/cards/${board.cards.find((c) => c.card === "render")!.id}/reorder`, { method: "POST", headers: { ...STUDIO_CLIENT_HEADERS, "content-type": "application/json" }, body: "{}" });
    expect(reorder409.status).toBe(409);
    const seg400 = await fetch(`${base}/cards/${board.cards.find((c) => c.card === "captions")!.id}/reorder`, { method: "POST", headers: { ...STUDIO_CLIENT_HEADERS, "content-type": "application/json" }, body: JSON.stringify({ segments: [1] }) });
    expect(seg400.status).toBe(400);
    const cands = await json<{ candidates: unknown[] }>(await fetch(`${base}/videos/${video.id}/candidates?slot=meta.title`));
    expect(check("CandidateList", cands)).toBeNull();
    expect(cands.candidates).toHaveLength(2);
    const settings = await json<Record<string, unknown>>(await fetch(`${base}/settings`));
    expect(check("Settings", settings)).toBeNull();
    expect(settings.transcribe_language).toBeDefined();

    stream.stop();
    const types = new Set(stream.events.map((e) => e.type));
    for (const t of ["card.state", "attempt.usage", "gate.state", "draft.timer"]) expect(types.has(t as SseEvent["type"]), t).toBe(true);
    for (const e of stream.events) expect(check("SseEvent", e), `${e.type}`).toBeNull();
    const seqs = stream.events.map((e) => e.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
  });

  it("AC19 over HTTP: GETs do not reset the draft timer; the gate opens by itself; nothing uploads before", async () => {
    const f = fixture();
    const { base, rt } = await boot({ ...f.env, STUDIO_DRAFT_GATE_MS: "1500" });
    const created = await fetch(`${base}/videos`, { method: "POST", headers: { ...STUDIO_CLIENT_HEADERS, "content-type": "application/json" }, body: JSON.stringify(order(f.source)) });
    expect(created.status).toBe(200);
    const video = await json<Video>(created);
    await waitFor("counting", async () => (await json<{ state: string }>(await fetch(`${base}/videos/${video.id}/draft-gate`))).state === "counting");
    const first = await json<{ started_at: string }>(await fetch(`${base}/videos/${video.id}/draft-gate`));
    for (let i = 0; i < 5; i++) {
      await fetch(`${base}/videos/${video.id}`);
      await fetch(`${base}/videos/${video.id}/cards`);
      await fetch(`${base}/videos/${video.id}/selections`);
      await new Promise((r) => setTimeout(r, 40));
    }
    expect((await json<{ started_at: string }>(await fetch(`${base}/videos/${video.id}/draft-gate`))).started_at).toBe(first.started_at);
    expect((rt.port as unknown as { count(op: string): number }).count("videos.insert")).toBe(0);
    // Owner write activity restarts it.
    const put = await fetch(`${base}/videos/${video.id}/selections`, { method: "PUT", headers: { ...STUDIO_CLIENT_HEADERS, "content-type": "application/json" }, body: JSON.stringify({ selections: [{ slot: "meta.title", value: "mt_2" }] }) });
    expect(put.status).toBe(200);
    await waitFor("gate open", async () => (await json<{ state: string; opened_by: string }>(await fetch(`${base}/videos/${video.id}/draft-gate`))).state === "open", 10_000);
    expect((await json<{ opened_by: string }>(await fetch(`${base}/videos/${video.id}/draft-gate`))).opened_by).toBe("timer");
  });

  it("has no auth: requests without any header are served (C7, principle 5)", async () => {
    const f = fixture();
    const { base } = await boot(f.env);
    const res = await fetch(`${base}/videos`);
    expect(res.status).toBe(200);
    expect((await fetch(`${base}/login`)).status).toBe(404);
  });
});

/** A raw HTTP request (fetch cannot set Host). */
function raw(base: string, method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; body: string }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: url.hostname, port: Number(url.port), method, path, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("local guard (DNS rebinding, cross-site writes)", () => {
  it("refuses a Host other than the loopback names with this port", async () => {
    const f = fixture();
    const { base } = await boot(f.env);
    const port = new URL(base).port;
    expect((await raw(base, "GET", "/videos", { host: `attacker.example:${port}` })).status).toBe(421);
    expect((await raw(base, "GET", "/videos", { host: "127.0.0.1:1" })).status).toBe(421);
    expect((await raw(base, "GET", "/videos", { host: "localhost" })).status).toBe(421);
    const rebound = await raw(base, "POST", "/blockers/blk_x/decision", { host: `attacker.example:${port}`, "x-studio-client": "web", "content-type": "application/json" }, '{"decision":"yes"}');
    expect(rebound.status).toBe(421);
    expect(JSON.parse(rebound.body)).toMatchObject({ error: { code: "bad_host" } });
    expect((await raw(base, "GET", "/videos", { host: `127.0.0.1:${port}` })).status).toBe(200);
    expect((await raw(base, "GET", "/videos", { host: `localhost:${port}` })).status).toBe(200);
  });

  it("refuses a write without the studio client header or the server's own Origin; the web UI's proxied request passes", async () => {
    const f = fixture();
    const { base } = await boot(f.env);
    const port = new URL(base).port;
    const host = `127.0.0.1:${port}`;
    const json = { host, "content-type": "application/json" };
    for (const [method, path, body] of [
      ["POST", "/blockers/blk_x/decision", '{"decision":"yes"}'],
      ["POST", "/videos/vid_x/approval", "{}"],
      ["POST", "/videos", JSON.stringify(order(f.source))],
      ["PUT", "/settings", "{}"],
    ] as const) {
      const bare = await raw(base, method, path, json, body);
      expect(bare.status, `${method} ${path}`).toBe(403);
      expect(JSON.parse(bare.body)).toMatchObject({ error: { code: "cross_origin" } });
      expect((await raw(base, method, path, { ...json, origin: "http://attacker.example" }, body)).status, `${method} ${path} foreign origin`).toBe(403);
      expect((await raw(base, method, path, { ...json, "x-studio-client": "other" }, body)).status, `${method} ${path} wrong client`).toBe(403);
    }
    // The web UI through the vite proxy (changeOrigin): loopback Host, the dev server's Origin, the client header.
    const web = await raw(base, "POST", "/blockers/blk_x/decision", { ...json, origin: "http://127.0.0.1:5173", "x-studio-client": "web" }, '{"decision":"yes"}');
    expect(web.status).toBe(404);
    expect(JSON.parse(web.body)).toMatchObject({ error: { code: "blocker_not_found" } });
    // The server's own Origin is enough without the header.
    const same = await raw(base, "POST", "/videos", { ...json, origin: `http://${host}` }, JSON.stringify({ source_path: "" }));
    expect(same.status).toBe(400);
  });
});

describe("card steering is test-only", () => {
  it("the server's RuntimeOptions take no card wrapper; a steered runtime is refused without the fake YouTube, before the database is opened", async () => {
    const f = fixture();
    const env = { STUDIO_DB: join(f.root, "steered.db"), STUDIO_DATA_ROOT: f.root };
    const wrap: CardWrapper = (_name, runner) => runner;
    await expect(createSteeredRuntime({ env }, { wrapCard: wrap })).rejects.toThrow(/only against the fake YouTube replayer/);
    expect(existsSync(env.STUDIO_DB)).toBe(false);
    // @ts-expect-error wrapCard is not a RuntimeOptions field.
    const opts: Parameters<typeof createRuntime>[0] = { env: f.env, wrapCard: wrap };
    expect(opts).toBeDefined();
    const rt = await createSteeredRuntime({ env: { ...env, STUDIO_YOUTUBE: "fake", STUDIO_TOOLS: "fixture" } }, { wrapCard: wrap });
    rt.db.close();
  });
});

describe("C5 restart recovery with a killed server process", () => {
  function start(env: NodeJS.ProcessEnv, port: number): ChildProcess {
    const child = spawn(process.execPath, [join(here, "..", "src", "main.ts")], {
      env: { ...process.env, ...env, STUDIO_PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr!.on("data", () => {});
    child.stdout!.on("data", () => {});
    cleanups.push(async () => {
      if (child.exitCode === null) child.kill("SIGKILL");
    });
    return child;
  }

  it("SIGKILL mid-run, restart, and the order still reaches awaiting_approval", async () => {
    const f = fixture();
    const port = 43000 + Math.floor(Math.random() * 2000);
    const base = `http://127.0.0.1:${port}`;
    const env = { ...f.env, STUDIO_FAKE_DELAY_MS: "300" };
    const first = start(env, port);
    await waitFor("server up", async () => (await fetch(`${base}/videos`)).ok);
    const created = await fetch(`${base}/videos`, { method: "POST", headers: { ...STUDIO_CLIENT_HEADERS, "content-type": "application/json" }, body: JSON.stringify(order(f.source)) });
    expect(created.status).toBe(200);
    const video = await json<Video>(created);
    await waitFor("cut running", async () => (await json<CardBoard>(await fetch(`${base}/videos/${video.id}/cards`))).cards.find((c) => c.card === "cut")!.state === "running");
    first.kill("SIGKILL");
    await new Promise<void>((r) => first.once("exit", () => r()));

    const second = start(env, port);
    await waitFor("server up again", async () => (await fetch(`${base}/videos`)).ok);
    await waitFor("review done", async () => (await json<CardBoard>(await fetch(`${base}/videos/${video.id}/cards`))).cards.find((c) => c.card === "review")!.state === "done", 45_000);
    await fetch(`${base}/videos/${video.id}/draft-gate`, { method: "POST", headers: { ...STUDIO_CLIENT_HEADERS, "content-type": "application/json" }, body: JSON.stringify({ action: "confirm" }) });
    await waitFor("awaiting_approval", async () => (await json<Video>(await fetch(`${base}/videos/${video.id}`))).status === "awaiting_approval", 45_000);
    const board = await json<CardBoard>(await fetch(`${base}/videos/${video.id}/cards`));
    expect(board.cards.find((c) => c.card === "cut")!.attempt).toBe(2);
    second.kill("SIGTERM");
  });
});
