import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.ts';

/** One entry of GET /editor/fonts (owner TYPE). Unknown fields are ignored; `id` is what the contract stores. */
export interface FontItem { id: string; name: string; family: string; builtin: boolean; url?: string; familyId?: string; weight?: number; metricsUrl?: string }
export interface Fonts {
  /** false = the server has no font route (older API): font pickers hide. */
  ready: boolean;
  fonts: FontItem[];
  reload: () => Promise<void>;
}
export function readFonts(v: unknown): FontItem[] {
  const list = (v as { fonts?: unknown } | null)?.fonts;
  if (!Array.isArray(list)) return [];
  return list.flatMap((f): FontItem[] => {
    const o = f as Record<string, unknown> | null;
    if (!o || typeof o.id !== 'string' || !o.id) return [];
    const family = typeof o.family === 'string' && o.family ? o.family : typeof o.name === 'string' && o.name ? o.name : o.id;
    const weight = typeof o.weight === 'number' ? o.weight : undefined;
    return [{ id: o.id, name: typeof o.name === 'string' && o.name ? o.name : weight && weight !== 400 ? `${family} ${weight}` : family, family,
      builtin: typeof o.bundled === 'boolean' ? o.bundled : o.builtin !== false,
      ...(typeof o.url === 'string' ? { url: o.url } : {}), ...(typeof o.familyId === 'string' ? { familyId: o.familyId } : {}), ...(weight ? { weight } : {}),
      ...(typeof o.metricsUrl === 'string' ? { metricsUrl: o.metricsUrl } : {}) }];
  });
}
export function useFonts(): Fonts {
  const [fonts, setFonts] = useState<FontItem[]>([]), [ready, setReady] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const reload = useCallback(async () => {
    try {
      const list = readFonts(await api.get<unknown>('/editor/fonts'));
      if (alive.current) { setFonts(list); setReady(true); }
    } catch {
      if (alive.current) setReady(false);
    }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  return { ready, fonts, reload };
}
