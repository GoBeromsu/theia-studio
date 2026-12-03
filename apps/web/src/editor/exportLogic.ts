import type { EditorProject, EditorRender } from '../../../../contracts/editor.ts';

export type RenderStatus = EditorRender;
export type PublishMode = { mode: 'live' | 'simulation' | 'disabled'; message: string };
export type Receipt = { videoId: string; url: string | null; privacy: 'private'; simulated: boolean };

/** Persisted per project. `source` is the exact JSON of the snapshot; consent is never stored. */
export type Stored = {
  source: string;
  origin: string;
  renderId?: string;
  receipt?: Receipt;
  receiptRenderId?: string;
  title?: string;
  description?: string;
};

export const STORAGE_PREFIX = 'studio.export.v2:';

export function outputGeometry(project: Pick<EditorProject, 'aspect'>): { label: string; width: number; height: number } {
  if (project.aspect === '9:16') return { label: '9:16', width: 1080, height: 1920 };
  if (project.aspect === '1:1') return { label: '1:1', width: 1080, height: 1080 };
  return { label: '16:9', width: 1920, height: 1080 };
}

export type LoudnessTarget = -14 | -16 | -23;
/** Export-time loudness normalisation targets. `null` = off (the field is omitted from the project). */
export const LOUDNESS_OPTIONS: readonly { value: LoudnessTarget | null; label: string }[] = [
  { value: null, label: '끔' },
  { value: -14, label: '−14 LUFS · YouTube' },
  { value: -16, label: '−16 LUFS' },
  { value: -23, label: '−23 LUFS' },
];
export const isLoudnessTarget = (v: unknown): v is LoudnessTarget => v === -14 || v === -16 || v === -23;
/** Reads `project.loudness.targetLufs` without assuming the field exists in the contract yet; anything unexpected is "off". */
export function projectLoudness(project: unknown): LoudnessTarget | null {
  const t = (project as { loudness?: { targetLufs?: unknown } | null } | null)?.loudness?.targetLufs;
  return isLoudnessTarget(t) ? t : null;
}
/** `<select>` value <-> target. The empty string is "off". */
export const loudnessToValue = (v: LoudnessTarget | null): string => (v === null ? '' : String(v));
export function loudnessFromValue(value: string): LoudnessTarget | null {
  const n = value === '' ? null : Number(value);
  return isLoudnessTarget(n) ? n : null;
}
/** Edit-list downloads served by the editor API from the SAVED project; no id means nothing to download yet. */
export function interchangeUrl(projectId: string | undefined, format: 'otio' | 'edl'): string | null {
  return projectId ? `/api/editor/projects/${encodeURIComponent(projectId)}/export.${format}` : null;
}

/** Exact serialization; equality of this string is the only definition of "same snapshot". */
export const snapshotSource = (project: EditorProject): string => JSON.stringify(project);

export const storageKey = (projectId: string | undefined): string => STORAGE_PREFIX + (projectId || 'unsaved');

export function readStored(storage: Pick<Storage, 'getItem'> | null | undefined, key: string): Stored | null {
  try {
    const v = JSON.parse(storage?.getItem(key) ?? 'null') as Partial<Stored> | null;
    if (!v || typeof v.source !== 'string' || typeof v.origin !== 'string') return null;
    return v as Stored;
  } catch {
    return null;
  }
}

export function writeStored(storage: Pick<Storage, 'setItem' | 'removeItem'> | null | undefined, key: string, v: Stored | null): void {
  try {
    if (v) storage?.setItem(key, JSON.stringify(v));
    else storage?.removeItem(key);
  } catch {
    /* unavailable or full: jobs are simply not remembered */
  }
}

export type Restored = {
  renderId: string | null;
  receipt: Receipt | null;
  title?: string;
  description?: string;
  stale: boolean;
};

