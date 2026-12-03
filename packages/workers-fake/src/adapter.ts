// C3 WorkerAdapter id "fake" (W0b): returns fixed response files from contracts/fixtures/workers/responses,
// chosen by a fake-worker-script/1 file (contracts/fixtures/workers/scripts). Used by the stub card unit tests
// and by IC1. It enforces the same request rules as the real adapters (strict-mode outputSchema, mandatory
// denyRead, network none, read roots disjoint from the write root) so the engine is tested against them.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";
import { cardManifest, HOME_DENY_READ, missingDenyRead, strictModeViolations, SYSTEM_DENY_READ } from "@studio/contracts";
import type { CardName, WorkerAdapter, WorkerCapabilities, WorkerRunRequest, WorkerRunResult } from "@studio/contracts";
import { fixturesDir } from "./fixtures.ts";
import { assertValid } from "./schemas.ts";

export const WORKERS_FIXTURES = join(fixturesDir, "workers");
/** Selects the fake-worker-script/1 when the adapter is built without one (e.g. by the engine in IC1). */
export const SCRIPT_ENV = "STUDIO_FAKE_WORKER_SCRIPT";
/** A fake-worker-script/1 in a video folder that replaces the adapter's script for that video's calls. */
export const VIDEO_SCRIPT_FILE = "fake-worker-script.json";

/**
 * fake-worker-script/1. For each call the adapter finds the card (prompt line `card: <name>`, else a cwd path
 * segment equal to a card name) and the kind (verify when the outputSchema is verify-verdict/1, else work). The
 * n-th call of that card and kind uses steps[n]; the last step repeats. Steps are response file names relative to
 * contracts/fixtures/workers/responses; `{card}` is replaced by the card name.
 *
 * A video folder (the folder of the request's briefPath, video-brief.md) may hold its own `fake-worker-script.json`
 * (VIDEO_SCRIPT_FILE): its calls then follow that script, counted per video, instead of the adapter's. This is how
 * one run gives different answers to different videos (IC1 scenarios C and D).
 *
 * `when_prompt` answers a work call whose prompt contains `contains` (first match wins) with `work` instead of
 * the next step; the call still counts as a step. This is how a re-order note changes a card's answer (cards put
 * the owner's note in the prompt), e.g. IC1's "owner correction" re-orders.
 */
export interface FakeWorkerScript {
  schema: "fake-worker-script/1";
  description: string;
  defaults: { work: string; verify: string };
  cards: Partial<Record<CardName, { work?: string[]; verify?: string[]; when_prompt?: { contains: string; work: string }[] }>>;
}

export type FakeCallKind = "work" | "verify";

export interface FakeCall {
  card: CardName;
  kind: FakeCallKind;
  /** 0-based index among calls of the same card and kind. */
  index: number;
  response: string;
  rateLimited: boolean;
}

export interface FakeWorkerOptions {
  /** Adapter id; default "fake". A second id lets the fake be the work and the verify adapter at once (4.5 rule 2). */
  id?: "fake" | `api-${string}`;
  /** Script name in contracts/fixtures/workers/scripts (without .json), or a script object. Default: $STUDIO_FAKE_WORKER_SCRIPT, else "default". */
  script?: string | FakeWorkerScript;
  /** settings.data_root; when set the adapter checks denyRead with missingDenyRead (C3, S7). */
  dataRoot?: string;
  /** Appends one JSON line per call. */
  logFile?: string;
}

const CARD_NAMES = new Set<string>(cardManifest.cards.map((c) => c.name));

function readScript(file: string, name: string): FakeWorkerScript {
  const script = JSON.parse(readFileSync(file, "utf8")) as FakeWorkerScript;
  if (script.schema !== "fake-worker-script/1") throw new Error(`fake worker script ${name}: expected schema fake-worker-script/1`);
  return script;
}

export function loadScript(name: string): FakeWorkerScript {
  return readScript(join(WORKERS_FIXTURES, "scripts", `${name}.json`), name);
}

/** The video folder of a card request: the directory that holds the cwd's `cards/<card>`. */
/** The video folder of a request: the engine writes the brief at <video folder>/video-brief.md. */
const videoDirOf = (briefPath: string): string => dirname(briefPath);

const within = (p: string, root: string): boolean => {
  const r = relative(root, p);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
};

export function isVerifyRequest(outputSchema: Record<string, unknown>): boolean {
  const props = outputSchema.properties as Record<string, { const?: unknown }> | undefined;
  return outputSchema.title === "VerifyVerdict" || props?.schema?.const === "verify-verdict/1";
}

export function cardOfRequest(req: Pick<WorkerRunRequest, "prompt" | "cwd">): CardName {
  const marked = /^card:\s*([a-z]+)\s*$/m.exec(req.prompt)?.[1];
  if (marked && CARD_NAMES.has(marked)) return marked as CardName;
  const fromCwd = req.cwd.split(/[\\/]/).reverse().find((seg) => CARD_NAMES.has(seg));
  if (fromCwd) return fromCwd as CardName;
  throw new Error("fake worker: cannot tell the card; start the prompt with a `card: <name>` line or run in a cards/<name> cwd");
}

