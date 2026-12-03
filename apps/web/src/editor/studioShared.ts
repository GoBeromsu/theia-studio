import { createContext, useContext, useEffect, useState } from 'react';
import type { CaptionLang, EditorProject, EditorStyleProfile } from '../../../../contracts/editor.ts';
import type { applyCommands, EditorCommand } from '../../../../contracts/editor-commands.ts';
import { api } from '../lib/api.ts';
import type { Fonts } from './fonts.ts';
import type { Versions } from './versions.ts';

export type CommandResult = Extract<ReturnType<typeof applyCommands>, { ok: true }>;
/** One batch through the shared command layer = one undo step. null = refused (a toast already said why; nothing changed).
 * `keepMarks` keeps the cut range; `fail` replaces the refusal wording; `live` keeps playback running (edits while playing). */
export type RunCommands = (commands: EditorCommand[], opts?: { fail?: string; keepMarks?: boolean; live?: boolean }) => CommandResult | null;
/** GET /editor/renders/capabilities. null = unknown (older API): offer 자동 only. */
export interface RenderCapabilities { videotoolbox: boolean; workers: number; cacheBytes: number; cacheLimitBytes?: number }
export function useCapabilities(): RenderCapabilities | null {
  const [caps, setCaps] = useState<RenderCapabilities | null>(null);
  useEffect(() => {
    let on = true;
    api.get<RenderCapabilities>('/editor/renders/capabilities').then((c) => { if (on && c && typeof c.videotoolbox === 'boolean') setCaps(c); }).catch(() => {});
    return () => { on = false; };
  }, []);
  return caps;
}
import type { MonitorPatch } from './monitorTap.ts';
/** Same as MonitorPatch without null; kept for inspectors that name it. */
export type ClipPreviewPatch = NonNullable<MonitorPatch>;
export type PreviewPatch = (clipId: string, patch: MonitorPatch) => void;
/** What Studio shares with every panel. Read it with `useStudio()`; Studio also passes the same values as optional props
 * where a component already takes props. Outside Studio (unit tests) the defaults are inert. */
export interface StudioShared {
  /** The live document (never a proposal under review). */
  project: EditorProject | null;
  projectId: string | null;
  /** false while a proposal, import or agent run owns the document: controls render read-only. */
  writable: boolean;
  runCommands: RunCommands;
  capabilities: RenderCapabilities | null;
  fonts: Fonts;
  versions: Versions;
  /** project.style (absent = defaults: every graphic kind, clean, normal). Write it with set_style. */
  styleProfile: EditorStyleProfile;
  /** project.captionLang; null = original. */
  captionLang: CaptionLang | null;
  setCaptionLang: (lang: CaptionLang | null) => void;
  /** Sequence time of the playhead (ms) and a paused seek. */
  timeMs: number;
  seek: (ms: number) => void;
  /** Live preview of an uncommitted inspector value: the same function as useMonitorTap().previewPatch (Monitor listens with onPatch). */
  previewPatch: PreviewPatch;
}
const inert: StudioShared = {
  project: null, projectId: null, writable: false, runCommands: () => null, capabilities: null,
  fonts: { ready: false, fonts: [], reload: async () => {} },
  versions: { ready: false, versions: [], reload: async () => {}, snapshot: async () => null, restore: () => Promise.reject(new Error('기록을 사용할 수 없습니다')), remove: async () => {} },
  styleProfile: {}, captionLang: null, setCaptionLang: () => {}, timeMs: 0, seek: () => {}, previewPatch: () => {},
};
export const StudioContext = createContext<StudioShared>(inert);
export const useStudio = (): StudioShared => useContext(StudioContext);
