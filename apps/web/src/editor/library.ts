import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { EditorAsset } from '../../../../contracts/editor.ts';
import { api, ApiError } from '../lib/api.ts';

/** Media library folders (labels on assets; apps/server/src/editor/library.ts). */
export interface FolderRow { path: string; name: string; depth: number; count: number; total: number }
export interface ImportJob {
  id: string; status: 'running' | 'done' | 'failed'; total: number; done: number; current?: string; error?: string;
  report: { imported: unknown[] | number; skipped: { name: string; reason: string }[]; more?: number };
}
export interface Library {
  /** false = the server has no folder routes (older API): folder controls hide. */
  ready: boolean;
  folders: FolderRow[];
  job: ImportJob | null;
  reload: () => Promise<void>;
  newFolder: (path: string) => Promise<void>;
  renameFolder: (from: string, to: string) => Promise<void>;
  deleteFolder: (path: string) => Promise<void>;
  move: (assetIds: string[], folder: string) => Promise<void>;
  /** Starts a server-side copy of a local folder; resolves when the job ends. */
  importFolder: (path: string, folder: string) => Promise<ImportJob>;
}
export const importedCount = (job: ImportJob): number => (Array.isArray(job.report.imported) ? job.report.imported.length : Number(job.report.imported) || 0);
export const parentOf = (path: string): string => path.split('/').slice(0, -1).join('/');
export const childFolders = (folders: readonly FolderRow[], at: string): FolderRow[] => folders.filter((f) => parentOf(f.path) === at).sort((a, b) => a.name.localeCompare(b.name, 'ko'));

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function useLibrary(setAssets: Dispatch<SetStateAction<EditorAsset[]>>, projectKey: string | undefined): Library {
  const [folders, setFolders] = useState<FolderRow[]>([]), [ready, setReady] = useState(false), [job, setJob] = useState<ImportJob | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const reload = useCallback(async () => {
    try {
      const r = await api.get<{ folders?: FolderRow[] }>('/editor/folders');
      if (alive.current && Array.isArray(r.folders)) { setFolders(r.folders); setReady(true); }
    } catch (e) {
      if (alive.current && e instanceof ApiError && e.status === 404) setReady(false);
    }
  }, []);
  useEffect(() => { void reload(); }, [reload, projectKey]);
  const reloadAssets = useCallback(async () => {
    const a = await api.get<{ assets: EditorAsset[] }>('/editor/assets');
    if (alive.current) setAssets(a.assets);
  }, [setAssets]);
  const took = (r: { folders?: FolderRow[] }) => { if (alive.current && Array.isArray(r.folders)) setFolders(r.folders); };
  return {
    ready, folders, job, reload,
    newFolder: async (path) => took(await api.post<{ folders: FolderRow[] }>('/editor/folders', { path })),
    renameFolder: async (from, to) => { took(await request('PATCH', '/editor/folders', { from, to })); await reloadAssets(); },
    deleteFolder: async (path) => took(await api.delete<{ folders: FolderRow[] }>(`/editor/folders?path=${encodeURIComponent(path)}`)),
    move: async (assetIds, folder) => {
      const r = await api.post<{ assets?: EditorAsset[]; folders?: FolderRow[] }>('/editor/assets/move', { assetIds, folder });
      took(r);
      const moved = new Map((r.assets ?? []).map((a) => [a.id, a]));
      if (alive.current) setAssets((prev) => prev.map((a) => moved.get(a.id) ?? (assetIds.includes(a.id) ? withFolder(a, folder) : a)));
    },
    importFolder: async (path, folder) => {
      let j = await api.post<ImportJob>('/editor/library/imports', { path, ...(folder ? { folder } : {}) });
      if (alive.current) setJob(j);
      try {
        while (j.status === 'running') {
          await wait(500);
          j = await api.get<ImportJob>(`/editor/library/imports/${j.id}`);
          if (alive.current) setJob(j);
        }
        await Promise.all([reloadAssets(), reload()]);
        if (j.status === 'failed') throw new Error(j.error || '폴더를 가져오지 못했습니다');
        return j;
      } finally {
        if (alive.current) setJob(null);
      }
    },
  };
}
function withFolder(a: EditorAsset, folder: string): EditorAsset {
  const { folder: _old, ...rest } = a;
  return folder ? { ...rest, folder } : rest;
}
async function request<T>(method: string, path: string, body: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, { method, headers: { 'x-studio-client': 'web', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  if (!res.ok) throw new Error(data?.error?.message || `${method} ${path} (${res.status})`);
  return data as T;
}
