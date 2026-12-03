// IC2 worker recording and answer cache (docs/briefs/ic2.md "Hard rules"): every adapter the engine picks is wrapped
// so each call is logged to worker-calls.jsonl (card, role, adapter, duration, usage; never the prompt) and a
// successful answer is cached under its input_sha256, so a rerun of `pnpm ic2` after a fix does not repeat a call
// whose inputs did not change.
//
// input_sha256 is the sha256 of the request as the worker sees it and of what runs it, made independent of one run:
// the adapter id, the model the adapter passes to its CLI, the CLI's `--version` output, the sandbox exactly as
// passed to the adapter, the output schema, the prompt and the brief text, with the run's data root and video ids
// replaced by placeholders and the random ids of the <<<DATA label id>>> markers (externalData) replaced by a fixed
// one. Card prompts carry their data inline and verify prompts carry the output sha256s, so equal keys mean equal
// inputs run the same way: a dropped model flag, a changed sandbox or a new CLI release misses the cache.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { cardManifest, type WorkerAdapter, type WorkerRunRequest, type WorkerRunResult } from "@studio/contracts";
import type { WorkerRegistry } from "@studio/engine";

const CARD_NAMES = new Set<string>(cardManifest.cards.map((c) => c.name));

export interface WorkerCallRecord {
  at: string;
  video_id: string | null;
  card: string | null;
  role: "work" | "verify" | "other";
  adapter: string;
  /** The model flag the adapter passes to its CLI (null: the CLI's default, or a fake adapter). */
  launch_model: string | null;
  cli_version: string | null;
  /** The model the answer reports. */
  model: string | null;
  input_sha256: string;
  cached: boolean;
  duration_ms: number;
  usage: WorkerRunResult["usage"] | null;
  rate_limited: boolean;
  error: string | null;
}

export interface RecordingOptions {
  /** Cache folder (kept across runs); null turns the cache off. */
  cacheDir: string | null;
  logFile: string;
  /** The run's data root; replaced by a placeholder in the cache key. */
  dataRoot: string;
  /** Called after every call (the runner stops the order past 60 calls). */
  onCall?: (rec: WorkerCallRecord) => void;
}

const VIDEO_ID_RE = /vid_[0-9A-HJKMNP-TV-Z]{26}/g;
const DATA_MARKER_RE = /<<<(END )?DATA ([a-z0-9][a-z0-9_-]{0,39}) [0-9a-f]{16}>>>/g;

export function normalise(text: string, dataRoot: string): string {
  return text.split(dataRoot).join("<DATA_ROOT>").replace(VIDEO_ID_RE, "<VIDEO>").replace(DATA_MARKER_RE, (_m, end: string | undefined, label: string) => `<<<${end ?? ""}DATA ${label} <ID>>>`);
}

/** The card of a request: the `card: <name>` prompt line, else the cards/<name> segment of its cwd. */
function cardOf(req: WorkerRunRequest): string | null {
  const marked = /^card:\s*([a-z]+)\s*$/m.exec(req.prompt)?.[1];
  if (marked && CARD_NAMES.has(marked)) return marked;
  const parts = req.cwd.split(sep);
  const i = parts.lastIndexOf("cards");
  return i >= 0 && CARD_NAMES.has(parts[i + 1] ?? "") ? parts[i + 1]! : null;
}

function roleOf(req: WorkerRunRequest): WorkerCallRecord["role"] {
  const props = req.outputSchema.properties as Record<string, { const?: unknown }> | undefined;
  if (req.outputSchema.title === "VerifyVerdict" || props?.schema?.const === "verify-verdict/1") return "verify";
  return cardOf(req) ? "work" : "other";
}

/** What runs a call: the model flag and the CLI release (both null for the fake and API adapters). */
export interface WorkerLaunch {
  model: string | null;
  cliVersion: string | null;
}

