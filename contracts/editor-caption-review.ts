/** Local-only preview, never persisted on the project. null means EN is absent. */
export interface CaptionTextPatch { id: string; before: string; after: string; enBefore: string | null; enAfter: string | null }
export interface CaptionReviewCandidate { patch: CaptionTextPatch; reason: string; evidence: { id: string; text: string }[] }
export interface CaptionReviewPreview { highConfidence: CaptionReviewCandidate[]; review: CaptionReviewCandidate[] }
/** Literal, case-sensitive local vocabulary. A word's occurrence is not evidence by itself. */
export interface CaptionReviewTerm {
  from: string; to: string; cues: readonly string[];
  /** Literal evidence for the existing reading blocks high-confidence classification. */
  keepWhen?: readonly string[];
  en?: { from: string; to: string };
}
