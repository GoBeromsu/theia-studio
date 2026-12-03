// Shared runtime kit of the six WS4a production cards (preflight, cut, transcript, audio, assemble, render).
// It lives in cards/preflight/ because WS4a owns only those six folders; the other five cards import it as
// ../preflight/ws4a-kit.ts. Like a card, it imports only @studio/contracts and node builtins (AC17).
//
// What it gives a card: canonical output files and C11 role checks (C1), defaults_taken with reasons (AC6),
// worker calls through ctx.callWorker with an OpenAI strict-mode schema that fails closed (C3, change 001) and a
// validated answer, C9 tool calls with exit 0/2/1 handling, and the shared machine-check rows.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { cardSpec, strictModeViolations } from "@studio/contracts";
import type {
  CardContext,
  CardName,
  CardOutput,
  CheckRow,
  DefaultKey,
  DefaultTaken,
  FileRef,
  HardBlocker,
  MachineChecks,
  OrderSettings,
  OutputFile,
  Role,
  Severity,
  ToolCallResult,
  ToolDone,
  ToolIO,
  ToolLoudnessMeasureOut,
  ToolName,
} from "@studio/contracts";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";

/** AC24: integrated loudness within this many LU of the order target. */
export const LUFS_TOLERANCE = 1;
/** AC24: true peak at or below this level (YU/references/finish-standard.md:49). */
export const TRUE_PEAK_LIMIT_DBTP = -1;
/** AC24 default loudness target when neither the order nor an owner default sets one. */
export const DEFAULT_LOUDNESS_TARGET_LUFS = -14;
/** A rendered file may differ from audio.master by at most this much (AAC encode in render, C9). */
export const RENDER_LOUDNESS_MATCH_LU = 0.5;
/**
 * How far a rendered duration may be from edl.resolved at `fps`: one frame plus 50 ms, the render tool's own rule
 * (tools/media render.py: int(1000 / fps) + 50); the encoder rounds every range to whole frames.
 */
export function renderDurationToleranceMs(fps: number): number {
  if (!(fps > 0) || !Number.isFinite(fps)) throw new Error(`render tolerance needs a positive frame rate, got ${fps}`);
  return Math.trunc(1000 / fps) + 50;
}

/** Measured frame rate of a render tool report: its frame count over its duration. */
export function renderReportFps(report: { frame_count: number; duration_ms: number }): number {
  return (report.frame_count * 1000) / report.duration_ms;
}

/** Tolerance of a render report's duration against edl.resolved, from the report's measured fps. */
export function renderReportToleranceMs(report: { frame_count: number; duration_ms: number }): number {
  return renderDurationToleranceMs(renderReportFps(report));
}
/** Width of the assemble proxy (C11: proxy 960px; C9 render mode proxy). */
export const PROXY_WIDTH = 960;

export const MACHINE_CHECKS_FILE = "checks.json";
const TOOL_CHECKS_FILE = "tool-checks.json";

/** A JSON Schema a card hands to a worker; it must pass strictModeViolations (C3). */
export type WorkerSchema = Record<string, unknown> & { title: string; type: "object" };

export function row(id: string, pass: boolean, severity: Severity, detail: string, evidence: string | null = null): CheckRow {
  return { id, pass, severity, detail, evidence };
}

/** One attempt of a card: output role files, defaults taken, tool rows and worker calls, then card-output/1. */
export class CardRun {
  readonly ctx: CardContext;
  readonly outputs: OutputFile[] = [];
  readonly defaults: DefaultTaken[] = [];
  private readonly toolRows: CheckRow[] = [];
  private calls = 0;

  constructor(ctx: CardContext) {
    this.ctx = ctx;
  }

  get card(): CardName {
    return this.ctx.card;
  }

  /** Data-dir relative path inside this card's folder. */
  rel(file: string): string {
    return `cards/${this.card}/${file}`;
  }

  abs(rel: string): string {
    return join(this.ctx.dataDir, rel);
  }

  relOf(absPath: string): string {
    return relative(this.ctx.dataDir, absPath).split("\\").join("/");
  }

