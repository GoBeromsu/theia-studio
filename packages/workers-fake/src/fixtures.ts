// Paths into contracts/fixtures (W0b). contracts/package.json does not export the fixtures, so they are read
// from the repository checkout.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
export const fixturesDir = join(repoRoot, "contracts", "fixtures");

export function readFixture<T>(rel: string): T {
  return JSON.parse(readFileSync(join(fixturesDir, rel), "utf8")) as T;
}

/** contracts/fixtures/recording-60s.json: the 60 s recording lives in git-ignored media/, only its manifest is committed. */
export interface RecordingManifest {
  schema: "fixture-recording/1";
  path: string;
  sha256: string;
  bytes: number;
  duration_ms: number;
  source: string;
  companions: { path: string; sha256: string; description: string }[];
}

export const recordingManifest = (): RecordingManifest => readFixture<RecordingManifest>("recording-60s.json");
