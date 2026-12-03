// C9 MediaTools for STUDIO_TOOLS=fixture: fixed results from contracts/fixtures/tools/<name>.out.json, with every
// input and output validated against contracts/schemas/tools. File outputs are small deterministic placeholder
// files (JSON text, not media) whose bytes depend only on the tool, the output name and the input, where input
// file paths are replaced by the files' sha256; so the same inputs give the same bytes in any data dir. Each run
// writes a tool-done/1 `.done` marker into out_dir like the real tools.
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import type { FileRef, MediaTools, ToolCallResult, ToolDone, ToolIO, ToolName } from "@studio/contracts";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import { readFixture } from "./fixtures.ts";
import { validatorFor } from "./schemas.ts";

const typeName = (name: ToolName, dir: "In" | "Out") => `Tool${name.split("-").map((p) => p[0]!.toUpperCase() + p.slice(1)).join("")}${dir}`;

const isFile = (p: string): boolean => existsSync(p) && statSync(p).isFile();

/** FileRef paths are location-dependent; their pinned content hashes are not. */
export function contentIdentity(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(contentIdentity);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(Object.entries(obj).map(([key, item]) => [key, key === "path" && typeof obj.sha256 === "string" ? `sha256:${obj.sha256}` : contentIdentity(item)]));
  }
  return value;
}

/**
 * Input with out_dir removed, existing file paths replaced by `sha256:<hex>` of their bytes and absolute paths of
 * missing files by `missing:<basename>`, so the digest does not depend on where the data dir is.
 */
async function inputDigest(input: Record<string, unknown>): Promise<string> {
  const walk = async (v: unknown): Promise<unknown> => {
    if (typeof v === "string") {
      if (isFile(v)) {
        const bytes = await readFile(v);
        try {
          return `sha256:${sha256Hex(canonicalJson(contentIdentity(JSON.parse(bytes.toString("utf8")))))}`;
        } catch {
          return `sha256:${sha256Hex(bytes)}`;
        }
      }
      return isAbsolute(v) ? `missing:${basename(v)}` : v;
    }
    if (Array.isArray(v)) return Promise.all(v.map(walk));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) if (k !== "out_dir") out[k] = await walk(x);
      return out;
    }
    return v;
  };
  return sha256Hex(canonicalJson(await walk(input)));
}

/** The `fixture` marker of every placeholder file the fixture media tools write. */
export const PLACEHOLDER_MARKER = "STUDIO_TOOLS=fixture placeholder, not media";

export interface PlaceholderFile {
  fixture: typeof PLACEHOLDER_MARKER;
  tool: ToolName;
  output: string;
  input: string;
  integrated_lufs?: number;
  duration_ms?: number;
  width?: number;
  height?: number;
  /** extract-frames: the frame time, and the text drawn on it (null for a bare frame). */
  at_ms?: number;
  text?: string | null;
}

async function writePlaceholder(outDir: string, output: string, body: Omit<PlaceholderFile, "fixture" | "output">): Promise<FileRef> {
  const path = join(outDir, output);
  const text = canonicalJson({ fixture: PLACEHOLDER_MARKER, output, ...body } satisfies PlaceholderFile);
  await writeFile(path, text);
  return { path, sha256: sha256Hex(text) };
}

async function readPlaceholder(path: string): Promise<PlaceholderFile | null> {
  try {
    const v = JSON.parse(await readFile(path, "utf8")) as PlaceholderFile;
    return v.fixture === PLACEHOLDER_MARKER ? v : null;
  } catch {
    return null;
  }
}

const srtTime = (ms: number): string => {
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
};

type AnyOut = Record<string, unknown>;

