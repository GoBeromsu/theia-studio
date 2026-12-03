/** Connection state for the prompt composer: a small adapter over the shared `useConnections()` store
 * (connections.ts, GET /editor/agents/connections), so a switch flipped in Settings > Agents is seen here at once.
 * When that route has no answer (older API) it falls back to the existing GET /editor/director/status
 * ({ providers: [{ id, label, available, detail }] }). Both are local reads: no provider is called.
 * The composer codes against `ConnectionView`, not against either route. */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api.ts';
import { useConnections } from './connections.ts';

export interface ConnectionView {
  id: string;
  label: string;
  /** Whose plan pays for it ("Claude", "ChatGPT"); '' when the server does not say. */
  subscription: string;
  /** Ready to take a request now: reachable AND switched on. */
  connected: boolean;
  installed: boolean;
  enabled: boolean;
  detail: string;
  /** What the owner should do to connect ("claude login"); '' when unknown. */
  loginHint: string;
}
export type ConnectionSource = 'connections' | 'status' | 'none';

const str = (v: unknown) => (typeof v === 'string' ? v : '');
/** Defensive read of either route's `providers`; null when the answer is not a provider list. */
export function toViews(v: unknown): ConnectionView[] | null {
  const list = (v as { providers?: unknown } | null)?.providers;
  if (!Array.isArray(list)) return null;
  return list.flatMap((x) => {
    const p = x as Record<string, unknown> | null;
    if (!p || typeof p.id !== 'string' || !p.id) return [];
    const available = p.available === true, enabled = p.enabled !== false;
    return [{
      id: p.id, label: str(p.label) || p.id, subscription: str(p.subscription), connected: available && enabled,
      installed: p.installed === undefined ? available : p.installed === true, enabled, detail: str(p.detail), loginHint: str(p.login_hint),
    }];
  });
}

/** `views` is null until an answer arrives or when neither route answers (the composer then trusts agent settings). */
export function useComposerConnections(): { views: ConnectionView[] | null; source: ConnectionSource; refresh: () => void } {
  const { data, refresh: reload } = useConnections();
  const [status, setStatus] = useState<ConnectionView[] | null>(null);
  const primary = useMemo(() => (data ? toViews(data) : null), [data]);
  useEffect(() => {
    if (primary) return;
    let live = true;
    api.get<unknown>('/editor/director/status').then((v) => { if (live) setStatus(toViews(v)); }).catch(() => { if (live) setStatus(null); });
    return () => { live = false; };
  }, [primary]);
  const refresh = useCallback(() => { void reload(); }, [reload]);
  return primary ? { views: primary, source: 'connections', refresh } : { views: status, source: status ? 'status' : 'none', refresh };
}
