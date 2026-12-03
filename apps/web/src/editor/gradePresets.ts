/**
 * Named grade presets, saved in this browser (localStorage `theia:grade-presets`) so they work across clips and projects.
 * A preset holds only the contract's grade fields (exposure, contrast, saturation, temperature, tint, lift) and an optional
 * built-in look id. No LUT files or colour-space transforms: the renderer has neither.
 */
import { useSyncExternalStore } from 'react';
import { GRADE_KEYS, activeGrade, clampGrade, validLook, type EditorGrade } from '../../../../contracts/editor-grade.ts';

export interface GradePreset { id: string; name: string; grade: EditorGrade; look: string | null }
export const GRADE_PRESETS_KEY = 'theia:grade-presets';
const NAME_MAX = 40;
const EMPTY: GradePreset[] = [];

export function sanitizePresets(raw: unknown): GradePreset[] {
  if (!Array.isArray(raw)) return [];
  const out: GradePreset[] = [];
  for (const p of raw) {
    if (!p || typeof p !== 'object') continue;
    const { id, name, grade, look } = p as Record<string, unknown>;
    if (typeof id !== 'string' || typeof name !== 'string' || !name.trim()) continue;
    out.push({ id, name: name.trim().slice(0, NAME_MAX), grade: activeGrade(clampGrade(grade as EditorGrade)) ?? {}, look: typeof look === 'string' && validLook(look) ? look : null });
  }
  return out;
}
function load(): GradePreset[] {
  try { return sanitizePresets(JSON.parse(localStorage.getItem(GRADE_PRESETS_KEY) ?? '[]')); } catch { return []; }
}
let cache: GradePreset[] | null = null;
const listeners = new Set<() => void>();
const get = () => (cache ??= load());
function subscribe(f: () => void) { listeners.add(f); return () => { listeners.delete(f); }; }
function put(next: GradePreset[]) {
  cache = next;
  try { localStorage.setItem(GRADE_PRESETS_KEY, JSON.stringify(next)); } catch { /* private mode: session only */ }
  listeners.forEach((f) => f());
}
const newId = () => `gp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

export function savePreset(name: string, grade: EditorGrade | null, look: string | null): GradePreset | null {
  const n = name.trim().slice(0, NAME_MAX);
  if (!n) return null;
  const p: GradePreset = { id: newId(), name: n, grade: activeGrade(clampGrade(grade)) ?? {}, look: look && validLook(look) ? look : null };
  put([...get(), p]);
  return p;
}
export function renamePreset(id: string, name: string): boolean {
  const n = name.trim().slice(0, NAME_MAX);
  if (!n || !get().some((p) => p.id === id)) return false;
  put(get().map((p) => (p.id === id ? { ...p, name: n } : p)));
  return true;
}
export function deletePreset(id: string): void { put(get().filter((p) => p.id !== id)); }
/** Full grade (every key, zeros included) so applying a preset fully replaces the clip's grade. */
export function presetGrade(p: GradePreset): Required<EditorGrade> {
  return Object.fromEntries(GRADE_KEYS.map((k) => [k, p.grade[k] ?? 0])) as Required<EditorGrade>;
}
/** Test hook: forget the in-memory cache. */
export function _resetGradePresetCache(): void { cache = null; }

export function useGradePresets() {
  const presets = useSyncExternalStore(subscribe, get, () => EMPTY);
  return { presets, save: savePreset, rename: renamePreset, remove: deletePreset };
}
