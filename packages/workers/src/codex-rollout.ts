// Reads what `codex exec --json` does not report from the session rollout file (S1): the model, the rate limits
// and the tool list actually given to the model. Only those fields are parsed; nothing else is kept or logged.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { WorkerRateLimit } from "@studio/contracts";

export interface CodexRollout {
  path: string;
  model?: string;
  rateLimit?: WorkerRateLimit;
  /** Tool names given to the model: top-level `namespace.name` plus the code-mode nested `tools.<name>`. */
  tools: string[];
}

const pad = (v: number) => String(v).padStart(2, "0");

/** Finds `sessions/YYYY/MM/DD/rollout-*-<threadId>.jsonl` around `at` (local dates, one day either side). */
export function findRollout(threadId: string, at: Date = new Date(), codexHome: string = join(homedir(), ".codex")): string | undefined {
  if (!/^[0-9a-f-]{8,}$/i.test(threadId)) return undefined;
  const suffix = `-${threadId}.jsonl`;
  for (const offset of [0, -1, 1]) {
    const d = new Date(at.getTime() + offset * 86_400_000);
    const dir = join(codexHome, "sessions", String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
    if (!existsSync(dir)) continue;
    const hit = readdirSync(dir).find((f) => f.startsWith("rollout-") && f.endsWith(suffix));
    if (hit) return join(dir, hit);
  }
  return undefined;
}

interface RawWindow {
  used_percent?: unknown;
  window_minutes?: unknown;
  resets_at?: unknown;
}

/** rollout `token_count.rate_limits` -> WorkerRateLimit: the busiest window wins. */
export function codexRateLimit(raw: Record<string, unknown>): WorkerRateLimit | undefined {
  const windows = [raw.primary, raw.secondary].filter((w): w is RawWindow => typeof w === "object" && w !== null);
  if (windows.length === 0) return undefined;
  const pct = (w: RawWindow) => (typeof w.used_percent === "number" ? w.used_percent : 0);
  const w = windows.reduce((a, b) => (pct(b) > pct(a) ? b : a));
  const reached = raw.rate_limit_reached_type !== null && raw.rate_limit_reached_type !== undefined;
  const out: WorkerRateLimit = { status: reached || pct(w) >= 100 ? "rejected" : "allowed" };
  if (typeof w.resets_at === "number" && w.resets_at >= 0) out.resetsAt = Math.floor(w.resets_at);
  if (typeof w.window_minutes === "number") out.window = `${w.window_minutes}m`;
  if (typeof w.used_percent === "number") out.usedPercent = Math.min(100, Math.max(0, w.used_percent));
  return out;
}

const NESTED_TOOL_RE = /declare const tools: \{\s*([A-Za-z0-9_]+)\s*\(/g;

/** Tool names from a rollout `additional_tools` response item. */
export function codexToolNames(payload: Record<string, unknown>): string[] {
  const names: string[] = [];
  const visit = (tools: unknown, ns?: string) => {
    if (!Array.isArray(tools)) return;
    for (const t of tools as Array<Record<string, unknown>>) {
      const name = typeof t.name === "string" ? t.name : String(t.type ?? "?");
      if (t.type === "namespace") {
        visit(t.tools, name);
        continue;
      }
      names.push(ns ? `${ns}.${name}` : name);
      // Code mode exposes the other tools inside `exec` as `declare const tools: { name(...) }` blocks.
      if (typeof t.description === "string") {
        for (const m of t.description.matchAll(NESTED_TOOL_RE)) names.push(`tools.${m[1]}`);
      }
    }
  };
  visit(payload.tools);
  return [...new Set(names)];
}

export function parseRollout(path: string, text: string): CodexRollout {
  const out: CodexRollout = { path, tools: [] };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let ev: { type?: unknown; payload?: Record<string, unknown> };
    try {
      ev = JSON.parse(line) as typeof ev;
    } catch {
      continue;
    }
    const p = ev.payload;
    if (!p) continue;
    if (ev.type === "turn_context" && typeof p.model === "string") out.model = p.model;
    else if (ev.type === "event_msg" && p.type === "token_count" && p.rate_limits && typeof p.rate_limits === "object") {
      const rl = codexRateLimit(p.rate_limits as Record<string, unknown>);
      if (rl) out.rateLimit = rl;
    } else if (ev.type === "response_item" && p.type === "additional_tools") {
      out.tools = [...new Set([...out.tools, ...codexToolNames(p)])];
    }
  }
  return out;
}

export function readRollout(threadId: string, at?: Date, codexHome?: string): CodexRollout | undefined {
  const path = findRollout(threadId, at, codexHome);
  return path ? parseRollout(path, readFileSync(path, "utf8")) : undefined;
}
