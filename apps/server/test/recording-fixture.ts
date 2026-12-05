import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Test-only input, never the IC1 reference recording. Make it once per suite in private temporary storage.
export function recordingFixture(kind: "upload" | "tone" | "narration" = "tone"): () => string {
  let dir: string | undefined, cached: string | undefined;
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
  return () => {
    if (cached) return cached;
    dir ??= mkdtempSync(join(tmpdir(), "studio-test-recording-"));
    const seconds = kind === "upload" ? 1 : 60;
    const file = join(dir, `synthetic-${kind}-${seconds}s.mp4`);
    let input = ["-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${seconds}`];
    if (kind === "narration") {
      // The real MLX pipeline is macOS-only. Speak our own words locally, with breaks for its pause detector.
      const voice = join(dir, "narration.aiff");
      execFileSync("say", ["-v", "Samantha", "-r", "145", "-o", voice, [
        "Watch the colored bars on the screen. Two bright shapes are moving across the lower edge. Follow the first one until it reaches the corner.",
        "Now look at the center of the picture. The blue and green bands stay in place while a small circle travels from left to right.",
        "The next part of the recording shows the same chart a little later. Notice how the moving marks stand out against the still background.",
        "Look once more at the edge of the frame. This simple pattern gives us a clear picture to cut, caption, and render for the final review."
      ].join(" [[slnc 900]] ")]);
      input = ["-i", voice];
    }
    const picture = kind === "narration" ? "testsrc2=size=640x360" : "color=c=blue:size=640x360";
    execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", `${picture}:rate=15:duration=${seconds}`,
      ...input, "-map", "0:v:0", "-map", "1:a:0", "-af", "apad", "-t", String(seconds), "-c:v", "libx264", "-preset", "ultrafast", "-threads:v", "1", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-threads:a", "1", "-ar", "48000", "-ac", "1", "-b:a", "48k", "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:a", "+bitexact", file]);
    return cached = file;
  };
}
