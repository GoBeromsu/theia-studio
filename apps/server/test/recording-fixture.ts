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
      execFileSync("say", ["-v", "Samantha", "-r", "85", "-o", voice, [
        "See the red bar on the left.", "A blue bar is on the right.",
        "Two white dots move past it.", "One dot slides to the top.",
        "The next one stays down low.", "A green ring comes into view.",
        "It moves from side to side.", "Now the ring meets the line.",
        "The last dot leaves the frame."
      ].join(" [[slnc 1100]] ")]);
      input = ["-i", voice];
    }
    const picture = kind === "narration" ? "testsrc2=size=640x360" : "color=c=blue:size=640x360";
    execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", `${picture}:rate=15:duration=${seconds}`,
      ...input, "-map", "0:v:0", "-map", "1:a:0", "-af", "apad", "-t", String(seconds), "-c:v", "libx264", "-preset", "ultrafast", "-threads:v", "1", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-threads:a", "1", "-ar", "48000", "-ac", "1", "-b:a", "48k", "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:a", "+bitexact", file]);
    return cached = file;
  };
}
