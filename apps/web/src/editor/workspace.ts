import { useCallback, useEffect, useRef, useState } from 'react';
import {
  validateEditorProjectShape,
  type EditorProject,
  type EditorAsset,
  type ProjectFile,
  type ProjectRow,
} from '../../../../contracts/editor.ts';
import { api, ApiError, errorText } from '../lib/api.ts';
import { emptyProject, sampleProject } from './model.ts';
import { pickWorkspaceProject, workspaceProjectUrl } from './projectLink.ts';
const activeKey = 'cutroom.active.v1',
  draftKey = 'cutroom.tab-draft.v1.';
function remember(id: string) {
  try {
    window.history.replaceState(window.history.state, '', workspaceProjectUrl(window.location.href,id));
  } catch { /* persistence does not depend on URL updates */ }
  try {
    localStorage.setItem(activeKey, id);
  } catch {
    /* disk save still works */
  }
}
function remembered() {
  try {
    return localStorage.getItem(activeKey);
  } catch {
    return null;
  }
}
function cacheDraft(id: string, revision: number, project: EditorProject) {
  try {
    sessionStorage.setItem(draftKey + id, JSON.stringify({ revision, project }));
  } catch {
    /* browser recovery is optional */
  }
}
function clearDraft(id: string) {
  try {
    sessionStorage.removeItem(draftKey + id);
  } catch {
    /* browser storage disabled */
  }
}
function recover(id: string) {
  try {
    const d = JSON.parse(sessionStorage.getItem(draftKey + id) || 'null');
    return d && Number.isInteger(d.revision) && validateEditorProjectShape(d.project)
      ? (d as { revision: number; project: EditorProject })
      : null;
  } catch {
    return null;
  }
}
/** Why the page may or may not take a newer revision that something else (an agent, the CLI, another tab) saved.
 * `wait`: not now (hidden tab, a save in flight, unsaved local edits, or a proposal/import/agent run in progress).
 * `current`: nothing newer on disk. `install`: take it as ONE undoable step. */