/** Only an exact source match on the same origin restores a render or receipt; anything else is stale. */
export function restore(stored: Stored | null, source: string, origin: string): Restored {
  if (!stored) return { renderId: null, receipt: null, stale: false };
  const base = { title: stored.title, description: stored.description };
  const exact = stored.source === source && stored.origin === origin;
  if (!exact) return { ...base, renderId: null, receipt: null, stale: !!(stored.renderId || stored.receipt) };
  const receipt = stored.receipt && stored.receiptRenderId === stored.renderId ? stored.receipt : null;
  return { ...base, renderId: stored.renderId ?? null, receipt, stale: false };
}

/** Understands `{error:{message}}`, `{error:"..."}`, `{message}` and plain text. */
export function errorText(status: number, body: string): string {
  try {
    const j = JSON.parse(body) as { error?: unknown; message?: unknown };
    const e = j.error;
    const m =
      (e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string' ? (e as { message: string }).message : undefined) ??
      (typeof e === 'string' ? e : undefined) ??
      (typeof j.message === 'string' ? j.message : undefined);
    if (m) return `${status} ${m}`;
  } catch {
    /* plain text */
  }
  return `${status} ${body.slice(0, 160) || 'error'}`;
}

export async function responseError(res: Pick<Response, 'status' | 'text'>): Promise<string> {
  try {
    return errorText(res.status, await res.text());
  } catch {
    return `${res.status}`;
  }
}

export function validReceipt(v: unknown): v is Receipt {
  const r = v as Receipt | null;
  return !!r && typeof r.videoId === 'string' && !!r.videoId && r.privacy === 'private' && typeof r.simulated === 'boolean' && (r.url === null || typeof r.url === 'string');
}

/** Poll a render until it leaves queued/rendering. Resolves when finished, aborted, or retries exhausted. */
export async function pollRender(opts: {
  id: string;
  signal: AbortSignal;
  fetchFn?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
  intervalMs?: number;
  maxFails?: number;
  onUpdate: (s: RenderStatus) => void;
  onError: (message: string | null, fatal: boolean) => void;
}): Promise<void> {
  const f = opts.fetchFn ?? fetch;
  const wait = opts.wait ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const max = opts.maxFails ?? 5;
  let fails = 0;
  while (!opts.signal.aborted) {
    try {
      const r = await f(`/api/editor/renders/${encodeURIComponent(opts.id)}`, { signal: opts.signal });
      if (!r.ok) throw new Error(await responseError(r));
      const s = (await r.json()) as RenderStatus;
      if (opts.signal.aborted) return;
      fails = 0;
      opts.onUpdate(s);
      opts.onError(null, false);
      if (s.status === 'ready' || s.status === 'failed') return;
      await wait(opts.intervalMs ?? 1000);
    } catch (e) {
      if (opts.signal.aborted) return;
      fails++;
      const fatal = fails >= max;
      opts.onError(`상태 조회 실패: ${e instanceof Error ? e.message : String(e)}${fatal ? '' : ' (재시도 중)'}`, fatal);
      if (fatal) return;
      await wait(2000 * fails);
    }
  }
}

/** A live link must be exactly https://www.youtube.com/watch?v=<videoId>. */
export function isLiveWatchUrl(url: string, videoId: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'www.youtube.com' && !u.port && !u.username && !u.password && u.pathname === '/watch' && u.searchParams.get('v') === videoId;
  } catch {
    return false;
  }
}

/** Simulated receipts have no link; live receipts have the exact watch link. */
export function receiptConsistent(r: Receipt): boolean {
  return r.simulated ? r.url === null : r.url !== null && isLiveWatchUrl(r.url, r.videoId);
}

/**
 * 'pending'  : mode unknown (status not resolved)
 * 'unknown'  : mode is disabled, so nothing can be confirmed or contradicted; keep the cache
 * 'ok' / 'mismatch' : receipt kind agrees / disagrees with the active mode (or is internally inconsistent)
 */
export function receiptVsMode(r: Receipt, mode: PublishMode['mode'] | null): 'pending' | 'unknown' | 'ok' | 'mismatch' {
  if (!receiptConsistent(r)) return 'mismatch';
  if (mode === null) return 'pending';
  if (mode === 'disabled') return 'unknown';
  return r.simulated === (mode === 'simulation') ? 'ok' : 'mismatch';
}
