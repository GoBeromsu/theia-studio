// `pnpm ic3` runner robustness: the wait for awaiting_approval against a fake server that answers 500 a few times or
// throws, the fatal handlers (unhandled rejection, uncaught exception, SIGINT), the after-snapshot retry for an
// upload the playlist does not list yet (fake time), and the report that never carries the repo root or home folder.
// Also the request timeout against a server that never answers, the overall timeout inside a pass, and the end of the
// wait once the run is stopping (docs/briefs/ic3-runner-hardening.md points 2 and 4).
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChannelSnapshot, SnapshotReader, UploadEntry } from "../ic3/snapshot.ts";
import { takeAfterSnapshot } from "../ic3/snapshot.ts";
import { scrubPaths, writeReport, type Ic3Summary } from "../ic3/report.ts";
import { serverHttp } from "../ic3/http.ts";
import { backoffMs, installFatalHandlers, waitForApproval, type WaitDeps } from "../ic3/wait.ts";

const VIDEO = { id: "vid_1", status: "producing" };

/**
 * A fake server: `script` lists, per GET /videos/:id request, either a status to answer or an error to throw (a
 * non-2xx answer as the runner's http() reports it, or a network error). Cards and confirmations answer empty.
 */
function fakeServer(script: (string | Error)[]) {
  let clock = 0;
  const slept: number[] = [];
  const events: string[] = [];
  let i = 0;
  const deps: WaitDeps = {
    get: async <T>(path: string): Promise<T> => {
      if (path.endsWith("/cards")) return { cards: [] } as unknown as T;
      if (path.includes("/confirmations")) return { confirmations: [] } as unknown as T;
      const step = script[Math.min(i++, script.length - 1)]!;
      if (step instanceof Error) throw step;
      return { id: VIDEO.id, status: step } as unknown as T;
    },
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
    now: () => clock,
    event: (e) => void events.push(e),
    link: (p) => `http://web${p}`,
    timeoutMs: 3 * 3_600_000,
    maxFailures: 10,
  };
  return { deps, slept, events };
}

const http500 = () => new Error("GET /videos/vid_1 answered 500: {\"error\":\"internal\"}");

describe("waitForApproval tolerates failed poll passes", () => {
  it("keeps waiting through a few 500 answers with a backoff and reaches awaiting_approval", async () => {
    const s = fakeServer(["producing", http500(), http500(), http500(), "producing", "awaiting_approval"]);
    const r = await waitForApproval(VIDEO, 0, s.deps);
    expect(r).toMatchObject({ stopped: null, failures: 3, status: "awaiting_approval" });
    expect(r.reached?.status).toBe("awaiting_approval");
    expect(s.slept).toEqual([2000, 2000, 4000, 8000, 2000]);
    expect(s.events.filter((e) => e.startsWith("poll failed"))).toEqual([
      "poll failed 1/10 (GET /videos/vid_1 answered 500: {\"error\":\"internal\"}); retrying in 2 s",
      "poll failed 2/10 (GET /videos/vid_1 answered 500: {\"error\":\"internal\"}); retrying in 4 s",
      "poll failed 3/10 (GET /videos/vid_1 answered 500: {\"error\":\"internal\"}); retrying in 8 s",
    ]);
    expect(s.events).toContain("poll recovered after 3 failure(s)");
  });

  it("stops after N consecutive failures of a server that keeps throwing, with the reason", async () => {
    const s = fakeServer(["producing", new TypeError("fetch failed")]);
    const r = await waitForApproval(VIDEO, 0, { ...s.deps, maxFailures: 4 });
    expect(r).toMatchObject({ reached: null, failures: 4, stopped: "4 consecutive poll failures (last: fetch failed)" });
    expect(s.slept).toEqual([2000, 2000, 4000, 8000]);
  });

  it("resets the count after a good pass, so scattered failures never stop the run", async () => {
    const s = fakeServer(["producing", http500(), "producing", http500(), "producing", http500(), "awaiting_approval"]);
    const r = await waitForApproval(VIDEO, 0, { ...s.deps, maxFailures: 2 });
    expect(r).toMatchObject({ stopped: null, failures: 3 });
  });

  it("still times out", async () => {
    const s = fakeServer(["producing"]);
    const r = await waitForApproval(VIDEO, 0, { ...s.deps, timeoutMs: 10_000 });
    expect(r.stopped).toBe("timed out after 0 min waiting for awaiting_approval (video producing)");
  });

  it("backs off exponentially up to the ceiling", () => {
    expect([1, 2, 3, 6, 7, 12].map((n) => backoffMs(n, 2000, 60_000))).toEqual([2000, 4000, 8000, 60_000, 60_000, 60_000]);
  });
});

