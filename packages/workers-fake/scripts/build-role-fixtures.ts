// Regenerates contracts/fixtures/roles from one pipeline run of the 16 stubs (scripts/pipeline.ts):
//   pnpm --filter @studio/workers-fake fixtures:roles
// Copies every file the stubs wrote under cards/ (role files and the side files they reference: previews,
// compositions, caption files, tool placeholders) except per-attempt bookkeeping (checks.json, tool-checks.json,
// .done markers), and writes roles/index.json (role -> path, sha256).
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import type { Role } from "@studio/contracts";
import { canonicalJson } from "@studio/contracts/canonical";
import { ROLES_DIR, type RoleIndex } from "../src/harness.ts";
import { FIXTURE_DATA_DIR, runPipeline } from "./pipeline.ts";

const SKIP = new Set(["checks.json", "tool-checks.json", ".done"]);

// A clean public checkout omits role outputs. Never replace an existing user fixture tree during a test run.
const onlyMissing = process.argv.includes("--if-missing");
if (onlyMissing && existsSync(ROLES_DIR)) {
  if (lstatSync(ROLES_DIR).isSymbolicLink() || !existsSync(join(ROLES_DIR, "index.json"))) throw new Error("Existing role data is incomplete or linked; test setup will not overwrite it.");
  console.log("Using the existing role fixture index; no files changed.");
  process.exit(0);
}
const dataDir = FIXTURE_DATA_DIR;
mkdirSync(dataDir); // exclusive: never reuse another generator's data root
let workerRoot: string | undefined;
try {
  workerRoot = mkdtempSync(join(tmpdir(), "studio-role-workers-"));
  const { outputs } = await runPipeline(dataDir, onlyMissing ? "default" : undefined, workerRoot);
  const roles: RoleIndex["roles"] = {};
  for (const out of Object.values(outputs)) for (const o of out!.outputs) roles[o.role as Role] = { path: o.path, sha256: o.sha256 };
  // Exclusive mkdir also protects a tree created by another process while the mock pipeline ran.
  if (onlyMissing) mkdirSync(ROLES_DIR);
  else rmSync(ROLES_DIR, { recursive: true, force: true });
  cpSync(join(dataDir, "cards"), join(ROLES_DIR, "cards"), { recursive: true, filter: (src) => !SKIP.has(basename(src)) });
  const index: RoleIndex = {
    schema: "fixture-roles/1",
    description: "Every role of one W0b stub pipeline run on the 60 s fixture (packages/workers-fake/scripts/build-role-fixtures.ts). Paths are relative to a video data dir; source.recording is the manifest in ../recording-60s.json.",
    roles,
  };
  writeFileSync(join(ROLES_DIR, "index.json"), canonicalJson(index));
  console.log(`wrote ${Object.keys(roles).length} roles to ${ROLES_DIR}`);
} finally {
  if (workerRoot) rmSync(workerRoot, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
}
