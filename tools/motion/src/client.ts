// Caller of the motion tool for the motion card: writes in.json (C1 canonical), runs
//   node tools/motion/src/cli.ts render --in <out_dir>/motion-render.in.json --out <out_dir>/motion-render.out.json
// and returns the result. A run whose out_dir already holds a `.done` marker for the same tool and input sha256,
// with every recorded output file unchanged, is not run again (restart recovery, C5/C9 like the engine's
// media-tools caller). The mode comes from STUDIO_TOOLS in `env` (default process.env), as for the C9 tools.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import type { MotionDone, MotionRenderIn, MotionRenderOut, MotionToolResult } from "./types.ts";

export const CLI_PATH = fileURLToPath(new URL("./cli.ts", import.meta.url));

export interface MotionRunOptions {
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

async function sameFile(ref: { path: string; sha256: string }): Promise<boolean> {
  return existsSync(ref.path) && sha256Hex(await readFile(ref.path)) === ref.sha256;
}

function runCli(args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<{ code: number; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { env, detached: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-8000);
    });
    const kill = () => {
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

export async function runMotionRender(input: MotionRenderIn, opts: MotionRunOptions = {}): Promise<MotionToolResult> {
  if (opts.signal?.aborted) throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error("aborted");
  const outDir = resolve(input.out_dir);
  await mkdir(outDir, { recursive: true });
  const inPath = join(outDir, "motion-render.in.json");
  const outPath = join(outDir, "motion-render.out.json");
  const inText = canonicalJson({ ...input, out_dir: outDir });
  const inputSha = sha256Hex(inText);
  const markerPath = join(outDir, ".done");
  if (existsSync(markerPath) && existsSync(outPath)) {
    const marker = JSON.parse(await readFile(markerPath, "utf8")) as MotionDone;
    if (marker.tool === "motion-render" && marker.input_sha256 === inputSha) {
      const fresh = (await Promise.all(marker.outputs.map(sameFile))).every(Boolean);
      if (fresh) return { exitCode: marker.exit_code, output: JSON.parse(await readFile(outPath, "utf8")) as MotionRenderOut, reused: true };
    }
  }
  await writeFile(inPath, inText);
  const { code, stderr } = await runCli(["render", "--in", inPath, "--out", outPath], opts.env ?? process.env, opts.signal);
  if (code === 0 || code === 2) return { exitCode: code, output: JSON.parse(await readFile(outPath, "utf8")) as MotionRenderOut, reused: false };
  return { exitCode: 1, error: stderr.trim() || `studio-motion render exited ${code}` };
}
