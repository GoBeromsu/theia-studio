// Keep the HTTP fixtures reproducible without a generated tree in the checkout. The stub pipeline
// takes its fixed tool results, worker responses and fake YouTube state from the public contracts.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CandidatesFile } from "@studio/contracts";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import { FIXTURE_DATA_DIR, runPipeline, type PipelineResult } from "@studio/workers-fake/pipeline";

export async function withPublicPipeline<T>(consume: (pipeline: PipelineResult, files: ReadonlyMap<string, Buffer>) => T): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "studio-public-ui-"));
  try {
    // The harness also writes a sibling data.workers directory. Both belong to this invocation.
    const data = join(root, "data");
    const pipeline = await runPipeline(data, "default");
    const digests = new Map<string, string>();
    const files = new Map<string, Buffer>();
    const add = async (path: string) => {
      let bytes = await readFile(join(data, path));
      if (path.endsWith(".json")) {
        // edl.resolved contains absolute file references, and later roles pin its digest. Use the
        // published fixture's logical root in JSON, never as a directory to open or remove.
        let changed = false;
        const value = JSON.parse(bytes.toString("utf8"), (key, v: unknown) => {
          if (typeof v !== "string") return v;
          const stable = key === "path" && v.startsWith(data + "/") ? FIXTURE_DATA_DIR + v.slice(data.length) : digests.get(v) ?? v;
          if (stable !== v) changed = true;
          return stable;
        });
        if (changed) {
          const stable = Buffer.from(canonicalJson(value));
          digests.set(sha256Hex(bytes), sha256Hex(stable));
          bytes = stable;
        }
      }
      files.set(path, bytes);
      return bytes;
    };
    for (const card of Object.values(pipeline.outputs)) {
      for (const output of card.outputs) {
        const bytes = await add(output.path);
        output.sha256 = sha256Hex(bytes);
        if (!output.role.endsWith(".candidates")) continue;
        const candidates = JSON.parse(bytes.toString("utf8")) as CandidatesFile;
        for (const slot of candidates.slots) for (const candidate of slot.candidates) await add(candidate.preview.path);
      }
    }
    // Machine-check receipts may quote the same digests in their explanation.
    for (const rows of Object.values(pipeline.checks)) for (const row of rows) {
      row.detail = row.detail.replace(/\b[0-9a-f]{64}\b/g, (digest) => digests.get(digest) ?? digest);
    }
    return consume(pipeline, files);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

let generated: Promise<ReadonlyMap<string, Buffer>> | undefined;
export const publicUiFiles = () => generated ??= withPublicPipeline((_pipeline, files) => files);
