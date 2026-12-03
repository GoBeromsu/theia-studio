import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.ts';

/** Preset library (apps/server/src/editor/presets.ts). */
export type PresetKind = 'audio-fx' | 'grade' | 'caption-style' | 'graphic-style' | 'export' | 'style-profile';
export const PRESET_KINDS: readonly PresetKind[] = ['audio-fx', 'grade', 'caption-style', 'graphic-style', 'style-profile', 'export'];
export const PRESET_KIND_LABEL: Record<PresetKind, string> = { 'audio-fx': '오디오', grade: '색', 'caption-style': '자막', 'graphic-style': '그래픽', 'style-profile': '스타일', export: '내보내기' };
export interface Preset { id: string; kind: PresetKind; name: string; value: Record<string, unknown>; builtin: boolean; tooltip?: string; createdAt?: string; updatedAt?: string }
export interface Presets {
  /** false = no preset route (older API) or still loading: preset controls hide. */
  ready: boolean;
  presets: Preset[];
  reload: () => Promise<void>;
  /** Each rejects with the server's Korean message (name taken, built-in…); the caller toasts it. */
  save: (name: string, value: Record<string, unknown>, kind?: PresetKind) => Promise<Preset>;
  rename: (preset: Pick<Preset, 'id' | 'kind'>, name: string) => Promise<Preset>;
  update: (preset: Pick<Preset, 'id' | 'kind'>, value: Record<string, unknown>) => Promise<Preset>;
  remove: (preset: Pick<Preset, 'id' | 'kind'>) => Promise<void>;
}
const isPreset = (p: unknown): p is Preset => !!p && typeof (p as Preset).id === 'string' && typeof (p as Preset).name === 'string' && typeof (p as Preset).kind === 'string';
/** Saved presets of one kind (or every kind when omitted). Every usePresets instance reloads when any of them writes. */
export function usePresets(kind?: PresetKind): Presets {
  const [presets, setPresets] = useState<Preset[]>([]), [ready, setReady] = useState(false);
  const alive = useRef(true), seq = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const reload = useCallback(async () => {
    const n = ++seq.current;
    try {
      const r = await api.get<{ presets?: unknown[] }>(`/editor/presets${kind ? `?kind=${kind}` : ''}`);
      if (alive.current && n === seq.current) { setPresets(Array.isArray(r?.presets) ? r.presets.filter(isPreset) : []); setReady(Array.isArray(r?.presets)); }
    } catch {
      if (alive.current && n === seq.current) setReady(false);
    }
  }, [kind]);
  useEffect(() => {
    void reload();
    const on = () => void reload();
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, [reload]);
  const told = () => window.dispatchEvent(new Event(EVENT));
  const path = (p: Pick<Preset, 'id' | 'kind'>) => `/editor/presets/${p.kind}/${encodeURIComponent(p.id)}`;
  return {
    ready, presets, reload,
    save: async (name, value, k = kind) => {
      if (!k) throw new Error('프리셋 종류가 없습니다');
      const r = await api.post<{ preset: Preset }>('/editor/presets', { kind: k, name: name.trim(), value });
      told();
      return r.preset;
    },
    rename: async (p, name) => { const r = await api.put<{ preset: Preset }>(path(p), { name: name.trim() }); told(); return r.preset; },
    update: async (p, value) => { const r = await api.put<{ preset: Preset }>(path(p), { value }); told(); return r.preset; },
    remove: async (p) => { await api.delete(path(p)); told(); },
  };
}
const EVENT = 'cutroom:presets';