/** Without a dataRoot the fake checks the data_root-independent entries of mandatoryDenyRead. */
const FIXED_DENY: readonly string[] = [...HOME_DENY_READ, ...SYSTEM_DENY_READ];

export class FakeWorkerAdapter implements WorkerAdapter {
  readonly id: "fake" | `api-${string}`;
  readonly capabilities: WorkerCapabilities = { structuredOutput: true, images: false, sandbox: true, webSearch: false };
  readonly calls: FakeCall[] = [];
  readonly script: FakeWorkerScript;
  private readonly counters = new Map<string, number>();
  private readonly ajv = new Ajv2020({ strict: false, allErrors: true });
  private readonly compiled = new Map<string, ValidateFunction>();
  private readonly opts: FakeWorkerOptions;

  constructor(opts: FakeWorkerOptions = {}) {
    this.opts = opts;
    this.id = opts.id ?? "fake";
    this.script = typeof opts.script === "object" ? opts.script : loadScript(opts.script ?? process.env[SCRIPT_ENV] ?? "default");
  }

  async run(req: WorkerRunRequest & { signal: AbortSignal }): Promise<WorkerRunResult> {
    if (req.signal.aborted) throw new DOMException("fake worker aborted", "AbortError");
    const violations = strictModeViolations(req.outputSchema);
    if (violations.length > 0) throw new Error(`fake worker: outputSchema is not OpenAI strict-mode compatible: ${violations.join("; ")}`);
    if (req.sandbox.network !== "none") throw new Error("fake worker: sandbox.network must be none");
    const missing = this.opts.dataRoot
      ? missingDenyRead(req.sandbox, this.opts.dataRoot)
      : [...FIXED_DENY.filter((p) => !req.sandbox.denyRead.includes(p)), ...["/secrets", "/chrome-profile"].filter((s) => !req.sandbox.denyRead.some((p) => p.replace(/\/+$/, "").endsWith(s)))];
    if (missing.length > 0) throw new Error(`fake worker: sandbox.denyRead is missing ${missing.join(", ")}`);
    // The real adapters refuse a read root that overlaps the write root (@studio/workers checkRequest); so does the fake.
    const overlap = req.sandbox.readRoots.filter((r) => within(r, req.sandbox.writeRoot) || within(req.sandbox.writeRoot, r));
    if (overlap.length > 0) throw new Error(`fake worker: readRoot ${overlap.join(", ")} overlaps writeRoot ${req.sandbox.writeRoot}`);

    const card = cardOfRequest(req);
    const kind: FakeCallKind = isVerifyRequest(req.outputSchema) ? "verify" : "work";
    const videoDir = videoDirOf(req.briefPath);
    const videoScript = existsSync(join(videoDir, VIDEO_SCRIPT_FILE)) ? readScript(join(videoDir, VIDEO_SCRIPT_FILE), join(videoDir, VIDEO_SCRIPT_FILE)) : null;
    const script = videoScript ?? this.script;
    const key = `${videoScript ? `${videoDir}|` : ""}${card}:${kind}`;
    const index = this.counters.get(key) ?? 0;
    this.counters.set(key, index + 1);
    const entry = script.cards[card];
    const steps = entry?.[kind] ?? [script.defaults[kind]];
    const matched = kind === "work" ? entry?.when_prompt?.find((w) => req.prompt.includes(w.contains)) : undefined;
    const response = (matched?.work ?? steps[Math.min(index, steps.length - 1)]!).replace("{card}", card);
    const result = JSON.parse(readFileSync(join(WORKERS_FIXTURES, "responses", response), "utf8")) as WorkerRunResult;
    assertValid("WorkerRunResult", result, `fake worker response ${response}`);
    const rateLimited = result.rateLimit !== undefined && result.rateLimit.status !== "allowed";
    if (!rateLimited) {
      const validate = this.validatorFor(req.outputSchema);
      if (!validate(result.output)) throw new Error(`fake worker response ${response} does not match the requested outputSchema: ${JSON.stringify(validate.errors)}`);
    }
    const call: FakeCall = { card, kind, index, response, rateLimited };
    this.calls.push(call);
    if (this.opts.logFile) appendFileSync(this.opts.logFile, `${JSON.stringify(call)}\n`);
    return structuredClone(result);
  }

  /** Calls of one card (and kind). */
  callsOf(card: CardName, kind?: FakeCallKind): FakeCall[] {
    return this.calls.filter((c) => c.card === card && (kind === undefined || c.kind === kind));
  }

  private validatorFor(schema: Record<string, unknown>): ValidateFunction {
    const key = JSON.stringify(schema);
    let v = this.compiled.get(key);
    if (!v) {
      const { $id: _id, $schema: _s, ...rest } = schema;
      v = this.ajv.compile(rest);
      this.compiled.set(key, v);
    }
    return v;
  }
}