/** Fixed result per tool; `digest` is the input digest, `outDir` the tool's out_dir. Returns the output, its files and the failed check lines (exit 2 when any). */
async function produce(name: ToolName, input: AnyOut, digest: string, outDir: string): Promise<{ out: AnyOut; files: FileRef[]; failures?: string[] }> {
  if (name === "motion-render") {
    const { renderFixture } = await import("../../../tools/motion/src/render.ts");
    const spec = JSON.parse(await readFile(input.spec as string, "utf8"));
    if (sha256Hex(await readFile(input.spec as string)) !== input.spec_sha256) throw new Error("motion-render spec sha256 mismatch");
    const result = await renderFixture(input as unknown as ToolIO["motion-render"]["in"], spec);
    return { out: result.output as unknown as AnyOut, files: result.files, failures: result.failures };
  }
  const fixed = readFixture<AnyOut>(`tools/${name}.out.json`);
  switch (name) {
    case "probe": {
      const ph = await readPlaceholder(input.source as string);
      return { out: ph?.width !== undefined ? { ...fixed, duration_ms: ph.duration_ms, video: { ...(fixed.video as object), width: ph.width, height: ph.height } } : fixed, files: [] };
    }
    case "diarize":
    case "detect-pauses":
      return { out: fixed, files: [] };
    case "transcribe":
      return { out: { ...fixed, language: input.language, versions: input.versions }, files: [] };
    case "loudness-measure": {
      const ph = await readPlaceholder(input.audio as string);
      return { out: ph?.integrated_lufs !== undefined ? { ...fixed, integrated_lufs: ph.integrated_lufs } : fixed, files: [] };
    }
    case "audio-process": {
      const truePeak = Math.min(fixed.true_peak_dbtp as number, input.true_peak_dbtp as number);
      const master = await writePlaceholder(outDir, input.output as string, { tool: name, input: digest, integrated_lufs: input.target_lufs as number });
      return { out: { ...fixed, master, integrated_lufs: input.target_lufs, true_peak_dbtp: truePeak }, files: [master] };
    }
    case "bgm-mix": {
      const voice = await readPlaceholder(input.voice as string);
      const lufs = voice?.integrated_lufs;
      const mixed = await writePlaceholder(outDir, input.output as string, lufs === undefined ? { tool: name, input: digest } : { tool: name, input: digest, integrated_lufs: lufs });
      return { out: { ...fixed, mixed }, files: [mixed] };
    }
    case "render": {
      let duration = fixed.duration_ms as number;
      try {
        const edl = JSON.parse(await readFile(input.edl_resolved as string, "utf8")) as { duration_ms?: unknown };
        if (typeof edl.duration_ms === "number") duration = edl.duration_ms;
      } catch {
        // not JSON: keep the fixed duration
      }
      const proxy = input.mode === "proxy";
      const width = input.frame === "vertical" ? 1080 : proxy ? 960 : fixed.width as number;
      const height = input.frame === "vertical" ? 1920 : proxy ? 540 : fixed.height as number;
      const video = await writePlaceholder(outDir, input.output as string, { tool: name, input: digest, duration_ms: duration, width, height });
      return {
        out: { ...fixed, video, duration_ms: duration, width, height, frame_count: Math.round((duration * 30) / 1000) },
        files: [video],
      };
    }
    case "extract-frames": {
      const frames = [];
      const times = input.at_ms as number[];
      const texts = (input.text as (string | null)[] | undefined) ?? times.map(() => null);
      if (texts.length !== times.length) throw new Error("text must have the same length as at_ms");
      for (const [i, at] of times.entries()) {
        const text = texts[i];
        const suffix = text === null ? "" : `-text-${sha256Hex(text!).slice(0, 8)}`;
        frames.push({ at_ms: at, file: await writePlaceholder(outDir, `frame-${String(at).padStart(9, "0")}${suffix}.png`, { tool: name, input: digest, at_ms: at, text: text ?? null }) });
      }
      return { out: { ...fixed, frames }, files: frames.map((f) => f.file) };
    }
    case "caption-file": {
      const doc = JSON.parse(await readFile(input.cues as string, "utf8")) as { cues?: Cue[]; captions?: { cues: Cue[] } };
      const cues = doc.cues ?? doc.captions?.cues ?? [];
      const body = cues.map((c, i) => (input.format === "srt" ? `${i + 1}\n${srtTime(c.start_ms)} --> ${srtTime(c.end_ms)}\n${c.text}\n` : `${srtTime(c.start_ms).replace(",", ".")} --> ${srtTime(c.end_ms).replace(",", ".")}\n${c.text}\n`));
      const text = input.format === "srt" ? body.join("\n") : `WEBVTT\n\n${body.join("\n")}`;
      const path = join(outDir, input.output as string);
      await writeFile(path, text);
      const file = { path, sha256: sha256Hex(text) };
      return { out: { ...fixed, file, cue_count: cues.length }, files: [file] };
    }
  }
}

interface Cue {
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface FixtureToolCall {
  name: ToolName;
  input: unknown;
  exitCode: 0 | 1 | 2;
}

export interface FixtureMediaTools extends MediaTools {
  readonly calls: FixtureToolCall[];
}

/** MediaTools for STUDIO_TOOLS=fixture. Invalid input gives exit 1 with Ajv's errors, like a real tool would. */
export function fixtureMediaTools(): FixtureMediaTools {
  const calls: FixtureToolCall[] = [];
  return {
    calls,
    async run<N extends ToolName>(name: N, input: ToolIO[N]["in"], opts?: { signal?: AbortSignal }): Promise<ToolCallResult<ToolIO[N]["out"]>> {
      if (opts?.signal?.aborted) throw new DOMException(`tool ${name} aborted`, "AbortError");
      const validIn = validatorFor(typeName(name, "In"));
      if (!validIn(input)) {
        calls.push({ name, input, exitCode: 1 });
        return { exitCode: 1, error: `invalid ${name} input: ${JSON.stringify(validIn.errors)}` };
      }
      const outDir = (input as { out_dir: string }).out_dir;
      await mkdir(outDir, { recursive: true });
      const digest = await inputDigest(input as unknown as Record<string, unknown>);
      const { out, files, failures = [] } = await produce(name, input as unknown as AnyOut, digest, outDir);
      const exitCode: 0 | 2 = failures.length > 0 ? 2 : 0;
      const validOut = validatorFor(typeName(name, "Out"));
      if (!validOut(out)) throw new Error(`fixture ${name} output is invalid (contracts/fixtures/tools/${name}.out.json): ${JSON.stringify(validOut.errors)}`);
      const done: ToolDone = { schema: "tool-done/1", tool: name, input_sha256: sha256Hex(canonicalJson(input)), exit_code: exitCode, outputs: files, failures };
      await writeFile(join(outDir, ".done"), canonicalJson(done));
      calls.push({ name, input, exitCode });
      return { exitCode, output: out as unknown as ToolIO[N]["out"] };
    },
  };
}

/**
 * MediaTools selected by STUDIO_TOOLS (C9) for card tests outside the engine: fixture tools when it is `fixture`
 * or unset (so `pnpm -r test` needs no environment), an error for any other mode, since real tools are wired by
 * the engine (WS1) and tools/media (WS3).
 */
export function mediaToolsFromEnv(): FixtureMediaTools {
  const mode = process.env.STUDIO_TOOLS;
  if (mode === undefined || mode === "" || mode === "fixture") return fixtureMediaTools();
  throw new Error(`STUDIO_TOOLS=${mode}: card tests outside the engine run only with fixture tools; real tools are wired by the engine (WS1) and tools/media (WS3)`);
}