  /** Writes `value` in C1 canonical serialization; returns its data-dir relative FileRef. */
  async writeJson(rel: string, value: unknown): Promise<FileRef> {
    const text = canonicalJson(value);
    const path = this.abs(rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
    return { path: rel, sha256: sha256Hex(text) };
  }

  /** Writes an output role as canonical JSON at cards/<card>/<file>. */
  async emitJson(role: Role, file: string, value: unknown): Promise<OutputFile> {
    return this.emit(role, await this.writeJson(this.rel(file), value));
  }

  /** Registers a file a tool wrote (absolute path inside the data dir) as an output role. */
  async emitFile(role: Role, absPath: string): Promise<OutputFile> {
    return this.emit(role, { path: this.relOf(absPath), sha256: sha256Hex(await readFile(absPath)) });
  }

  private emit(role: Role, ref: FileRef): OutputFile {
    if (this.outputs.some((o) => o.role === role)) throw new Error(`${this.card}: role ${role} emitted twice`);
    const out: OutputFile = { role, path: ref.path, sha256: ref.sha256 };
    this.outputs.push(out);
    return out;
  }

  /** An input role as the engine resolved it (absolute path, sha256). */
  input(role: Role): { path: string; sha256: string } {
    return inputOf(this.ctx, role);
  }

  async inputJson<T>(role: Role): Promise<T> {
    return inputJson<T>(this.ctx, role);
  }

  /** The owner default for `key` if there is one, else `fallback`; either way recorded in defaults_taken (AC6, AC26). */
  takeDefault<T>(key: DefaultKey, fallback: T, reason: string): T {
    const taken = resolveDefault(this.ctx, key, fallback, reason);
    this.defaults.push(taken.entry);
    return taken.value;
  }

  /** An order setting; when the order lacks it, the owner default or `fallback`, recorded in defaults_taken. */
  orderSetting<K extends keyof OrderSettings>(field: K, key: DefaultKey, fallback: OrderSettings[K], reason: string): OrderSettings[K] {
    const taken = resolveOrderSetting(this.ctx, field, key, fallback, reason);
    if (taken.entry) this.defaults.push(taken.entry);
    return taken.value;
  }

  /**
   * One work call through ctx.callWorker (C8). The schema must be OpenAI strict-mode compatible (fails closed
   * before the call) and the answer must match it (fails closed after). The prompt starts with `card: <name>`.
   */
  async work<T>(prompt: string, schema: WorkerSchema): Promise<T> {
    const violations = strictModeViolations(schema);
    if (violations.length > 0) throw new Error(`${this.card}: worker schema ${schema.title} is not strict-mode compatible: ${violations.join("; ")}`);
    const res = await this.ctx.callWorker({ prompt: `card: ${this.card}\n${prompt}`, outputSchema: schema });
    this.calls += res.usage.calls;
    if (res.rateLimit && res.rateLimit.status !== "allowed") {
      throw new Error(`${this.card}: worker rate limited (${res.rateLimit.status}, resets ${String(res.rateLimit.resetsAt ?? null)})`);
    }
    const problems = schemaErrors(schema, res.output);
    if (problems.length > 0) throw new Error(`${this.card}: worker answer does not match ${schema.title}: ${problems.slice(0, 5).join("; ")}`);
    return res.output as T;
  }

  /**
   * Runs a C9 tool with out_dir cards/<card>/<subdir ?? tool>/. Exit 1 throws; exit 2 keeps the output and adds a
   * failed major row that machineChecks reports.
   */
  async tool<N extends ToolName>(name: N, input: Omit<ToolIO[N]["in"], "out_dir">, subdir: string = name): Promise<ToolIO[N]["out"]> {
    const res = await runTool(this.ctx, name, input, this.rel(subdir));
    if (res.exitCode === 1) throw new Error(`${this.card}: tool ${name} failed: ${res.error}`);
    if (res.exitCode === 2) this.toolRows.push(row(`tool.${name.replace(/-/g, "_")}`, false, "major", `${name} (${subdir}) exited 2: ${await toolFailures(this.ctx, this.rel(subdir))}`));
    return res.output;
  }

  /** card-output/1. Roles must equal the card's C11 outputs exactly. */
  async finish(hardBlockers: HardBlocker[] = []): Promise<CardOutput> {
    const spec = cardSpec(this.card);
    const order = spec.outputs.map((o) => o.role);
    const got = this.outputs.map((o) => o.role);
    if (got.length !== order.length || !order.every((r) => got.includes(r))) {
      throw new Error(`${this.card}: emitted roles [${got.join(", ")}] differ from C11 outputs [${order.join(", ")}]`);
    }
    await this.writeJson(this.rel(TOOL_CHECKS_FILE), this.toolRows);
    return {
      schema: "card-output/1",
      video_id: this.ctx.videoId,
      card: this.card,
      attempt: this.ctx.attempt,
      status: "passed",
      outputs: order.map((r) => this.outputs.find((o) => o.role === r)!),
      checks: { machine: this.rel(MACHINE_CHECKS_FILE), verdict: spec.verification.llm ? this.rel("verdict.json") : null },
      defaults_taken: this.defaults,
      hard_blockers: hardBlockers,
      usage: { calls: this.calls, wait_ms: 0 },
    };
  }
}

export function inputOf(ctx: CardContext, role: Role): { path: string; sha256: string } {
  const input = ctx.inputs[role];
  if (!input) throw new Error(`${ctx.card}: input role ${role} missing from CardContext.inputs`);
  return input;
}

export async function inputJson<T>(ctx: CardContext, role: Role): Promise<T> {
  return JSON.parse(await readFile(inputOf(ctx, role).path, "utf8")) as T;
}

export function outputOf(ctx: CardContext, out: CardOutput, role: Role): { path: string; sha256: string } {
  const file = out.outputs.find((o) => o.role === role);
  if (!file) throw new Error(`${ctx.card}: output role ${role} missing`);
  return { path: join(ctx.dataDir, file.path), sha256: file.sha256 };
}

export async function outputJson<T>(ctx: CardContext, out: CardOutput, role: Role): Promise<T> {
  return JSON.parse(await readFile(outputOf(ctx, out, role).path, "utf8")) as T;
}

/** Reads a side file of this card (data-dir relative cards/<card>/<file>). */
export async function sideJson<T>(ctx: CardContext, file: string): Promise<T> {
  return JSON.parse(await readFile(join(ctx.dataDir, "cards", ctx.card, file), "utf8")) as T;
}

function ownerDefaultReason(ctx: CardContext, key: DefaultKey): { value: unknown; reason: string } | null {
  const owner = ctx.ownerDefaults[key];
  if (!owner) return null;
  const from = owner.source_video_id ? `, from ${owner.source_video_id}` : "";
  return { value: owner.value, reason: `owner default (${owner.source}${from}): ${owner.rationale}` };
}

/** Pure form of CardRun.takeDefault, for machineChecks that must see the value run used. */
export function resolveDefault<T>(ctx: CardContext, key: DefaultKey, fallback: T, reason: string): { value: T; entry: DefaultTaken } {
  const owner = ownerDefaultReason(ctx, key);
  const value = (owner ? owner.value : fallback) as T;
  return { value, entry: { key, value: value as DefaultTaken["value"], reason: owner ? owner.reason : reason } };
}

/** Pure form of CardRun.orderSetting; `entry` is null when the order carries the field. */
export function resolveOrderSetting<K extends keyof OrderSettings>(
  ctx: CardContext,
  field: K,
  key: DefaultKey,
  fallback: OrderSettings[K],
  reason: string,
): { value: OrderSettings[K]; entry: DefaultTaken | null } {
  const order = ctx.orderSettings as Partial<OrderSettings>;
  if (order[field] !== undefined) return { value: order[field] as OrderSettings[K], entry: null };
  return resolveDefault(ctx, key, fallback, `order has no ${field}: ${reason}`);
}

/** The AC24 loudness target of this order (the same value in run and machineChecks). */
export function loudnessTarget(ctx: CardContext): { value: number; entry: DefaultTaken | null } {
  return resolveOrderSetting(ctx, "loudness_target_lufs", "audio.loudness_target_lufs", DEFAULT_LOUDNESS_TARGET_LUFS, "AC24 default -14 LUFS (YU/references/finish-standard.md:49)");
}

/** How many of a tool's failed check lines a row detail quotes; the rest are counted. */
export const TOOL_FAILURES_SHOWN = 5;

/** A tool's failed check lines for a row detail: the first TOOL_FAILURES_SHOWN, then a count of the rest. */
export function failureDetail(failures: readonly string[]): string {
  if (failures.length === 0) return "its own check failed (the tool listed no failure lines)";
  const shown = failures.slice(0, TOOL_FAILURES_SHOWN).join("; ");
  const rest = failures.length - TOOL_FAILURES_SHOWN;
  return rest > 0 ? `${shown}; and ${rest} more` : shown;
}

/** failureDetail of the tool-done/1 marker in <dataDir>/<outDirRel> (change 018: the marker carries the lines). */
export async function toolFailures(ctx: CardContext, outDirRel: string): Promise<string> {
  let done: ToolDone;
  try {
    done = JSON.parse(await readFile(join(ctx.dataDir, outDirRel, ".done"), "utf8")) as ToolDone;
  } catch {
    return "its own check failed (no tool-done/1 marker to read the failure lines from)";
  }
  return failureDetail(done.failures);
}

/** Runs a C9 tool with out_dir <dataDir>/<outDirRel>. */
export async function runTool<N extends ToolName>(ctx: CardContext, name: N, input: Omit<ToolIO[N]["in"], "out_dir">, outDirRel: string): Promise<ToolCallResult<ToolIO[N]["out"]>> {
  const outDir = join(ctx.dataDir, outDirRel);
  await mkdir(outDir, { recursive: true });
  return ctx.tools.run(name, { ...input, out_dir: outDir } as ToolIO[N]["in"], { signal: ctx.signal });
}

export type Measurement = { ok: true; m: ToolLoudnessMeasureOut } | { ok: false; detail: string };

/** EBU R128 measurement of an audio or video file (C9 loudness-measure); a failed run is a result, not a throw. */
export async function measureLoudness(ctx: CardContext, file: string, label: string): Promise<Measurement> {
  const outDirRel = `cards/${ctx.card}/checks/loudness-${label}`;
  const res = await runTool(ctx, "loudness-measure", { schema: "tool.loudness-measure.in/1", audio: file }, outDirRel);
  if (res.exitCode === 1) return { ok: false, detail: `loudness-measure failed on ${label}: ${res.error}` };
  if (res.exitCode === 2) return { ok: false, detail: `loudness-measure exited 2 on ${label}: ${await toolFailures(ctx, outDirRel)}` };
  return { ok: true, m: res.output };
}

/** Relative tolerance of an aspect ratio comparison (render rounds sizes to even pixels). */
export const ASPECT_TOLERANCE = 0.01;

export function aspectMatches(a: { width: number; height: number }, b: { width: number; height: number }): boolean {
  const ra = a.width / a.height;
  const rb = b.width / b.height;
  return Math.abs(ra - rb) / rb <= ASPECT_TOLERANCE;
}

/** The source recording's video size (C9 probe), or a reason it is unknown. */
export async function sourceSize(ctx: CardContext): Promise<{ ok: true; width: number; height: number } | { ok: false; detail: string }> {
  const res = await runTool(ctx, "probe", { schema: "tool.probe.in/1", source: inputOf(ctx, "source.recording").path }, `cards/${ctx.card}/checks/probe`);
  if (res.exitCode === 1) return { ok: false, detail: `probe of source.recording failed: ${res.error}` };
  if (!res.output.video) return { ok: false, detail: "source.recording has no video stream" };
  return { ok: true, width: res.output.video.width, height: res.output.video.height };
}

/** AC24 rows for one measured file: measurement present, integrated loudness in target, true peak at or below the limit. */
export function loudnessRows(prefix: string, label: string, measured: Measurement, targetLufs: number, evidence: string | null): CheckRow[] {
  if (!measured.ok) return [row(`${prefix}.loudness_measured`, false, "blocker", measured.detail, evidence)];
  const { integrated_lufs: lufs, true_peak_dbtp: tp } = measured.m;
  return [
    row(`${prefix}.loudness_measured`, true, "blocker", `${label} measured: ${lufs} LUFS, ${tp} dBTP, LRA ${measured.m.lra}`, evidence),
    row(`${prefix}.loudness`, Math.abs(lufs - targetLufs) <= LUFS_TOLERANCE, "blocker", `${label} ${lufs} LUFS vs target ${targetLufs} LUFS (±${LUFS_TOLERANCE} LU, AC24)`, evidence),
    row(`${prefix}.true_peak`, tp <= TRUE_PEAK_LIMIT_DBTP, "blocker", `${label} true peak ${tp} dBTP (limit ${TRUE_PEAK_LIMIT_DBTP} dBTP, AC24)`, evidence),
  ];
}

/**
 * Machine checks every WS4a card shares, then the card's own rows; writes machine-checks/1 to out.checks.machine.
 * Shared rows: roles equal C11 outputs, every output file matches its sha256, tool exit-2 rows from run.
 */
export async function cardMachineChecks(ctx: CardContext, out: CardOutput, own: () => Promise<CheckRow[]>): Promise<CheckRow[]> {
  const spec = cardSpec(ctx.card);
  const want = spec.outputs.map((o) => o.role).sort();
  const got = out.outputs.map((o) => o.role).sort();
  const rows: CheckRow[] = [row("card.roles", JSON.stringify(want) === JSON.stringify(got), "blocker", `roles ${got.join(", ")}; C11 wants ${want.join(", ")}`)];
  for (const [i, o] of out.outputs.entries()) {
    const path = join(ctx.dataDir, o.path);
    const ok = existsSync(path) && sha256Hex(await readFile(path)) === o.sha256;
    rows.push(row("card.sha256", ok, "blocker", `${o.role} at ${o.path} ${ok ? "matches" : "does not match"} its sha256`, `card-output#/outputs/${i}`));
  }
  const toolChecks = join(ctx.dataDir, "cards", ctx.card, TOOL_CHECKS_FILE);
  if (existsSync(toolChecks)) rows.push(...(JSON.parse(await readFile(toolChecks, "utf8")) as CheckRow[]));
  rows.push(...(await own()));
  const file: MachineChecks = { schema: "machine-checks/1", card: ctx.card, rows };
  const path = join(ctx.dataDir, out.checks.machine);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, canonicalJson(file));
  return rows;
}

