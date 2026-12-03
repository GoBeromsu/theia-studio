// Candidate previews are declared by the candidates/1 role file (change 003).
import { readFile } from "node:fs/promises";
import type { CandidatesFile, CardName, Role, SelectionSlot } from "@studio/contracts";

export interface IndexedCandidate {
  slot: SelectionSlot;
  candidate_id: string;
  label: string;
  preview_path: string;
  sha256: string;
}
export interface PassedOutput {
  role: Role;
  abs: string;
  rel: string;
  sha256: string;
}
const CANDIDATE_ROLE: Partial<Record<CardName, Role>> = {
  captions: "captions.candidates", motion: "motion.candidates", thumbnail: "thumb.candidates", metadata: "meta.candidates",
};
export async function indexCandidates(_videoDir: string, card: CardName, outputs: PassedOutput[]): Promise<IndexedCandidate[]> {
  const file = outputs.find((o) => o.role === CANDIDATE_ROLE[card]);
  if (!file) return [];
  const doc = JSON.parse(await readFile(file.abs, "utf8")) as CandidatesFile;
  return doc.slots.flatMap(({ slot, candidates }) => candidates.map((entry) => ({
    slot, candidate_id: entry.candidate_id, label: entry.label, preview_path: entry.preview.path, sha256: entry.preview.sha256,
  })));
}
