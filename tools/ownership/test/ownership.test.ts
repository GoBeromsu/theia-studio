import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { run } from "../src/cli.ts";
import { checkImports, checkOwnership, globToRegExp, loadTable, ownersOf, workstreamsFromBranch } from "../src/rules.ts";

const table = loadTable();

/** Builds a sample statement at runtime so this file's own text holds no real import of a guarded module. */
const src = (before: string, spec: string, after: string) => `${before}"${spec}"${after}`;

describe("glob matching", () => {
  it("handles **, *, {a,b} and classes", () => {
    expect(globToRegExp("contracts/**").test("contracts/schemas/a.json")).toBe(true);
    expect(globToRegExp("apps/web/*").test("apps/web/package.json")).toBe(true);
    expect(globToRegExp("apps/web/*").test("apps/web/src/main.tsx")).toBe(false);
    expect(globToRegExp("cards/{cut,audio}/**").test("cards/audio/run.ts")).toBe(true);
    expect(globToRegExp("cards/{cut,audio}/**").test("cards/captions/run.ts")).toBe(false);
    expect(globToRegExp("contracts/changes/[0-9][0-9][0-9]-*.md").test("contracts/changes/004-add-role.md")).toBe(true);
    expect(globToRegExp("contracts/changes/[0-9][0-9][0-9]-*.md").test("contracts/changes/README.md")).toBe(false);
  });
});

describe("ownership table (plan 5.1)", () => {
  const cases: [string, string[]][] = [
    ["contracts/schemas/card-output.schema.json", ["W0a"]],
    ["contracts/fixtures/recording.json", ["W0b"]],
    ["apps/server/src/plugins.ts", ["W0a"]],
    ["apps/server/src/main.ts", ["WS1"]],
    ["apps/web/src/routes.tsx", ["W0a"]],
    ["apps/web/features/board/index.tsx", ["WS6a"]],
    ["apps/web/features/cut-timeline/index.tsx", ["WS6b"]],
    ["packages/youtube/src/interfaces/write.ts", ["W0a"]],
    ["packages/youtube/src/google/write.ts", ["WS5a"]],
    ["packages/youtube/fake/index.ts", ["W0b"]],
    ["packages/publishing/guard.ts", ["WS5a"]],
    ["packages/publishing/studio/driver.ts", ["WS5b"]],
    ["packages/insight/collect.ts", ["WS7a"]],
    ["packages/insight/patterns/titles.ts", ["WS7b"]],
    ["cards/cut/run.ts", ["W0b", "WS4a"]],
    ["cards/motion/run.ts", ["W0b", "WS4b"]],
    ["cards/review/run.ts", ["W0b", "WS4c"]],
    ["cards/listing/run.ts", ["W0b", "WS5b"]],
    ["tools/media/pyproject.toml", ["WS3"]],
    ["tools/motion/render.ts", ["WS4b"]],
    ["contracts/spikes/S4.md", ["W0a", "WS5a", "S4"]],
    ["docs/plan.md", ["orchestrator"]],
    ["docs/briefs/ws2.md", ["orchestrator"]],
    ["contracts/spikes/S4/run.sh", ["W0a", "S4", "WS5a"]],
    ["contracts/spikes/S5/shorts-probe.sh", ["W0a", "S5", "WS7a"]],
  ];
  for (const [path, owners] of cases) {
    it(`${path} -> ${owners.join(", ") || "nobody"}`, () => expect(ownersOf(path, table).sort()).toEqual([...owners].sort()));
  }

  it("each of the 16 card folders has exactly one wave-2 owner", () => {
    const cards = ["preflight", "cut", "transcript", "audio", "captions", "motion", "thumbnail", "metadata", "assemble", "review", "render", "upload", "listing", "shorts", "publish", "wrapup"];
    for (const card of cards) expect(ownersOf(`cards/${card}/run.ts`, table).filter((o) => o !== "W0b"), card).toHaveLength(1);
  });

  it("shared paths are open to every workstream", () => {
    expect(checkOwnership(["pnpm-lock.yaml", "contracts/changes/001-new-role.md"], ["WS2"], table)).toEqual([]);
    expect(checkOwnership(["contracts/changes/README.md"], ["WS2"], table)).toHaveLength(1);
  });

  it("reads workstreams from branch names", () => {
    expect(workstreamsFromBranch("GoBeromsu/w0a-contracts", table)).toEqual(["W0a"]);
    expect(workstreamsFromBranch("GoBeromsu/spike-s1-s7", table)).toEqual(["S1", "S7"]);
    expect(workstreamsFromBranch("feature/ws5a-guard", table)).toEqual(["WS5a"]);
    expect(workstreamsFromBranch("main", table)).toEqual([]);
  });
});

