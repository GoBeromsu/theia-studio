import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { WorkerSandbox } from "../gen/ts/index.ts";
import { mandatoryDenyRead, missingDenyRead } from "../src/worker.ts";
import { contractsDir, makeAjv, readJson, validatorFor } from "./helpers.ts";

const ajv = makeAjv();
const seed = readFileSync(join(contractsDir, "db/migrations/0001_init.sql"), "utf8");

describe("C3 WorkerSandbox.denyRead mandatory entries (S7, change 001)", () => {
  it("are the keychains, both CLI homes, the home credential paths, the secrets folder and the Chrome profile under data_root", () => {
    expect(mandatoryDenyRead("~/StudioData/")).toEqual([
      "~/Library/Keychains",
      "~/.codex",
      "~/.claude",
      "~/.ssh",
      "~/.aws",
      "~/.config/gcloud",
      "~/.config/gh",
      "~/.netrc",
      "~/.docker/config.json",
      "/Library/Keychains",
      "~/StudioData/secrets",
      "~/StudioData/chrome-profile",
    ]);
  });

  it("fits WorkerSandbox.denyRead without a cast", () => {
    const sandbox: WorkerSandbox = { network: "none", shell: false, writeRoot: "/w", readRoots: [], denyRead: mandatoryDenyRead("~/StudioData") };
    expect(missingDenyRead(sandbox, "~/StudioData")).toEqual([]);
  });

  it("uses the seeded data_root", () => {
    expect(seed).toContain(`('data_root', '"~/StudioData"'`);
  });

  it("flags each missing entry, so an adapter can refuse the request", () => {
    const all = mandatoryDenyRead("~/StudioData");
    expect(missingDenyRead({ denyRead: [...all, "/extra"] }, "~/StudioData")).toEqual([]);
    for (const entry of all) {
      expect(missingDenyRead({ denyRead: all.filter((p) => p !== entry) }, "~/StudioData")).toEqual([entry]);
    }
    expect(missingDenyRead({ denyRead: ["~/Library/Keychains"] }, "~/StudioData")).toHaveLength(all.length - 1);
    // Home paths stay ~-relative (expanded by the adapter at run time): no absolute home path is committed.
    expect(all.filter((p) => p.startsWith("/") && p !== "/Library/Keychains")).toEqual([]);
  });

  it("the valid WorkerRunRequest example carries every mandatory entry", () => {
    const req = readJson<{ sandbox: { denyRead: string[] } }>("examples/WorkerRunRequest/valid.json");
    expect(validatorFor(ajv, "WorkerRunRequest")(req)).toBe(true);
    expect(missingDenyRead(req.sandbox, "~/StudioData")).toEqual([]);
  });

  it("the schema rejects a denyRead with fewer than the five mandatory entries", () => {
    const req = readJson<{ sandbox: { denyRead: string[] } }>("examples/WorkerRunRequest/valid.json");
    const short = { ...req, sandbox: { ...req.sandbox, denyRead: req.sandbox.denyRead.slice(1) } };
    expect(validatorFor(ajv, "WorkerRunRequest")(short)).toBe(false);
  });
});