/**
 * Data fence for prompts (4.5 rule 8): external text goes inside a labelled block and is data only. A line in
 * the data that could close the fence is neutralised.
 */
export function fence(label: string, data: string): string {
  const end = `<<<END ${label}>>>`;
  const safe = data.split(end).join(`<<<END-${label}>>>`);
  return `<<<DATA ${label}>>>\n${safe}\n${end}`;
}

/** Earlier verdicts' fix lists and the owner's re-order note, as prompt sections (C8 priorFailures, reorder). */
export function feedbackSections(ctx: CardContext): string {
  const parts: string[] = [];
  const note = ctx.reorder?.note?.trim();
  if (note) parts.push(`The owner re-ordered this card with a note. Follow it where it applies:\n${fence("owner-note", note)}`);
  const fixes = ctx.priorFailures.flatMap((v) => v.fix_list);
  if (fixes.length > 0) parts.push(`Earlier attempts of this order failed verification. Fix these:\n${fence("fix-list", fixes.map((f) => `- ${f}`).join("\n"))}`);
  return parts.join("\n\n");
}

// ----------------------------------------------------------------------------- answer validation

type Node = Record<string, unknown>;

/**
 * Checks `value` against the strict-mode subset a card's worker schema uses: type (with "null"), properties,
 * required, additionalProperties false, items, enum, const, anyOf, minimum, maximum, minLength, minItems.
 * Returns the problems found (empty when the value matches).
 */
