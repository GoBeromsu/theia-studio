// The default note path and the strict-mode schema of the wrapup work call. The role files are contract schemas:
// report (wrapup-report/1) and archive (archive/1); the order history is CardContext.history (C8, change 014).
import type { RelPath, WrapupReport } from "@studio/contracts";
import type { JsonSchema } from "../metadata/ws4c-kit.ts";

export const DEFAULT_NOTE_PATH: RelPath = "cards/wrapup/project-note.md";

/** wrapup-report/1 and archive/1 are contract schemas (contracts/schemas, change 014). */
export type { ArchiveManifest, WrapupReport } from "@studio/contracts";
export type ReportOrder = NonNullable<WrapupReport["orders"]>[number];
export type ReportVerdict = WrapupReport["review"]["media"];

export interface WrapupWork {
  summary: string;
  lessons: string[];
}

export const WRAPUP_WORK_SCHEMA: JsonSchema = {
  title: "WrapupWork",
  type: "object",
  additionalProperties: false,
  required: ["summary", "lessons"],
  properties: { summary: { type: "string" }, lessons: { type: "array", items: { type: "string" } } },
};
