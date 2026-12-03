import { createContext, useContext } from 'react';
import type { EditorClip } from '../../../../contracts/editor.ts';

/** The element the monitor is drawing right now (the active <video>, or a canvas when one is composited), or null
 * when nothing is on screen. Scopes read pixels from it through an offscreen canvas; never mutate it. */
export type MonitorFrameSource = HTMLVideoElement | HTMLCanvasElement | null;
/** Uncommitted inspector drag: merged over the clip in the monitor only. A key that is present replaces that clip field
 * (undefined = as if absent); `bypassFx` = play without audio.fx (A/B). null = drop it. Never saved. */
export type MonitorPatch = (Partial<Pick<EditorClip, 'grade' | 'look' | 'videoFade' | 'audio' | 'framing'>> & { bypassFx?: boolean }) | null;
export interface MonitorAudioTap {
  /** AnalyserNode AFTER the fx chain and clip gain. null until the first play (no AudioContext before a gesture). */
  analyser: () => AnalyserNode | null;
  /** Compressor gain reduction right now in dB (≤ 0). The registry returns null while no monitor audio graph is registered. */
  reduction: () => number | null;
  /** fx stage ids the preview applies right now: 'hpf' | 'deEss' | 'lowShelf' | 'presence' | 'air' | 'comp' | 'makeup'. Empty while bypassed. */
  previewed: () => string[];
  /** Console taps (mono analysers): A1 after the clip gain, A2 the music element once routed, main = `analyser()`. Nulls until routed. */
  taps?: () => ConsoleTaps;
  /** Master limiter gain reduction (dB, <= 0) in the preview, only while the project has a master limiter; else null. */
  limiterReduction?: () => number | null;
}
export interface ConsoleTaps { a1: AnalyserNode | null; a2: AnalyserNode | null; main: AnalyserNode | null }
export interface MonitorTap extends MonitorAudioTap {
  /** Current frame source. Call it at draw time (≤ 10 fps); do not cache the element across clips. */
  frame: () => MonitorFrameSource;
  /** Live preview of a drag before the command is written. Call with null on release. Never pauses playback. */
  previewPatch: (clipId: string, patch: MonitorPatch) => void;
}
/** Studio owns the tap and provides this context. Monitor (UI-TIMELINE4) registers its accessors on mount and null on
 * unmount, either as `register(frame, audio)` or as `register({ frame, analyser, reduction, previewed })` (parts merge);
 * readers (scopes, meters, looks thumbnails) call `useMonitorTap().frame()` etc. */
export interface MonitorTapRegistry extends MonitorTap {
  register: (tap: Partial<MonitorAudioTap & { frame: () => MonitorFrameSource }> | (() => MonitorFrameSource) | null, audio?: Partial<MonitorAudioTap> | null) => void;
  /** Monitor subscribes to preview patches; returns unsubscribe. */
  onPatch: (cb: (clipId: string, patch: MonitorPatch) => void) => () => void;
}
export function createMonitorTap(): MonitorTapRegistry {
  let t: Partial<MonitorAudioTap & { frame: () => MonitorFrameSource }> = {};
  const subs = new Set<(clipId: string, patch: MonitorPatch) => void>();
  return {
    frame: () => t.frame?.() ?? null, analyser: () => t.analyser?.() ?? null, reduction: () => t.reduction?.() ?? null, previewed: () => t.previewed?.() ?? [],
    taps: () => t.taps?.() ?? { a1: null, a2: null, main: t.analyser?.() ?? null }, limiterReduction: () => t.limiterReduction?.() ?? null,
    previewPatch: (id, patch) => { subs.forEach((cb) => cb(id, patch)); },
    register: (next, audio) => {
      if (next === null && audio === undefined) { t = {}; return; }
      if (typeof next === 'function' || next === null) {
        const { frame: _old, ...rest } = t;
        t = { ...(audio === undefined ? rest : {}), ...(next ? { frame: next } : {}), ...(audio ?? {}) };
      } else t = { ...t, ...next };
    },
    onPatch: (cb) => { subs.add(cb); return () => { subs.delete(cb); }; },
  };
}
const none: MonitorTapRegistry = { frame: () => null, analyser: () => null, reduction: () => null, previewed: () => [], taps: () => ({ a1: null, a2: null, main: null }), limiterReduction: () => null, previewPatch: () => {}, register: () => {}, onPatch: () => () => {} };
export const MonitorTapContext = createContext<MonitorTapRegistry>(none);
export const useMonitorTap = (): MonitorTapRegistry => useContext(MonitorTapContext);
