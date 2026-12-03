// Test helpers shared by the card suites (cards/<card>/run.test.ts): the role schema table, temp data dirs, a card
// runner over the fake card context, role file reads and the import scanner of the AC17 import rule.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import type { CardOutput, CardRunner, Role } from "@studio/contracts";
import { createCardContext, type CardContextOptions, type CardHarness } from "./harness.ts";

/** Role files that have a contract schema. */
export const ROLE_SCHEMAS: Partial<Record<Role, string>> = {
  "preflight.report": "PreflightReport",
  "transcript.raw": "TranscriptRaw",
  "transcript.final": "TranscriptFinal",
  "captions.tracks": "CaptionTracksFile",
  "meta.localizations": "MetaLocalizations",
  "meta.pinned_comment": "MetaPinnedComment",
  "review.media_verdict": "ReviewVerdict",
  "review.text_verdict": "ReviewVerdict",
  "shorts.windows": "ShortsWindowsFile",
  "yt.shorts_ids": "YtShortsIdsFile",
  "yt.published": "YtPublishedFile",
  report: "WrapupReport",
  archive: "ArchiveManifest",
  "edl.base": "EdlBase",
  "edl.audio": "EdlAudio",
  "edl.captions": "EdlCaptions",
  "edl.overlays": "EdlOverlays",
  "edl.resolved": "EdlResolved",
  "captions.candidates": "CandidatesFile",
  "motion.candidates": "CandidatesFile",
  "thumb.candidates": "CandidatesFile",
  "meta.candidates": "CandidatesFile",
  "meta.studio_plan": "StudioPlanFile",
  "yt.video_id": "YtVideoIdFile",
  "yt.listing": "YtListingFile",
  "shorts.files": "ShortsFilesFile",
  "shorts.meta": "ShortsMetaFile",
};

/** Temp data dirs created by tests, removed after the file's tests. */
export function tempDirs(): () => string {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  return () => {
    const d = mkdtempSync(join(tmpdir(), "w0b-card-"));
    dirs.push(d);
    return d;
  };
}

export async function runCard(runner: CardRunner, opts: CardContextOptions): Promise<CardHarness & { out: CardOutput }> {
  const h = await createCardContext(opts);
  const out = await runner.run(h.ctx);
  return { ...h, out };
}

/** Reads a JSON output role of a card run. */
export function readOutput<T>(dataDir: string, out: CardOutput, role: Role): T {
  const o = out.outputs.find((x) => x.role === role);
  if (!o) throw new Error(`${out.card} has no output ${role}`);
  return JSON.parse(readFileSync(join(dataDir, o.path), "utf8")) as T;
}

/** Import specifiers of a module source file. */
export function importSpecifiers(source: string): string[] {
  return [...source.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/gm), ...source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]!);
}
