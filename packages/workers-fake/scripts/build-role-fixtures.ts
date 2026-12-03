// Regenerates contracts/fixtures/roles from one pipeline run of the 16 stubs (scripts/pipeline.ts):
//   pnpm --filter @studio/workers-fake fixtures:roles
// Copies every file the stubs wrote under cards/ (role files and the side files they reference: previews,
// compositions, caption files, tool placeholders) except per-attempt bookkeeping (checks.json, tool-checks.json,
// .done markers), and writes roles/index.json (role -> path, sha256).
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Role } from "@studio/contracts";
import { canonicalJson } from "@studio/contracts/canonical";
import { ROLES_DIR, type RoleIndex } from "../src/harness.ts";
import { FIXTURE_DATA_DIR, runPipeline } from "./pipeline.ts";

const SKIP = new Set(["checks.json", "tool-checks.json", ".done"]);

const dataDir = FIXTURE_DATA_DIR;
mkdirSync(dataDir);
try {
  const { outputs } = await runPipeline(dataDir);
  const roles: RoleIndex["roles"] = {};
  for (const out of Object.values(outputs)) for (const o of out!.outputs) roles[o.role as Role] = { path: o.path, sha256: o.sha256 };
  rmSync(ROLES_DIR, { recursive: true, force: true });
  cpSync(join(dataDir, "cards"), join(ROLES_DIR, "cards"), { recursive: true, filter: (src) => !SKIP.has(basename(src)) });
  const index: RoleIndex = {
    schema: "fixture-roles/1",
    description: "Every role of one W0b stub pipeline run on the 60 s fixture (packages/workers-fake/scripts/build-role-fixtures.ts). Paths are relative to a video data dir; source.recording is the manifest in ../recording-60s.json.",
    roles,
  };
  writeFileSync(join(ROLES_DIR, "index.json"), canonicalJson(index));
  console.log(`wrote ${Object.keys(roles).length} roles to ${ROLES_DIR}`);
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
