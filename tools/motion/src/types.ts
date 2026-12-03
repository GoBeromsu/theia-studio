// Motion spec is tool-local; C9 input and output types come from the contracts bundle.
import type { FileRef } from "@studio/contracts";
import type { ToolMotionRenderOut as MotionRenderOut } from "@studio/contracts";
export type { ToolMotionRenderIn as MotionRenderIn, ToolMotionRenderOut as MotionRenderOut } from "@studio/contracts";

export type MotionTemplate = "lower_third" | "keyword_pop" | "callout";

/** motion-spec/1 */
export interface MotionSpec {
  schema: "motion-spec/1";
  template: MotionTemplate;
  headline: string;
  subline: string | null;
  /** #RRGGBB, upper case */
  accent: string;
  /** #RRGGBB, upper case */
  text_color: string;
  width: number;
  height: number;
  fps: 24 | 25 | 30 | 50 | 60;
  duration_ms: number;
}

export type MotionToolResult = { exitCode: 0 | 2; output: MotionRenderOut; reused: boolean } | { exitCode: 1; error: string };

/** The `.done` marker: tool-done/1 with the tool name `motion-render` (C9 conventions). */
export interface MotionDone {
  schema: "tool-done/1";
  tool: "motion-render";
  input_sha256: string;
  exit_code: 0 | 2;
  outputs: FileRef[];
  /** Failed machine-check lines (change 018); empty when exit_code is 0. */
  failures: string[];
}
