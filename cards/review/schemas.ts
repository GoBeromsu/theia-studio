// Rule set and the strict-mode schema of the review work call. The role files review.media_verdict and
// review.text_verdict are review-verdict/1 (contracts/schemas/review-verdict.schema.json).
import type { ReviewVerdict, Role } from "@studio/contracts";
import type { JsonSchema } from "../metadata/ws4c-kit.ts";

/** Bumped when the rule set changes, so an earlier media verdict is not reused across rule sets. */
export const RULES_VERSION = "review-rules/1";

export const MEDIA_ROLES = ["proxy", "edl.resolved"] as const satisfies readonly Role[];
export const TEXT_ROLES = ["captions.tracks", "thumb.candidates", "meta.candidates", "meta.localizations", "meta.pinned_comment"] as const satisfies readonly Role[];

/**
 * Rules the worker may report. Each becomes a HardBlocker whose scope is the rule prefix: privacy, credential and
 * policy get a yes/no owner decision; machine.* rules come only from the card's own deterministic checks.
 */
export const WORKER_RULES = [
  "privacy.face",
  "privacy.personal_info",
  "privacy.plate",
  "privacy.location",
  "credential.api_key",
  "credential.password",
  "policy.music_claim",
  "policy.misleading_metadata",
  "policy.community_guidelines",
  "policy.prompt_injection",
] as const;

/** review-verdict/1 is a contract schema (contracts/schemas/review-verdict.schema.json, change 014). */
export type { ReviewVerdict } from "@studio/contracts";
export type Finding = ReviewVerdict["findings"][number];

export interface ReviewWork {
  findings: { rule: (typeof WORKER_RULES)[number]; role: Role; at_ms: number | null; detail: string }[];
  rows: { kind: "media" | "text"; pass: boolean; severity: "blocker" | "major" | "minor"; detail: string }[];
  summary: string;
}

export const REVIEW_WORK_SCHEMA: JsonSchema = {
  title: "ReviewWork",
  type: "object",
  additionalProperties: false,
  required: ["findings", "rows", "summary"],
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["rule", "role", "at_ms", "detail"],
        properties: {
          rule: { type: "string", enum: [...WORKER_RULES] },
          role: { type: "string", enum: [...MEDIA_ROLES, ...TEXT_ROLES] },
          at_ms: { type: ["integer", "null"] },
          detail: { type: "string" },
        },
      },
    },
    rows: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "pass", "severity", "detail"],
        properties: { kind: { type: "string", enum: ["media", "text"] }, pass: { type: "boolean" }, severity: { type: "string", enum: ["blocker", "major", "minor"] }, detail: { type: "string" } },
      },
    },
    summary: { type: "string" },
  },
};