export type ExternalState = {
  visible: boolean; saving: boolean; pending: boolean; held: boolean;
  localRevision: number | null; remoteRevision: number | null;
};
export function externalPickup(s: ExternalState): 'wait' | 'current' | 'install' {
  if (!s.visible || s.saving || s.pending || s.held || s.localRevision === null) return 'wait';
  if (s.remoteRevision === null || !Number.isInteger(s.remoteRevision) || s.remoteRevision <= s.localRevision) return 'current';
  return 'install';
}
export const EXTERNAL_POLL_MS = 3000;
export function useWorkspace() {
  const [assets, setAssets] = useState<EditorAsset[]>([]),
    [rows, setRows] = useState<ProjectRow[]>([]),
    [file, setFile] = useState<ProjectFile | null>(null),
    [project, setProject] = useState<EditorProject | null>(null);
  const [loading, setLoading] = useState(true),
    [fatal, setFatal] = useState(''),
    [saveState, setSaveState] = useState<'saved' | 'saving' | 'error'>('saved'),
    [saveError, setSaveError] = useState('');
  const doc = useRef<EditorProject | null>(null),
    disk = useRef<ProjectFile | null>(null),
    pending = useRef<EditorProject | null>(null),
    saving = useRef<Promise<void> | null>(null),
    active = useRef(true);
  const undoStack = useRef<EditorProject[]>([]),
    redoStack = useRef<EditorProject[]>([]);
  /** Set by the editor while a proposal, import or agent run owns the document: no external pickup then. */
  const hold = useRef(false);
  const [externalAt, setExternalAt] = useState(0);
  const known = useRef(new Set<string>());
  known.current = new Set(assets.map((x) => x.id));
  const reflect = useCallback((saved: ProjectFile) => {
    disk.current = saved;
    if (!active.current) return;
    setFile(saved);
    setRows((rs) => [
      { id: saved.id, title: saved.project.title, updatedAt: saved.updatedAt, revision: saved.revision, ...(saved.project.collection ? { collection: saved.project.collection } : {}) },
      ...rs.filter((r) => r.id !== saved.id),
    ]);
  }, []);
  const flush = useCallback(() => {
    if (saving.current) return saving.current;
    if (!pending.current || !disk.current) return Promise.resolve();
    setSaveState('saving');
    setSaveError('');
    const task = (async () => {
      try {
        while (pending.current && disk.current) {
          const next = pending.current,
            f = disk.current;
          pending.current = null;
          try {
            const saved = await api.put<ProjectFile>(`/editor/projects/${f.id}`, {
              revision: f.revision,
              project: next,
            });
            reflect(saved);
            if (pending.current) cacheDraft(f.id, saved.revision, pending.current);
            else clearDraft(f.id);
          } catch (e) {
            pending.current = doc.current;
            throw e;
          }
        }
        if (active.current) setSaveState('saved');
      } catch (e) {
        if (active.current) {
          setSaveState('error');
          setSaveError(
            e instanceof ApiError && e.status === 409
              ? '다른 탭에서 편집본이 바뀌었습니다. 이 탭의 편집은 복사본으로 보관할 수 있습니다.'
              : errorText(e),
          );
        }
      } finally {
        saving.current = null;
      }
    })();
    saving.current = task;
    return task;
  }, [reflect]);
  const install = useCallback(
    (f: ProjectFile) => {
      reflect(f);
      remember(f.id);
      undoStack.current = [];
      redoStack.current = [];
      setSaveState('saved');
      setSaveError('');
      pending.current = null;
      const d = recover(f.id);
      if (d && JSON.stringify(d.project) !== JSON.stringify(f.project)) {
        doc.current = d.project;
        setProject(d.project);
        pending.current = d.project;
        if (d.revision === f.revision) {
          void flush();
        } else {
          setSaveState('error');
          setSaveError('이 탭의 복구본과 디스크 버전이 다릅니다. 복사본 저장으로 복구본을 보관하세요.');
        }
      } else {
        clearDraft(f.id);
        doc.current = f.project;
        setProject(f.project);
      }
    },
    [flush, reflect],
  );
  useEffect(() => {
    let cancelled = false;
    active.current = true;
    (async () => {
      try {
        const [a, r] = await Promise.all([
          api.get<{ assets: EditorAsset[] }>('/editor/assets'),
          api.get<{ projects: ProjectRow[] }>('/editor/projects'),
        ]);
        if (cancelled) return;
        setAssets(a.assets);
        setRows(r.projects);
        const id = pickWorkspaceProject(r.projects, window.location.search, remembered());
        const f = id
          ? await api.get<ProjectFile>(`/editor/projects/${id}`)
          : await api.post<ProjectFile>('/editor/projects', { project: emptyProject() }); // first run: an empty project; 예제 is in the project menu
        if (!cancelled) install(f);
      } catch (e) {
        if (!cancelled) setFatal(errorText(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      active.current = false;
    };
  }, [install]);
  useEffect(() => {
    const unload = (e: BeforeUnloadEvent) => {
      if (saving.current || pending.current) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', unload);
    return () => window.removeEventListener('beforeunload', unload);
  }, []);
  useEffect(() => {
    let stopped = false,
      busy = false;
    const state = (f: ProjectFile, remoteRevision: number | null): ExternalState => ({
      visible: document.visibilityState === 'visible', saving: !!saving.current, pending: !!pending.current,
      held: hold.current, localRevision: f.revision, remoteRevision,
    });
    async function tick() {
      const f = disk.current;
      if (busy || stopped || !f || externalPickup(state(f, null)) === 'wait') return;
      busy = true;
      try {
        const list = await api.get<{ projects: ProjectRow[] }>('/editor/projects');
        const row = list.projects.find((r) => r.id === f.id);
        if (stopped || disk.current !== f || externalPickup(state(f, row?.revision ?? null)) !== 'install') return;
        const next = await api.get<ProjectFile>(`/editor/projects/${f.id}`);
        // Anything that happened while reading (an edit, a save, a project switch) wins over the pickup.
        if (stopped || disk.current !== f || externalPickup(state(f, next.revision)) !== 'install') return;
        if (!validateEditorProjectShape(next.project)) return;
        if (next.project.clips.some((c) => !known.current.has(c.assetId))) {
          const a = await api.get<{ assets: EditorAsset[] }>('/editor/assets');
          if (stopped || disk.current !== f || externalPickup(state(f, next.revision)) !== 'install') return;
          setAssets(a.assets);
        }
        const before = doc.current;
        reflect(next);
        if (!before || JSON.stringify(before) === JSON.stringify(next.project)) return;
        undoStack.current = [...undoStack.current.slice(-79), before];
        redoStack.current = [];
        doc.current = next.project;
        setProject(next.project);
        clearDraft(f.id);
        setExternalAt((n) => n + 1);
      } catch {
        /* the next poll tries again; saving reports real connection problems */
      } finally {
        busy = false;
      }
    }
    const id = setInterval(() => void tick(), EXTERNAL_POLL_MS);
    const seen = () => { if (document.visibilityState === 'visible') void tick(); };
    document.addEventListener('visibilitychange', seen);
    return () => {
      stopped = true;
      clearInterval(id);
      document.removeEventListener('visibilitychange', seen);
    };
  }, [reflect]);
  const update = useCallback(
    (next: EditorProject) => {
      if (!disk.current || !validateEditorProjectShape(next)) return false;
      doc.current = next;
      setProject(next);
      pending.current = next;
      cacheDraft(disk.current.id, disk.current.revision, next);
      void flush();
      return true;
    },
    [flush],
  );
  const change = useCallback(
    (next: EditorProject) => {
      const before = doc.current;
      if (!before || next === before || JSON.stringify(next) === JSON.stringify(before)) return;
      if (update(next)) {
        undoStack.current = [...undoStack.current.slice(-79), before];
        redoStack.current = [];
      }
    },
    [update],
  );
  const undo = () => {
    const prev = undoStack.current.pop();
    if (prev && doc.current) {
      redoStack.current.push(doc.current);
      update(prev);
    }
  };
  const redo = () => {
    const next = redoStack.current.pop();
    if (next && doc.current) {
      undoStack.current.push(doc.current);
      update(next);
    }
  };
  async function safeSwitch() {
    await flush();
    if (pending.current)
      throw new Error('현재 편집본이 저장되지 않았습니다. 복사본으로 보관한 뒤 프로젝트를 전환하세요.');
  }
  const openProject = async (id: string) => {
    await safeSwitch();
    install(await api.get<ProjectFile>(`/editor/projects/${id}`));
  };
  const create = async (p: EditorProject, copy = false) => {
    if (!copy) await safeSwitch();
    else {
      await saving.current;
    }
    const f = await api.post<ProjectFile>('/editor/projects', { project: p });
    if (copy && disk.current) clearDraft(disk.current.id);
    install(f);
  };
  /** Put a session into a project (or out of every project with undefined). The open session moves as one undoable edit;
   * any other session is read and saved at its own revision, so a concurrent edit elsewhere fails instead of being lost. */
  const moveToCollection = async (id: string, collection: string | undefined) => {
    const apply = (p: EditorProject): EditorProject => { const { collection: _old, ...rest } = p; return collection ? { ...rest, collection } : rest; };
    if (disk.current?.id === id && doc.current) { change(apply(doc.current)); await safeSwitch(); return; }
    const f = await api.get<ProjectFile>(`/editor/projects/${id}`);
    const saved = await api.put<ProjectFile>(`/editor/projects/${id}`, { revision: f.revision, project: apply(f.project) });
    if (!active.current) return;
    setRows((rs) => rs.map((r) => { if (r.id !== id) return r; const { collection: _c, ...rest } = r; return { ...rest, revision: saved.revision, updatedAt: saved.updatedAt, ...(collection ? { collection } : {}) }; }));
  };
  /** 예제: the packaged starter project (created on first use, reopened afterwards). */
  const openStarter = async () => {
    await safeSwitch();
    const a = await api.get<{ assets: EditorAsset[] }>('/editor/assets');
    setAssets(a.assets);
    install(await api.post<ProjectFile>('/editor/projects', { starter: true, project: sampleProject(a.assets) }));
  };
  /** Takes a revision the server made from this one (history restore) as ONE undoable step. */
  const adopt = (f: ProjectFile) => {
    const before = doc.current;
    reflect(f);
    pending.current = null;
    clearDraft(f.id);
    if (before && JSON.stringify(before) !== JSON.stringify(f.project)) {
      undoStack.current = [...undoStack.current.slice(-79), before];
      redoStack.current = [];
    }
    doc.current = f.project;
    setProject(f.project);
  };
  return {
    openStarter,
    currentId: () => disk.current?.id ?? null,
    requireSaved: safeSwitch,
    adopt,
    assets,
    setAssets,
    rows,
    file,
    project,
    doc,
    loading,
    fatal,
    saveState,
    saveError,
    change,
    undo,
    redo,
    canUndo: undoStack.current.length > 0,
    canRedo: redoStack.current.length > 0,
    openProject,
    create,
    moveToCollection,
    flush,
    hold,
    /** Increments each time a newer saved revision was installed as one undoable step. */
    externalAt,
  };
}
