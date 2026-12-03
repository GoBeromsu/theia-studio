import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectFile } from '../../../../contracts/editor.ts';
import { api } from '../lib/api.ts';

/** Project history (apps/server/src/editor/versions.ts). */
export type VersionReason = 'manual' | 'auto' | 'agent' | 'before-restore' | 'restore' | 'render';
export interface ProjectDiff { durationMs: number; seconds: number; same: boolean; lines: string[] }
export interface ProjectVersion {
  id: string; hash: string; at: string; reason: VersionReason; label?: string; revision: number; title: string; durationMs: number;
  counts: { clips: number; captions: number; graphics: number; markers: number; music: number };
  diff: ProjectDiff;
}
export const REASON_LABEL: Record<VersionReason, string> = { manual: '저장', auto: '자동', agent: '에이전트', 'before-restore': '되돌리기 전', restore: '되돌림', render: '내보내기' };
export interface Versions {
  /** false = no history route (older API): the 기록 button hides. */
  ready: boolean;
  versions: ProjectVersion[];
  reload: () => Promise<void>;
  /** Snapshot of the SAVED project (the caller flushes first). Never rejects: history must not block an edit; null = not taken. */
  snapshot: (reason: 'manual' | 'agent' | 'render' | 'restore', label?: string) => Promise<ProjectVersion | null>;
  /** Server restore: snapshots the current saved state first. Rejects with the server's message. */
  restore: (versionId: string, revision: number) => Promise<ProjectFile>;
  remove: (versionId: string) => Promise<void>;
}
export function useVersions(projectId: string | undefined): Versions {
  const [versions, setVersions] = useState<ProjectVersion[]>([]), [ready, setReady] = useState(false);
  const alive = useRef(true), seq = useRef(0), id = useRef(projectId);
  id.current = projectId;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const reload = useCallback(async () => {
    const n = ++seq.current, pid = id.current;
    if (!pid) return;
    try {
      const r = await api.get<{ versions?: ProjectVersion[] }>(`/editor/projects/${pid}/versions`);
      if (alive.current && n === seq.current) { setVersions(Array.isArray(r?.versions) ? r.versions : []); setReady(Array.isArray(r?.versions)); }
    } catch {
      if (alive.current && n === seq.current) { setVersions([]); setReady(false); }
    }
  }, []);
  useEffect(() => { setVersions([]); void reload(); }, [reload, projectId]);
  const snapshot = useCallback<Versions['snapshot']>(async (reason, label) => {
    const pid = id.current;
    if (!pid) return null;
    try {
      const r = await api.post<{ version: ProjectVersion }>(`/editor/projects/${pid}/versions`, { reason, ...(label?.trim() ? { label: label.trim().slice(0, 60) } : {}) });
      void reload();
      return r.version ?? null;
    } catch {
      return null;
    }
  }, [reload]);
  const restore = useCallback<Versions['restore']>(async (versionId, revision) => {
    const r = await api.post<{ file: ProjectFile }>(`/editor/projects/${id.current}/versions/${versionId}/restore`, { revision });
    void reload();
    return r.file;
  }, [reload]);
  const remove = useCallback<Versions['remove']>(async (versionId) => {
    await api.delete(`/editor/projects/${id.current}/versions/${versionId}`);
    void reload();
  }, [reload]);
  return { ready, versions, reload, snapshot, restore, remove };
}
/** "방금", "3분 전", "2시간 전", "어제", then the date. */
export function timeAgo(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return '방금';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}분 전`;
  if (s < 86400) return `${Math.round(s / 3600)}시간 전`;
  if (s < 172800) return '어제';
  const d = new Date(t);
  return `${d.getMonth() + 1}월 ${d.getDate()}일`;
}
