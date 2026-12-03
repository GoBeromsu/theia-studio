#!/usr/bin/env node
// Ownership checker CLI (plan 4.4): fails when a change touches a path its workstream does not own, or crosses an
// import boundary. Usage:
//   pnpm ownership [--workstream W0a[,S1]] [--base main] [--files a b c] [--all-imports]
// Without --files it checks every path changed since the merge base with --base (default main), plus staged,
// unstaged and untracked files. Without --workstream it reads STUDIO_WORKSTREAM or the branch name.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SOURCE_FILE_RE, checkImports, checkOwnership, loadTable, readSource, workstreamsFromBranch, type Violation } from "./rules.ts";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);

export interface CliResult {
  code: number;
  out: string[];
}

export function run(argv: string[], cwd: string = process.cwd()): CliResult {
  const out: string[] = [];
  const opt = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const table = loadTable();
  const repoRoot = git(["rev-parse", "--show-toplevel"], cwd);
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);

  const wsArg = opt("--workstream") ?? process.env.STUDIO_WORKSTREAM;
  const workstreams = wsArg ? wsArg.split(",").map((s) => s.trim()).filter(Boolean) : workstreamsFromBranch(branch, table);
  if (workstreams.length === 0) {
    out.push(`ownership: cannot tell the workstream of branch "${branch}"; pass --workstream <id> (${Object.keys(table.workstreams).join(", ")})`);
    return { code: 1, out };
  }
  const unknown = workstreams.filter((ws) => !table.workstreams[ws]);
  if (unknown.length > 0) {
    out.push(`ownership: unknown workstream ${unknown.join(", ")}`);
    return { code: 1, out };
  }

  let files: string[];
  const filesAt = argv.indexOf("--files");
  if (filesAt >= 0) {
    files = argv.slice(filesAt + 1).filter((a) => !a.startsWith("--"));
  } else {
    const base = opt("--base") ?? "main";
    const mergeBase = git(["merge-base", base, "HEAD"], repoRoot);
    files = [
      ...lines(git(["diff", "--name-only", "--no-renames", `${mergeBase}..HEAD`], repoRoot)),
      ...lines(git(["diff", "--name-only", "--no-renames", "HEAD"], repoRoot)),
      ...lines(git(["ls-files", "--others", "--exclude-standard"], repoRoot)),
    ];
  }
  files = [...new Set(files)].sort();

  const violations: Violation[] = checkOwnership(files, workstreams, table);
  const importTargets = argv.includes("--all-imports")
    ? [...new Set([...lines(git(["ls-files"], repoRoot)), ...lines(git(["ls-files", "--others", "--exclude-standard"], repoRoot))])]
    : files;
  for (const path of importTargets) {
    if (!SOURCE_FILE_RE.test(path) || !existsSync(join(repoRoot, path))) continue;
    violations.push(...checkImports(path, readSource(repoRoot, path), table));
  }

  if (violations.length > 0) {
    out.push(`ownership FAILED for ${workstreams.join(",")} on ${branch}: ${violations.length} violation(s) in ${files.length} changed file(s)`);
    for (const v of violations) out.push(`  [${v.kind}] ${v.message}`);
    return { code: 1, out };
  }
  out.push(`ownership OK for ${workstreams.join(",")} on ${branch}: ${files.length} changed file(s), all owned; import boundaries respected`);
  return { code: 0, out };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = run(process.argv.slice(2));
  for (const line of result.out) (result.code === 0 ? console.log : console.error)(line);
  process.exit(result.code);
}
