// Ownership and import-boundary rules (plan 4.4, 5.1). Pure functions; the CLI feeds them git data.
import { readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface WorkstreamRule {
  name: string;
  owns: string[];
  except: string[];
  note?: string;
}

export interface ImportRule {
  id: string;
  description: string;
  specifiers: string[];
  resolvedPaths: string[];
  allow: string[];
}

export interface OwnershipTable {
  workstreams: Record<string, WorkstreamRule>;
  shared: string[];
  imports: ImportRule[];
}

export const TABLE_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../ownership.json");

export function loadTable(path: string = TABLE_PATH): OwnershipTable {
  return JSON.parse(readFileSync(path, "utf8")) as OwnershipTable;
}

const regexCache = new Map<string, RegExp>();

/** Glob -> RegExp. Supports ** (any depth), * (one segment), ? , {a,b}, [..] classes. Paths are POSIX, repo-relative. */
export function globToRegExp(glob: string): RegExp {
  const cached = regexCache.get(glob);
  if (cached) return cached;
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const slash = glob[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end < 0) throw new Error(`unclosed { in ${glob}`);
      re += `(?:${glob.slice(i + 1, end).split(",").map((alt) => globToRegExp(alt).source.slice(1, -1)).join("|")})`;
      i = end;
    } else if (c === "[") {
      const end = glob.indexOf("]", i);
      if (end < 0) throw new Error(`unclosed [ in ${glob}`);
      re += glob.slice(i, end + 1);
      i = end;
    } else {
      re += c.replace(/[.+^$()|\\]/g, "\\$&");
    }
  }
  const out = new RegExp(`^${re}$`);
  regexCache.set(glob, out);
  return out;
}

export function matchesAny(path: string, globs: string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(path));
}

/** Workstream ids owning a path (excluding shared paths). */
export function ownersOf(path: string, table: OwnershipTable): string[] {
  return Object.entries(table.workstreams)
    .filter(([, rule]) => matchesAny(path, rule.owns) && !matchesAny(path, rule.except))
    .map(([id]) => id);
}

export function isOwnedBy(path: string, workstreams: string[], table: OwnershipTable): boolean {
  if (matchesAny(path, table.shared)) return true;
  const owners = ownersOf(path, table);
  return workstreams.some((ws) => owners.includes(ws));
}

/** Workstream ids named in a branch, e.g. GoBeromsu/w0a-contracts -> [W0a], spike-s1-s7 -> [S1, S7]. */
export function workstreamsFromBranch(branch: string, table: OwnershipTable): string[] {
  const byLower = new Map(Object.keys(table.workstreams).map((id) => [id.toLowerCase(), id]));
  const found: string[] = [];
  for (const token of branch.toLowerCase().split(/[/_.-]+/)) {
    const id = byLower.get(token);
    if (id && !found.includes(id)) found.push(id);
  }
  return found;
}

export interface Violation {
  kind: "ownership" | "import";
  path: string;
  message: string;
}

export function checkOwnership(paths: string[], workstreams: string[], table: OwnershipTable): Violation[] {
  for (const ws of workstreams) if (!table.workstreams[ws]) throw new Error(`unknown workstream ${ws}`);
  const violations: Violation[] = [];
  for (const path of paths) {
    if (isOwnedBy(path, workstreams, table)) continue;
    const owners = ownersOf(path, table);
    violations.push({
      kind: "ownership",
      path,
      message: `${workstreams.join(",")} does not own ${path} (owner: ${owners.length > 0 ? owners.join(", ") : "nobody"})`,
    });
  }
  return violations;
}

const IMPORT_RE = /(?:\bimport\s+(?:type\s+)?(?:[\w*{}\s,$]+\s+from\s+)?|\bexport\s+(?:type\s+)?[\w*{}\s,$]+\s+from\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)["'`]([^"'`]+)["'`]/g;
export const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/;

export function importSpecifiers(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(IMPORT_RE)) out.push(m[1]!);
  return out;
}

/** Import-boundary violations in one source file (path repo-relative). */
export function checkImports(path: string, source: string, table: OwnershipTable): Violation[] {
  const violations: Violation[] = [];
  for (const spec of importSpecifiers(source)) {
    const resolved = spec.startsWith(".") ? posix.normalize(posix.join(posix.dirname(path), spec)) : null;
    for (const rule of table.imports) {
      const hit =
        rule.specifiers.some((s) => new RegExp(s).test(spec)) ||
        (resolved !== null && matchesAny(resolved, rule.resolvedPaths));
      if (hit && !matchesAny(path, rule.allow)) {
        violations.push({ kind: "import", path, message: `${path} imports "${spec}": ${rule.description} [${rule.id}]` });
      }
    }
  }
  return violations;
}

export function readSource(repoRoot: string, path: string): string {
  return readFileSync(join(repoRoot, path), "utf8");
}
