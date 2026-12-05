/** The chat thread of one project: item shapes and its localStorage persistence (bounded, restored on reload).
 * Only what was shown is stored: text the owner typed, plain step lines and ids. No project content beyond that. */
import type { Bi } from './skillsClient.ts';

export type Mention = { kind: 'clip' | 'range' | 'time' | 'caption' | 'marker' | 'media'; label: string; clipId?: string; assetId?: string; startMs?: number; endMs?: number };
export type StepState = 'pending' | 'running' | 'done' | 'skipped' | 'failed';
export type ThreadStep = { key: string; title: Bi; status: StepState; summary: Bi; tool: string; args: string; /** An agent heading in a crew run. */ head?: boolean };
export type RunState = 'running' | 'ready' | 'failed' | 'cancelled' | 'interrupted';
export type ErrorAction = { type: 'settings' | 'details' | 'recheck' | 'import' } | { type: 'skill'; skill: string };
export type ThreadItem =
  | { id: string; kind: 'user'; text: string; mentions: Mention[] }
  | { id: string; kind: 'assistant'; text: Bi }
  | { id: string; kind: 'run'; source: 'skill' | 'crew' | 'local'; title: Bi; status: RunState; steps: ThreadStep[]; /** The text the owner sent that started this run (never the mentions): what "reuse" puts back in the composer. Absent for a run a button started. */ request?: string }
  | { id: string; kind: 'proposal'; summary: Bi; counts: Bi[]; draftId?: string }
  | { id: string; kind: 'error'; text: Bi; action?: ErrorAction }
  | { id: string; kind: 'offer'; auto: boolean };

export const THREAD_LIMIT = 200;
export const threadKey = (projectId: string) => 'theia:chat:v1:' + projectId;
export const AUTO_EDIT_KEY = 'theia:chat:auto-edit';
const KINDS = new Set(['user', 'assistant', 'run', 'proposal', 'error', 'offer']);

/** Restored items; a run that was still going when the page closed is shown as interrupted until the server says otherwise. */
export function loadThread(projectId: string): ThreadItem[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(threadKey(projectId)) || '[]');
    if (!Array.isArray(v)) return [];
    return (v.filter((x) => x && typeof x.id === 'string' && KINDS.has(x.kind)) as ThreadItem[]).slice(-THREAD_LIMIT)
      .map((x) => (x.kind === 'run' && x.status === 'running' ? { ...x, status: 'interrupted' as const, steps: x.steps.map((s) => (s.status === 'running' ? { ...s, status: 'pending' as const } : s)) } : x));
  } catch { return []; }
}
export function saveThread(projectId: string, items: readonly ThreadItem[]): void {
  try { localStorage.setItem(threadKey(projectId), JSON.stringify(items.slice(-THREAD_LIMIT))); } catch { /* private mode or full: the thread is session-only */ }
}
/** Replace the item with this id, or append it. Always bounded. */
export function upsert(items: readonly ThreadItem[], item: ThreadItem): ThreadItem[] {
  const at = items.findIndex((x) => x.id === item.id);
  const next = at < 0 ? [...items, item] : items.map((x, i) => (i === at ? item : x));
  return next.slice(-THREAD_LIMIT);
}
/** Replace or append a run, keeping the request that started it: progress updates do not carry it. */
export function upsertRun(items: readonly ThreadItem[], run: Extract<ThreadItem, { kind: 'run' }>): ThreadItem[] {
  const old = items.find((x) => x.id === run.id);
  const request = run.request ?? (old?.kind === 'run' ? old.request : undefined);
  return upsert(items, request ? { ...run, request } : run);
}
/** Browser preference shared by projects: start Auto edit when an import fills an empty timeline. Default on. */
export function autoEditOn(): boolean {
  try { return localStorage.getItem(AUTO_EDIT_KEY) !== 'off'; } catch { return true; }
}
export function setAutoEdit(on: boolean): void {
  try { localStorage.setItem(AUTO_EDIT_KEY, on ? 'on' : 'off'); } catch { /* session-only */ }
}