const versions = new Map<string, string>();
/** `<bin> --version`, once per binary; a CLI that cannot report its version fails the call. */
function cliVersion(bin: string): string {
  const hit = versions.get(bin);
  if (hit) return hit;
  const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 30_000 });
  const v = (r.stdout ?? "").trim();
  if (r.status !== 0 || !v) throw new Error(`${bin} --version failed (exit ${r.status ?? r.signal}); cannot key the answer cache`);
  versions.set(bin, v);
  return v;
}

/** The launch of a CLI adapter (ClaudeCliAdapter/CodexCliAdapter.launch()); fakes have none. */
export function launchOf(adapter: WorkerAdapter): WorkerLaunch {
  const launch = (adapter as { launch?: () => { model: string | null; bin: string } }).launch?.();
  return launch ? { model: launch.model, cliVersion: cliVersion(launch.bin) } : { model: null, cliVersion: null };
}

export function inputSha256(adapterId: string, req: WorkerRunRequest, dataRoot: string, launch: WorkerLaunch): string {
  let brief = "";
  try {
    brief = readFileSync(req.briefPath, "utf8");
  } catch {
    brief = "";
  }
  const key = JSON.stringify({
    adapter: adapterId,
    model: launch.model,
    cli_version: launch.cliVersion,
    sandbox: JSON.parse(normalise(JSON.stringify(req.sandbox), dataRoot)) as unknown,
    schema: req.outputSchema,
    prompt: normalise(req.prompt, dataRoot),
    brief: normalise(brief, dataRoot),
  });
  return createHash("sha256").update(key).digest("hex");
}

export function recordingAdapter(inner: WorkerAdapter, opts: RecordingOptions): WorkerAdapter {
  if (opts.cacheDir) mkdirSync(opts.cacheDir, { recursive: true });
  return {
    id: inner.id,
    capabilities: inner.capabilities,
    async run(req: WorkerRunRequest & { signal: AbortSignal }): Promise<WorkerRunResult> {
      const launch = launchOf(inner);
      const sha = inputSha256(inner.id, req, opts.dataRoot, launch);
      const cacheFile = opts.cacheDir ? join(opts.cacheDir, `${sha}.json`) : null;
      const base = { at: new Date().toISOString(), video_id: req.cwd.match(VIDEO_ID_RE)?.[0] ?? null, card: cardOf(req), role: roleOf(req), adapter: inner.id, launch_model: launch.model, cli_version: launch.cliVersion, input_sha256: sha };
      const write = (rec: WorkerCallRecord) => {
        appendFileSync(opts.logFile, `${JSON.stringify(rec)}\n`);
        opts.onCall?.(rec);
      };
      if (cacheFile && existsSync(cacheFile)) {
        const cached = JSON.parse(readFileSync(cacheFile, "utf8")) as WorkerRunResult;
        write({ ...base, model: cached.usage.model ?? null, cached: true, duration_ms: 0, usage: cached.usage, rate_limited: false, error: null });
        return structuredClone(cached);
      }
      const t0 = Date.now();
      try {
        const res = await inner.run(req);
        const limited = res.rateLimit !== undefined && res.rateLimit.status !== "allowed";
        write({ ...base, model: res.usage.model ?? null, cached: false, duration_ms: Date.now() - t0, usage: res.usage, rate_limited: limited, error: null });
        // Only real answers are cached: a fake adapter's scripted answers depend on call order, not on the input.
        if (cacheFile && !limited && inner.id !== "fake" && !inner.id.startsWith("api-")) writeFileSync(cacheFile, JSON.stringify({ output: res.output, usage: res.usage }));
        return res;
      } catch (err) {
        write({ ...base, model: null, cached: false, duration_ms: Date.now() - t0, usage: null, rate_limited: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 300) });
        throw err;
      }
    },
  };
}

/** Wraps every adapter of a registry once (the engine looks adapters up per call). */
export function recordingRegistry(inner: WorkerRegistry, opts: RecordingOptions): WorkerRegistry {
  const wrapped = new Map<string, WorkerAdapter>();
  return (id) => {
    const hit = wrapped.get(id);
    if (hit) return hit;
    const a = inner(id);
    if (!a) return undefined;
    const w = recordingAdapter(a, opts);
    wrapped.set(id, w);
    return w;
  };
}
