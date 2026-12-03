// C9 media tool I/O. Tools live in tools/media (Python, uv; WS3) and are called as
//   uv run --directory tools/media studio-tool <name> --in in.json --out out.json
// exit 0 = success, 2 = check failed, 1 = error. Every run leaves a tool-done/1 `.done` marker in out_dir.
// STUDIO_TOOLS=fixture|real selects fixed results or the real tools.
import type {
  ToolAudioProcessIn,
  ToolAudioProcessOut,
  ToolBgmMixIn,
  ToolBgmMixOut,
  ToolCaptionFileIn,
  ToolCaptionFileOut,
  ToolDetectPausesIn,
  ToolDetectPausesOut,
  ToolDiarizeIn,
  ToolDiarizeOut,
  ToolExtractFramesIn,
  ToolExtractFramesOut,
  ToolLoudnessMeasureIn,
  ToolLoudnessMeasureOut,
  ToolName,
  ToolProbeIn,
  ToolProbeOut,
  ToolRenderIn,
  ToolRenderOut,
  ToolMotionRenderIn,
  ToolMotionRenderOut,
  ToolTranscribeIn,
  ToolTranscribeOut,
} from "../gen/ts/index.ts";

/** Input and output type per tool name; keys equal the ToolName enum (checked below). */
export interface ToolIO {
  probe: { in: ToolProbeIn; out: ToolProbeOut };
  transcribe: { in: ToolTranscribeIn; out: ToolTranscribeOut };
  diarize: { in: ToolDiarizeIn; out: ToolDiarizeOut };
  "detect-pauses": { in: ToolDetectPausesIn; out: ToolDetectPausesOut };
  "loudness-measure": { in: ToolLoudnessMeasureIn; out: ToolLoudnessMeasureOut };
  "audio-process": { in: ToolAudioProcessIn; out: ToolAudioProcessOut };
  "bgm-mix": { in: ToolBgmMixIn; out: ToolBgmMixOut };
  render: { in: ToolRenderIn; out: ToolRenderOut };
  "motion-render": { in: ToolMotionRenderIn; out: ToolMotionRenderOut };
  "extract-frames": { in: ToolExtractFramesIn; out: ToolExtractFramesOut };
  "caption-file": { in: ToolCaptionFileIn; out: ToolCaptionFileOut };
}

// Compile-time proof that ToolIO covers exactly the ToolName enum.
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const toolIoCoversToolNames: Exact<keyof ToolIO, ToolName> = true;
void toolIoCoversToolNames;

export type ToolCallResult<O> =
  | { exitCode: 0; output: O }
  | { exitCode: 2; output: O }
  | { exitCode: 1; error: string };

/** CardContext.tools (C8): the only way a card reaches media tools. */
export interface MediaTools {
  run<N extends ToolName>(name: N, input: ToolIO[N]["in"], opts?: { signal?: AbortSignal }): Promise<ToolCallResult<ToolIO[N]["out"]>>;
}