describe("request timeout and the overall timeout inside a pass", () => {
  it("a server that never answers: every request times out and counts as a failed poll pass", async () => {
    const sockets = new Set<Socket>();
    let requests = 0;
    const server = createServer(() => void requests++);
    server.on("connection", (s) => void sockets.add(s));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const http = serverHttp(() => base, { timeoutMs: 100 });
      const events: string[] = [];
      const started = Date.now();
      const r = await waitForApproval(VIDEO, started, {
        get: (p) => http("GET", p),
        sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
        now: Date.now,
        event: (e) => void events.push(e),
        link: (p) => p,
        timeoutMs: 60_000,
        maxFailures: 3,
        pollMs: 10,
      });
      expect(r).toMatchObject({ reached: null, failures: 3, stopped: "3 consecutive poll failures (last: GET /videos/vid_1 got no answer within 0.1 s)" });
      expect(requests).toBe(3);
      expect(events[0]).toBe("poll failed 1/3 (GET /videos/vid_1 got no answer within 0.1 s); retrying in 0 s");
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      for (const s of sockets) s.destroy();
      server.close();
    }
  });

  it("a request aborted by the stop signal is not reported as a timeout", async () => {
    const stop = new AbortController();
    stop.abort(new Error("interrupted (SIGINT)"));
    const http = serverHttp(() => "http://127.0.0.1:9", { timeoutMs: 10_000, signal: stop.signal });
    await expect(http("GET", "/videos/vid_1")).rejects.toThrow("interrupted (SIGINT)");
  });

  it("the overall timeout ends a pass before its next request", async () => {
    let clock = 0;
    const paths: string[] = [];
    const events: string[] = [];
    const r = await waitForApproval(VIDEO, 0, {
      get: async <T>(p: string): Promise<T> => {
        paths.push(p);
        clock += 20_000; // a slow answer that crosses the deadline
        return { id: VIDEO.id, status: "producing" } as unknown as T;
      },
      sleep: async () => {},
      now: () => clock,
      event: (e) => void events.push(e),
      link: (p) => p,
      timeoutMs: 10_000,
      maxFailures: 10,
    });
    expect(paths).toEqual(["/videos/vid_1"]);
    expect(r).toMatchObject({ reached: null, failures: 0, stopped: "timed out after 0 min waiting for awaiting_approval (video producing)" });
    expect(events).toContain("TIMEOUT: timed out after 0 min waiting for awaiting_approval (video producing)");
  });

  it("the overall timeout is checked after a failed request too", async () => {
    let clock = 0;
    const r = await waitForApproval(VIDEO, 0, {
      get: async () => {
        clock += 20_000;
        throw new Error("GET /videos/vid_1 got no answer within 30 s");
      },
      sleep: async () => {},
      now: () => clock,
      event: () => {},
      link: (p) => p,
      timeoutMs: 10_000,
      maxFailures: 10,
    });
    expect(r).toMatchObject({ failures: 1, stopped: "timed out after 0 min waiting for awaiting_approval (video producing)" });
  });
});

