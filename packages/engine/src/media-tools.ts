// C9 media tool caller handed to cards as CardContext.tools:
//   uv run --directory tools/media studio-tool <name> --in in.json --out out.json   (exit 0 ok, 2 check failed, 1 error)
//   node tools/motion/src/cli.ts render --in in.json --out out.json                (motion-render)
// A run whose out_dir already holds a tool-done/1 `.done` marker for the same tool and input sha256 is not run
// again; its recorded output is returned (restart recovery, C5/C9). The input names its files by path, so after a
// run this caller adds `inputs` to the marker: every named file with the sha256 its content had when the run
// started. A run is reused only when every one of those hashes still matches: a card that rewrites a file at the
// same path (assemble's edl-resolved.json on a re-run) gets a fresh run even with an unchanged mtime, and a file
// that was only touched does not cause one. render, motion-render and transcribe run one at a time per machine
// (4.5 rule 5, state-machine.json exclusive_per_machine).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import type { FileRef, MediaTools, ToolCallResult, ToolDone, ToolIO, ToolName } from "@studio/contracts";
import { readJsonFile, writeAtomic } from "./files.ts";
import { EXCLUSIVE_PER_MACHINE } from "./state-machine.ts";

export interface UvMediaToolsOptions {
  /** Repository root containing tools/media. */
  repoRoot: string;
  /** STUDIO_TOOLS=fixture|real is passed through from here (default: process.env). */
  env?: NodeJS.ProcessEnv;
}

function runProcess(cmd: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<{ code: number; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { env, detached: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-8000);
    });
    const kill = () => {
      // Timeout or abort kills the whole process group (C5).
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
    };
    signal?.addEventListener("abort", kill, { once: true });
    child.on("error", fail);
    child.on("close", (code) => {
      signal?.removeEventListener("abort", kill);
      if (signal?.aborted) fail(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      else done({ code: code ?? 1, stderr });
    });
  });
}

/** Absolute paths of the regular files an input names (string values, at any depth). */
async function inputFiles(value: unknown, out: string[] = []): Promise<string[]> {
  if (typeof value === "string") {
    if (isAbsolute(value) && (await stat(value).catch(() => null))?.isFile()) out.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) await inputFiles(v, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) await inputFiles(v, out);
  }
  return out;
}

/** sha256 of a file's content, streamed (inputs can be a long source recording). */
function fileSha256(path: string): Promise<string> {
  return new Promise((done, fail) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", fail)
      .on("end", () => done(hash.digest("hex")));
  });
}

/** Every file the input names, with the sha256 of its content now. */
async function hashInputs(input: unknown): Promise<FileRef[]> {
  const files = [...new Set(await inputFiles(input))].sort();
  return Promise.all(files.map(async (path) => ({ path, sha256: await fileSha256(path) })));
}

/**
 * The marker describes the files the input names now: the same files (outputs of the run excluded, a later run
 * may name them) with the same content. A marker without `inputs` was not completed by this caller.
 */
async function inputsUnchanged(marker: ToolDone, input: unknown): Promise<boolean> {
  if (!marker.inputs) return false;
  const outputs = new Set(marker.outputs.map((o) => o.path));
  const now = (await inputFiles(input)).filter((p) => !outputs.has(p));
  const recorded = new Map(marker.inputs.map((f) => [f.path, f.sha256]));
  if (!now.every((p) => recorded.has(p))) return false;
  for (const f of marker.inputs) {
    const sha = await fileSha256(f.path).catch(() => null);
    if (sha !== f.sha256) return false;
  }
  return true;
}

export function createUvMediaTools(opts: UvMediaToolsOptions): MediaTools {
  const toolsDir = join(opts.repoRoot, "tools", "media");
  return {
    async run<N extends ToolName>(name: N, input: ToolIO[N]["in"], runOpts?: { signal?: AbortSignal }): Promise<ToolCallResult<ToolIO[N]["out"]>> {
      const outDir = resolve((input as { out_dir: string }).out_dir);
      const inPath = join(outDir, `${name}.in.json`);
      const outPath = join(outDir, `${name}.out.json`);
      const inText = canonicalJson(input);
      const inputSha = sha256Hex(inText);
      const marker = await readJsonFile<ToolDone>(join(outDir, ".done"));
      const outputsMatch = marker ? (await Promise.all(marker.outputs.map(async (file) => {
        try { return sha256Hex(await readFile(file.path)) === file.sha256; } catch { return false; }
      }))).every(Boolean) : false;
      if (marker && marker.tool === name && marker.input_sha256 === inputSha && outputsMatch && existsSync(outPath) && (await inputsUnchanged(marker, input))) {
        const output = JSON.parse(await readFile(outPath, "utf8")) as ToolIO[N]["out"];
        return { exitCode: marker.exit_code, output };
      }
      const inputs = await hashInputs(input);
      await writeAtomic(inPath, inText);
      const { code, stderr } = await runProcess(
        name === "motion-render" ? process.execPath : "uv",
        name === "motion-render"
          ? [join(opts.repoRoot, "tools/motion/src/cli.ts"), "render", "--in", inPath, "--out", outPath]
          : ["run", "--directory", toolsDir, "studio-tool", name, "--in", inPath, "--out", outPath],
        opts.env ?? process.env,
        runOpts?.signal,
      );
      if (code === 0 || code === 2) {
        const output = JSON.parse(await readFile(outPath, "utf8")) as ToolIO[N]["out"];
        const done = await readJsonFile<ToolDone>(join(outDir, ".done"));
        if (done && done.tool === name && done.input_sha256 === inputSha) {
          const outputs = new Set(done.outputs.map((o) => o.path));
          await writeAtomic(join(outDir, ".done"), canonicalJson({ ...done, inputs: inputs.filter((f) => !outputs.has(f.path)) }));
        }
        return { exitCode: code, output };
      }
      return { exitCode: 1, error: stderr.trim() || `studio-tool ${name} exited ${code}` };
    },
  };
}

/** Serializes the exclusive tools across every card of every video in this process. */
export function withMachineLocks(tools: MediaTools): MediaTools {
  const tails = new Map<string, Promise<unknown>>();
  return {
    run(name, input, opts) {
      if (!EXCLUSIVE_PER_MACHINE.includes(name)) return tools.run(name, input, opts);
      const prev = tails.get(name) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(() => tools.run(name, input, opts));
      tails.set(name, next);
      return next;
    },
  };
}