describe("rejects deliberately wrong changes", () => {
  it("W0b editing a frozen schema", () => {
    const v = checkOwnership(["contracts/fixtures/a.json", "contracts/schemas/card-output.schema.json"], ["W0b"], table);
    expect(v.map((x) => x.path)).toEqual(["contracts/schemas/card-output.schema.json"]);
  });
  it("WS1 editing the frozen plugins.ts and WS6a editing routes.tsx", () => {
    expect(checkOwnership(["apps/server/src/plugins.ts"], ["WS1"], table)).toHaveLength(1);
    expect(checkOwnership(["apps/web/src/routes.tsx"], ["WS6a"], table)).toHaveLength(1);
  });
  it("W0a touching a card or the plan", () => {
    expect(checkOwnership(["cards/cut/run.ts", "docs/plan.md"], ["W0a"], table)).toHaveLength(2);
  });
});

describe("import boundaries (plan 4.4)", () => {
  it("rejects googleapis outside packages/youtube", () => {
    expect(checkImports("packages/insight/collect.ts", src("import { google } from ", "googleapis", ";"), table)).toHaveLength(1);
    expect(checkImports("packages/youtube/src/google/read.ts", src("import { google } from ", "googleapis", ";"), table)).toEqual([]);
  });
  it("rejects the write side outside packages/publishing, by specifier or relative path", () => {
    expect(checkImports("packages/insight/a.ts", src("import type { YouTubeWrite } from ", "@studio/youtube/write", ";"), table)).toHaveLength(1);
    expect(checkImports("packages/engine/a.ts", src("const w = await import(", "@studio/youtube/google/write", ");"), table)).toHaveLength(1);
    expect(checkImports("packages/engine/src/a.ts", src("import ", "../../youtube/src/google/write.ts", ";"), table)).toHaveLength(1);
    expect(checkImports("packages/publishing/a.ts", src("import { x } from ", "@studio/youtube/google/write", ";"), table)).toEqual([]);
    expect(checkImports("packages/insight/a.ts", src("import { x } from ", "@studio/youtube", ";"), table)).toEqual([]);
  });
  it("rejects playwright outside publishing except web e2e", () => {
    expect(checkImports("tools/motion/render.ts", src("import { chromium } from ", "playwright", ";"), table)).toHaveLength(1);
    expect(checkImports("apps/web/e2e/board.spec.ts", src("import { test } from ", "@playwright/test", ";"), table)).toEqual([]);
    expect(checkImports("packages/publishing/studio/driver.ts", src("import { chromium } from ", "playwright", ";"), table)).toEqual([]);
  });
});

describe("CLI against a real git history", () => {
  const repo = mkdtempSync(join(tmpdir(), "ownership-"));
  const sh = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  sh("init", "-q", "-b", "main");
  sh("config", "user.email", "t@example.invalid");
  sh("config", "user.name", "t");
  write("contracts/schemas/card-output.schema.json", "{}\n");
  sh("add", ".");
  sh("commit", "-q", "-m", "base");
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("passes a W0b branch that only touches W0b paths", () => {
    sh("checkout", "-q", "-b", "me/w0b-stubs");
    write("cards/cut/run.ts", "export {};\n");
    write("contracts/fixtures/rec.json", "{}\n");
    sh("add", ".");
    sh("commit", "-q", "-m", "stub");
    const r = run([], repo);
    expect(r.out.join("\n")).toContain("ownership OK for W0b");
    expect(r.code).toBe(0);
  });

  it("fails the same branch after it edits a frozen schema and imports the write side", () => {
    write("contracts/schemas/card-output.schema.json", '{"changed":true}\n');
    write("cards/publish/run.ts", src("import type { YouTubeWrite } from ", "@studio/youtube/write", ";\n"));
    const r = run([], repo);
    const text = r.out.join("\n");
    expect(r.code).toBe(1);
    expect(text).toContain("W0b does not own contracts/schemas/card-output.schema.json (owner: W0a)");
    expect(text).toContain("[youtube-write-outside-publishing]");
  });

  it("refuses an unknown workstream", () => {
    expect(run(["--workstream", "WS9"], repo).code).toBe(1);
  });
});