describe("the wait ends when the run stops", () => {
  it("an abort during a pass stops it before the next request, without counting a failure", async () => {
    const stop = new AbortController();
    const paths: string[] = [];
    const events: string[] = [];
    const s = fakeServer(["producing"]);
    const r = await waitForApproval(VIDEO, 0, {
      ...s.deps,
      event: (e) => void events.push(e),
      get: async <T>(p: string): Promise<T> => {
        paths.push(p);
        stop.abort(new Error("unhandled rejection: boom"));
        return s.deps.get<T>(p);
      },
      signal: stop.signal,
    });
    expect(paths).toEqual(["/videos/vid_1"]);
    expect(r).toMatchObject({ reached: null, failures: 0, stopped: "wait ended: unhandled rejection: boom" });
    expect(events).toEqual(["wait ended: unhandled rejection: boom"]);
  });

  it("an abort during the pause between passes ends the wait at once", async () => {
    const stop = new AbortController();
    let gets = 0;
    const s = fakeServer(["producing"]);
    const waiting = waitForApproval(VIDEO, 0, {
      ...s.deps,
      get: <T>(p: string) => (gets++, s.deps.get<T>(p)),
      sleep: () => new Promise<void>(() => {}), // a pause that never ends on its own
      signal: stop.signal,
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(gets).toBe(3);
    stop.abort(new Error("interrupted (SIGINT)"));
    expect(await waiting).toMatchObject({ reached: null, stopped: "wait ended: interrupted (SIGINT)" });
    expect(gets).toBe(3);
  });

  it("a request failing because the server closed during the stop is not a poll failure", async () => {
    const stop = new AbortController();
    const s = fakeServer(["producing"]);
    const r = await waitForApproval(VIDEO, 0, {
      ...s.deps,
      get: async () => {
        stop.abort(new Error("interrupted (SIGINT)"));
        throw new TypeError("fetch failed");
      },
      signal: stop.signal,
    });
    expect(r).toMatchObject({ failures: 0, stopped: "wait ended: interrupted (SIGINT)" });
    expect(s.events.some((e) => e.startsWith("poll failed"))).toBe(false);
  });

  it("an already aborted signal makes no request", async () => {
    const stop = new AbortController();
    stop.abort(new Error("x"));
    let gets = 0;
    const s = fakeServer(["producing"]);
    const r = await waitForApproval(VIDEO, 0, { ...s.deps, get: <T>(p: string) => (gets++, s.deps.get<T>(p)), signal: stop.signal });
    expect(gets).toBe(0);
    expect(r.stopped).toBe("wait ended: x");
  });
});

describe("fatal handlers", () => {
  it("calls onFatal once with the reason for an unhandled rejection, an uncaught exception or SIGINT; later events go to onAgain", async () => {
    for (const [name, arg, reason] of [
      ["unhandledRejection", new Error("boom"), "unhandled rejection: boom"],
      ["uncaughtException", new Error("bad"), "uncaught exception: bad"],
      ["SIGINT", undefined, "interrupted (SIGINT)"],
    ] as const) {
      const target = new EventEmitter();
      const fatal: string[] = [];
      const again: string[] = [];
      const remove = installFatalHandlers(target, { onFatal: (r) => void fatal.push(r), onAgain: (r) => void again.push(r) });
      target.emit(name, arg);
      target.emit("SIGINT");
      await new Promise((r) => setTimeout(r, 0));
      expect(fatal).toEqual([reason]);
      expect(again).toEqual(["interrupted (SIGINT)"]);
      remove();
      expect(target.listenerCount("SIGINT")).toBe(0);
    }
  });

  it("reports an error thrown while stopping to onAgain", async () => {
    const target = new EventEmitter();
    const again: string[] = [];
    installFatalHandlers(target, { onFatal: async () => Promise.reject(new Error("snapshot failed")), onAgain: (r) => void again.push(r) });
    target.emit("unhandledRejection", new Error("x"));
    await new Promise((r) => setTimeout(r, 0));
    expect(again).toEqual(["while stopping: snapshot failed"]);
  });
});

describe("after snapshot retry", () => {
  const upload = (id: string): UploadEntry => ({ video_id: id, title: id, privacy: "private", published_at: null });
  const before: ChannelSnapshot = { schema: "ic3-channel-snapshot/1", taken_at: "t", source: "fake", channel: { title: "c", statistics: {}, status: null }, uploads: [upload("old")], videos: [] };
  /** A reader whose uploads playlist lists `id` only from the `listedFrom`-th read on. */
  function lagging(id: string, listedFrom: number) {
    let reads = 0;
    const asked: string[][] = [];
    const reader: SnapshotReader = {
      source: "fake",
      read: async (ids) => {
        asked.push(ids);
        reads++;
        return { channel: before.channel, uploads: reads >= listedFrom ? [upload("old"), upload(id)] : [upload("old")], videos: ids.map((v) => ({ video_id: v, privacy: "private", upload_status: null, publish_at: null })) };
      },
    };
    return { reader, asked };
  }

  it("retries while a done upload is missing from the uploads playlist, then succeeds", async () => {
    const { reader } = lagging("new1", 3);
    const slept: number[] = [];
    const r = await takeAfterSnapshot(reader, { before, videoIds: ["new1"], expected: ["new1"], sleep: async (ms) => void slept.push(ms) });
    expect(r.attempts).toBe(3);
    expect(r.missing).toEqual([]);
    expect(slept).toEqual([30_000, 30_000]);
  });

  it("gives up after 6 retries 30 s apart and reports the id as missing", async () => {
    const { reader } = lagging("new1", 100);
    const slept: number[] = [];
    const retries: number[] = [];
    const r = await takeAfterSnapshot(reader, { before, videoIds: ["new1"], expected: ["new1"], sleep: async (ms) => void slept.push(ms), onRetry: (_, n) => void retries.push(n) });
    expect(r).toMatchObject({ attempts: 7, missing: ["new1"] });
    expect(slept).toEqual(Array(6).fill(30_000));
    expect(retries).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("reads videos.list status for an added upload no row names", async () => {
    const { reader, asked } = lagging("ghost", 1);
    const r = await takeAfterSnapshot(reader, { before, videoIds: [], expected: [], sleep: async () => {} });
    expect(asked).toEqual([[], ["ghost"]]);
    expect(r.snapshot.videos.map((v) => v.video_id)).toEqual(["ghost"]);
  });
});

describe("report scrubbing", () => {
  const home = "/Users/owner";
  const repoRoot = "/Users/owner/orca/repo";
  const summary = (): Ic3Summary => ({
    schema: "ic3-summary/1",
    mode: "real",
    commit: "abc",
    started_at: "2026-11-14T00:00:00Z",
    command: "pnpm ic3 --lang en",
    lang: "en",
    exit_code: 1,
    preflight: [{ check: "recording", status: "FAIL", detail: `ffprobe could not read ${home}/Movies/rec.mov` }],
    source: null,
    video_id: null,
    web_link: null,
    settings: { data_root: `${repoRoot}/artifacts/ic3/run/data` },
    timeline: [{ t_s: 1, event: `server error: {"path":"${home}/Library/x"}` }],
    checks: [{ ac: "AC8", status: "FAIL", proof: `ENOENT ${repoRoot}/artifacts/ic3/run/studio.db` }],
    metrics: null,
    snapshots: null,
    stopped: `unhandled rejection: EACCES: permission denied, open '${home}/.config/secret.json'`,
  });

  it("a home path or the repo root in an error never reaches summary.json or docs/IC3.md", () => {
    const dir = mkdtempSync(join(tmpdir(), "ic3-report-"));
    const files = { summaryFile: join(dir, "artifacts", "summary.json"), mdFile: join(dir, "IC3.md") };
    writeReport(summary(), { repoRoot, home, ...files });
    for (const f of [files.summaryFile, files.mdFile]) {
      const text = readFileSync(f, "utf8");
      expect(text).not.toContain(home);
      expect(text).toContain("~/.config/secret.json");
      expect(text).toContain("<repo>/artifacts/ic3/run/studio.db");
    }
  });

  it("scrubPaths walks every string, nested", () => {
    expect(scrubPaths({ a: [`${home}/x`, { b: `see ${repoRoot}/y` }], n: 1 }, { repoRoot, home })).toEqual({ a: ["~/x", { b: "see <repo>/y" }], n: 1 });
  });
});
