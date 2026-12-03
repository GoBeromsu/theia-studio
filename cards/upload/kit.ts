// Run helpers shared by the three WS5b publishing cards (upload, listing, publish). They import only
// @studio/contracts and node builtins: cards reach YouTube through ctx.publishing (C8) and nothing else (AC17).
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { cardSpec } from "@studio/contracts";
import type { CardContext, CardOutput, CheckRow, DefaultKey, DefaultTaken, MachineChecks, OutputFile, PublishingPort, Role, Severity, ToolIO, ToolName } from "@studio/contracts";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";

export function row(id: string, pass: boolean, severity: Severity, detail: string, evidence: string | null = null): CheckRow {
  return { id, pass, severity, detail, evidence };
}

export function publishingOf(ctx: CardContext): PublishingPort {
  if (!ctx.publishing) throw new Error(`${ctx.card}: CardContext.publishing is required (C8)`);
  return ctx.publishing;
}

/** Reads an output role file (JSON) of `out`, e.g. in machineChecks. */
export async function outputJson<T>(ctx: CardContext, out: CardOutput, role: Role): Promise<T> {
  const file = out.outputs.find((o) => o.role === role);
  if (!file) throw new Error(`${ctx.card}: output role ${role} missing`);
  return JSON.parse(await readFile(join(ctx.dataDir, file.path), "utf8")) as T;
}

/** One attempt of a publishing card: inputs, defaults_taken, tool rows and the card-output/1 envelope. */
export class CardRun {
  readonly ctx: CardContext;
  readonly defaults: DefaultTaken[] = [];
  readonly #outputs: OutputFile[] = [];
  readonly #toolRows: CheckRow[] = [];

  constructor(ctx: CardContext) {
    this.ctx = ctx;
  }

  /** Data-dir relative path inside this card's folder. */
  rel(file: string): string {
    return `cards/${this.ctx.card}/${file}`;
  }

  abs(rel: string): string {
    return join(this.ctx.dataDir, rel);
  }

  /** Data-dir relative POSIX path of an absolute path inside the video folder. */
  relOf(absPath: string): string {
    return relative(this.ctx.dataDir, absPath).split("\\").join("/");
  }

  input(role: Role): { path: string; sha256: string } {
    const input = this.ctx.inputs[role];
    if (!input) throw new Error(`${this.ctx.card}: input role ${role} missing from CardContext.inputs`);
    return input;
  }

  async inputJson<T>(role: Role): Promise<T> {
    return JSON.parse(await readFile(this.input(role).path, "utf8")) as T;
  }

  /** This card's own file from an earlier attempt (cards/<card>/<file>), or null. */
  async previous<T>(file: string): Promise<T | null> {
    const path = this.abs(this.rel(file));
    return existsSync(path) ? (JSON.parse(await readFile(path, "utf8")) as T) : null;
  }

  /** The owner default for `key` if there is one, else `fallback`; either way recorded in defaults_taken (AC6). */
  takeDefault<T>(key: DefaultKey, fallback: T, reason: string): T {
    const owner = this.ctx.ownerDefaults[key];
    if (owner) {
      this.defaults.push({ key, value: owner.value, reason: `owner default (${owner.source}): ${owner.rationale}` });
      return owner.value as T;
    }
    this.defaults.push({ key, value: fallback, reason });
    return fallback;
  }

  /** Runs a C9 tool with out_dir cards/<card>/<tool>/. Exit 1 throws; exit 2 becomes a failed check row. */
  async tool<N extends ToolName>(name: N, input: Omit<ToolIO[N]["in"], "out_dir">): Promise<ToolIO[N]["out"]> {
    const outDir = this.abs(this.rel(name));
    await mkdir(outDir, { recursive: true });
    const res = await this.ctx.tools.run(name, { ...input, out_dir: outDir } as ToolIO[N]["in"], { signal: this.ctx.signal });
    if (res.exitCode === 1) throw new Error(`${this.ctx.card}: tool ${name} failed: ${res.error}`);
    if (res.exitCode === 2) this.#toolRows.push(row(`tool.${name.replace(/-/g, "_")}`, false, "major", `${name} exited 2 (check failed)`));
    return res.output;
  }

