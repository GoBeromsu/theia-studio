// Strict-mode schema of the thumbnail work call and the candidates/1 payload of thumb.candidates.
import type { Milliseconds } from "@studio/contracts";
import type { JsonSchema } from "../metadata/ws4c-kit.ts";

/** A/B/C: A is the primary thumbnail (thumbnails.set), B and C go to Studio test and compare (C6). */
export const SLOTS = ["a", "b", "c"] as const;
export const TEXT_MAX = 40;
/** YouTube's thumbnail upload limit. */
export const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;
export const FRAME_WIDTH = 1280;

/** thumb.candidates payload: what each candidate shows. Listing applies the thumbnail.pick selection. */
export interface ThumbPayload {
  frame_width: number;
  candidates: Record<string, { at_ms: Milliseconds; text: string; rationale: string }>;
}

export interface ThumbnailWork {
  candidates: { at_ms: number; text: string; rationale: string }[];
}

export const THUMBNAIL_WORK_SCHEMA: JsonSchema = {
  title: "ThumbnailWork",
  type: "object",
  additionalProperties: false,
  required: ["candidates"],
  properties: {
    candidates: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["at_ms", "text", "rationale"],
        properties: { at_ms: { type: "integer" }, text: { type: "string" }, rationale: { type: "string" } },
      },
    },
  },
};