export function schemaErrors(schema: Node, value: unknown, at = "#"): string[] {
  if (Array.isArray(schema.anyOf)) {
    const branches = (schema.anyOf as Node[]).map((s) => schemaErrors(s, value, at));
    return branches.some((b) => b.length === 0) ? [] : [`${at}: matches no anyOf branch (${branches.map((b) => b[0]).join(" | ")})`];
  }
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
  if (types.length > 0 && !types.some((t) => typeMatches(t, value))) return [`${at}: expected ${types.join("|")}, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`];
  const out: string[] = [];
  if ("const" in schema && value !== schema.const) out.push(`${at}: expected ${JSON.stringify(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) out.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) out.push(`${at}: ${value} < ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum) out.push(`${at}: ${value} > ${schema.maximum}`);
  }
  if (typeof value === "string" && typeof schema.minLength === "number" && value.length < schema.minLength) out.push(`${at}: shorter than ${schema.minLength}`);
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) out.push(`${at}: fewer than ${schema.minItems} items`);
    if (schema.items && typeof schema.items === "object") value.forEach((v, i) => out.push(...schemaErrors(schema.items as Node, v, `${at}/${i}`)));
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const props = (schema.properties ?? {}) as Record<string, Node>;
    const obj = value as Record<string, unknown>;
    for (const key of (schema.required ?? []) as string[]) if (!(key in obj)) out.push(`${at}: missing ${key}`);
    for (const [key, v] of Object.entries(obj)) {
      if (props[key]) out.push(...schemaErrors(props[key], v, `${at}/${key}`));
      else if (schema.additionalProperties === false) out.push(`${at}: unexpected property ${key}`);
    }
  }
  return out;
}

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    default:
      return typeof value === type;
  }
}