  /** Writes `value` in C1 canonical JSON at cards/<card>/<file>; returns its data-dir relative path and sha256. */
  async writeJson(file: string, value: unknown): Promise<{ path: string; sha256: string }> {
    const rel = this.rel(file);
    const bytes = canonicalJson(value);
    await mkdir(dirname(this.abs(rel)), { recursive: true });
    await writeFile(this.abs(rel), bytes);
    return { path: rel, sha256: sha256Hex(Buffer.from(bytes, "utf8")) };
  }

  /** Writes `value` at cards/<card>/<file> and registers it as output role `role`. */
  async emitJson(role: Role, file: string, value: unknown): Promise<OutputFile> {
    if (this.#outputs.some((o) => o.role === role)) throw new Error(`${this.ctx.card}: role ${role} emitted twice`);
    const out: OutputFile = { role, ...(await this.writeJson(file, value)) };
    this.#outputs.push(out);
    return out;
  }

  /** card-output/1 with exactly the C11 output roles; machine checks are written by the engine (C1). */
  async finish(): Promise<CardOutput> {
    const spec = cardSpec(this.ctx.card);
    const order = spec.outputs.map((o) => o.role);
    const got = this.#outputs.map((o) => o.role);
    if (got.length !== order.length || !order.every((r) => got.includes(r))) {
      throw new Error(`${this.ctx.card}: emitted roles [${got.join(", ")}] differ from C11 outputs [${order.join(", ")}]`);
    }
    await writeFile(this.abs(this.rel("tool-checks.json")), canonicalJson(this.#toolRows));
    return {
      schema: "card-output/1",
      video_id: this.ctx.videoId,
      card: this.ctx.card,
      attempt: this.ctx.attempt,
      status: "passed",
      outputs: order.map((r) => this.#outputs.find((o) => o.role === r)!),
      checks: { machine: this.rel("checks.json"), verdict: spec.verification.llm ? this.rel("verdict.json") : null },
      defaults_taken: this.defaults,
      hard_blockers: [],
      usage: { calls: 0, wait_ms: 0 },
    };
  }
}

/**
 * machine-checks/1 of a publishing card: the output roles equal C11, every output file matches its sha256, the
 * tool exit-2 rows of the run, then the card's own readback rows. Written to out.checks.machine.
 */
export async function machineChecks(ctx: CardContext, out: CardOutput, own: () => Promise<CheckRow[]>): Promise<CheckRow[]> {
  const want = cardSpec(ctx.card).outputs.map((o) => o.role).sort();
  const got = out.outputs.map((o) => o.role).sort();
  const rows: CheckRow[] = [row(`${ctx.card}.roles`, JSON.stringify(want) === JSON.stringify(got), "blocker", `roles ${got.join(", ")}; C11 wants ${want.join(", ")}`)];
  for (const [i, o] of out.outputs.entries()) {
    const path = join(ctx.dataDir, o.path);
    const ok = existsSync(path) && sha256Hex(await readFile(path)) === o.sha256;
    rows.push(row(`${ctx.card}.sha256`, ok, "blocker", `${o.role} at ${o.path} ${ok ? "matches" : "does not match"} its sha256`, `card-output#/outputs/${i}`));
  }
  const tools = join(ctx.dataDir, "cards", ctx.card, "tool-checks.json");
  if (existsSync(tools)) rows.push(...(JSON.parse(await readFile(tools, "utf8")) as CheckRow[]));
  rows.push(...(await own()));
  const file: MachineChecks = { schema: "machine-checks/1", card: ctx.card, rows };
  const path = join(ctx.dataDir, out.checks.machine);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, canonicalJson(file));
  return rows;
}
