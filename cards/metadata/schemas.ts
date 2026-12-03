// YouTube limits, the candidates/1 payload and the strict-mode schema of the metadata work call. The role files
// are contract schemas: meta.localizations (meta-localizations/1), meta.pinned_comment (meta-pinned-comment/1),
// meta.candidates (candidates/1) and meta.studio_plan (studio-plan/1).
import type { LanguageTag } from "@studio/contracts";
import type { JsonSchema } from "./ws4c-kit.ts";

/** YouTube limits the metadata card checks (Data API videos resource; Studio end screen). */
export const LIMITS = {
  title: 100,
  description: 5000,
  /** Sum of tag lengths plus one separator per tag; YouTube rejects more than 500. */
  tags_total: 500,
  pinned_comment: 10000,
  end_screen: 4,
} as const;

export const END_SCREEN_KINDS = ["video", "playlist", "subscribe", "best_for_viewer"] as const;

/** candidates/1 payload of meta.candidates; listing (description, tags, default_title) and shorts read it. */
export interface MetaPayload {
  description: string;
  tags: string[];
  default_title: string;
  language: LanguageTag;
}

/** meta-localizations/1 and meta-pinned-comment/1 are contract schemas (contracts/schemas, change 014). */
export type { MetaLocalizations, MetaPinnedComment } from "@studio/contracts";

/** Output of the metadata work call. */
export interface MetadataWork {
  titles: string[];
  description: string;
  tags: string[];
  pinned_comment: string;
  localizations: { language: string; titles: string[]; description: string }[];
  end_screen: { kind: (typeof END_SCREEN_KINDS)[number]; target: string | null }[];
}

export const METADATA_WORK_SCHEMA: JsonSchema = {
  title: "MetadataWork",
  type: "object",
  additionalProperties: false,
  required: ["titles", "description", "tags", "pinned_comment", "localizations", "end_screen"],
  properties: {
    titles: { type: "array", items: { type: "string" } },
    description: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    pinned_comment: { type: "string" },
    localizations: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["language", "titles", "description"],
        properties: { language: { type: "string" }, titles: { type: "array", items: { type: "string" } }, description: { type: "string" } },
      },
    },
    end_screen: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "target"],
        properties: { kind: { type: "string", enum: [...END_SCREEN_KINDS] }, target: { type: ["string", "null"] } },
      },
    },
  },
};
