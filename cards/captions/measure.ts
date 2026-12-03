// Local readability measure (docs/briefs/captions-min-duration.md step 1). Runs editedPieces on a recorded run and
// prints every cue under the reading floor max(min_cue_ms, chars x ms_per_char) with its gaps to the neighbours.
// It prints ids, times and counts only, never caption text. Not part of the card.
//   CAPTIONS_RUN_DATA=<data dir> node cards/captions/measure.ts [max_chars] [min_cue_ms] [ms_per_char]
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { EdlBase } from "@studio/contracts";
import { editedPieces, type TranscriptFinal } from "./run.ts";

const root = process.env.CAPTIONS_RUN_DATA;
if (!root) throw new Error("set CAPTIONS_RUN_DATA to the run's data directory");
const [maxChars = 32, minMs = 1000, perChar = 60] = process.argv.slice(2).map(Number);
const floor = (text: string) => Math.max(minMs, [...text].length * perChar);

for (const vid of readdirSync(root).filter((d) => d.startsWith("vid_")).sort()) {
  const cards = join(root, vid, "cards");
  const transcript = JSON.parse(readFileSync(join(cards, "transcript", "transcript-final.json"), "utf8")) as TranscriptFinal;
  const base = JSON.parse(readFileSync(join(cards, "cut", "edl-base.json"), "utf8")) as EdlBase;
  const pieces = editedPieces(transcript, base, new Map(), maxChars, { minMs, perChar });
  const short: string[] = [];
  pieces.forEach((p, i) => {
    const dur = p.end_ms - p.start_ms;
    if (dur >= floor(p.text)) return;
    const prev = pieces[i - 1];
    const next = pieces[i + 1];
    short.push(`cue_${i + 1}\t${dur} ms\t${[...p.text].length} chars\tfloor ${floor(p.text)} ms\tgap before ${prev ? p.start_ms - prev.end_ms : "-"} ms\tgap after ${next ? next.start_ms - p.end_ms : "-"} ms`);
  });
  const raw = editedPieces(transcript, base, new Map(), maxChars, { minMs: 0, perChar: 0 });
  const words = (ps: { text: string }[]) => ps.map((p) => p.text).join(" ").split(/\s+/).join(" ");
  const again = createHash("sha256").update(JSON.stringify(editedPieces(transcript, base, new Map(), maxChars, { minMs, perChar }))).digest("hex");
  const sha = createHash("sha256").update(JSON.stringify(pieces)).digest("hex");
  console.log(`  without the floor ${raw.length} cues; words kept ${words(raw) === words(pieces)}; deterministic ${sha === again} (${sha.slice(0, 12)})`);
  const long = pieces.filter((p) => [...p.text].length > maxChars && p.text.includes(" ")).length;
  const overlap = pieces.filter((p, i) => p.end_ms <= p.start_ms || (i > 0 && pieces[i - 1]!.end_ms > p.start_ms)).length;
  console.log(`${vid}: transcript cues ${transcript.cues.length}, caption cues ${pieces.length}, under floor ${short.length}, over max_chars ${long}, overlapping ${overlap}`);
  for (const line of short) console.log(`  ${line}`);
}
