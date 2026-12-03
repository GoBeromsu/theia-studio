// @vitest-environment jsdom
import './ui/test-dom.ts';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { EditorAsset, EditorClip, EditorProject } from '../../../../contracts/editor.ts';
import { AUDIO_FX_PRESETS } from '../../../../contracts/editor-audio.ts';
import { applyCommands, type EditorCommand } from '../../../../contracts/editor-commands.ts';
import { LOOKS } from '../../../../contracts/editor-grade.ts';
import { fxCommand } from './AudioInspector.tsx';
import { ClipInspector, type ClipInspectorProps } from './ClipInspector.tsx';
import { gradeCommands, NO_LOOK_TIP } from './ColorInspector.tsx';
import { TEACH_MAX } from './inspectKit.tsx';
import type { Presets } from './presets.ts';

vi.setConfig({ testTimeout: 30_000 }); // the whole inspector mounts in jsdom: slow when the suite runs in parallel
const asset = { id: 'a', name: 'A.mp4', durationMs: 9000, width: 1920, height: 1080, hasAudio: true, mediaUrl: '/a.mp4', posterUrl: '/a.jpg' } as EditorAsset;
const clips: EditorClip[] = [{ id: 'c', assetId: 'a', inMs: 1000, outMs: 5000 }, { id: 'd', assetId: 'a', inMs: 5000, outMs: 8000 }];
const base = (): EditorProject => ({ version: 1, title: 't', aspect: '16:9', muted: false, clips: structuredClone(clips), captions: [] } as EditorProject);
const ctx = { assets: { a: { durationMs: 9000 } } };
const tap = { frame: () => null, analyser: () => null, reduction: () => null };
const presets: Presets = { ready: true, presets: [], reload: async () => {}, save: vi.fn(async () => ({}) as never), rename: async () => ({}) as never, update: async () => ({}) as never, remove: async () => {} };

/** Mounts the inspector on a live project: every batch must be accepted by the real command layer. */
function mount(start = base(), props: Partial<ClipInspectorProps> = {}) {
  const state = { project: start, calls: [] as EditorCommand[][] }, patches: unknown[] = [];
  const view = (p: EditorProject) => <ClipInspector project={p} clip={p.clips[0]} asset={asset} tap={tap} presets={presets}
    previewPatch={(_id, patch) => patches.push(patch)}
    runCommands={(cmds) => {
      const r = applyCommands(state.project, cmds, ctx);
      if (!r.ok) throw new Error(`${r.error.code} ${r.error.path}: ${r.error.hint}`);
      state.project = r.project; state.calls.push(cmds);
      return r;
    }} {...props}/>;
  const ui = render(view(start));
  return { state, patches, sync: () => ui.rerender(view(state.project)), ...ui };
}
const thumb = (id: string) => screen.getByTestId(id).querySelector('[role="slider"]') as HTMLElement;
const key = (el: HTMLElement, k: string) => act(() => { el.focus(); fireEvent.keyDown(el, { key: k }); });
const CONTROLS = 'button, input, select, textarea, [role="slider"], [role="switch"], [role="radio"], [role="combobox"], [role="tab"]';

describe('ClipInspector tooltips', () => {
  const check = (root: HTMLElement) => {
    const controls = [...root.querySelectorAll<HTMLElement>(CONTROLS)];
    const bare = controls.filter((el) => !el.closest('[data-tip]')).map((el) => el.getAttribute('data-testid') ?? el.getAttribute('aria-label') ?? el.outerHTML.slice(0, 80));
    expect(bare, 'controls without a teaching tip').toEqual([]);
    return controls.length;
  };
  it('every control of every section teaches: clip strip, master strip, colour, fades apart', () => {
    const start = base();
    start.clips[0] = { ...start.clips[0]!, audio: { clean: 'light', fadeInMs: 300 }, videoFade: { inMs: 500 } };
    const { getByTestId } = mount(start);
    const root = getByTestId('clip-inspector');
    expect(check(root)).toBeGreaterThan(60);
    for (const id of ['fx-preset', 'fx-preset-save', 'fx-ab', 'fx-from-clean', 'fx-gate-on', 'fx-hpf-hz', 'fx-denoise', 'fx-de-ess', 'fx-low-shelf-db', 'fx-presence-db', 'fx-air-db', 'eq-curve',
      'fx-comp-threshold-db', 'fx-comp-ratio', 'fx-comp-attack-ms', 'fx-comp-release-ms', 'fx-comp-makeup-db', 'comp-gr', 'audio-gain', 'audio-mute', 'audio-fade-in', 'audio-fade-out', 'meter-peak', 'meter-lufs', 'spectrum',
      'grade-exposure', 'grade-lift', 'look-none', 'look-mono', 'scope-waveform', 'scope-parade', 'scope-vector', 'scope-histogram', 'video-fade-in', 'video-fade-out', 'color-audio-fade-in', 'fade-apart', 'trim-in', 'trim-apply', 'inspect-audio-menu'])
      expect(getByTestId(id).closest('[data-tip]'), id).not.toBeNull();
    act(() => { fireEvent.click(screen.getByRole('radio', { name: '마스터' })); });
    expect(screen.getByTestId('master-inspector')).toBeTruthy();
    check(root);
    // The master moved to the console's MAIN strip; the inspector only points there.
    expect(getByTestId('master-open-console').closest('[data-tip]')).not.toBeNull();
  });
  it('a tip is one plain sentence of at most 60 characters; no helper paragraph anywhere', () => {
    const { getByTestId } = mount();
    const root = getByTestId('clip-inspector');
    const contract = new Set([...AUDIO_FX_PRESETS.map((p) => p.tip), ...LOOKS.map((l) => l.tip)]);
    const tips = [...new Set([...root.querySelectorAll('[data-tip]')].map((el) => el.getAttribute('data-tip')!))];
    expect(tips.length).toBeGreaterThan(40);
    for (const tip of tips) {
      expect(tip.length, tip).toBeLessThanOrEqual(TEACH_MAX);
      expect(tip, tip).toMatch(/다\.$/);
      if (!contract.has(tip)) expect(tip.slice(0, -1), tip).not.toMatch(/[.?!]\s/);
    }
    expect(NO_LOOK_TIP.length).toBeLessThanOrEqual(TEACH_MAX);
    expect(root.querySelector('p')).toBeNull();
  });
  it('with no clip it shows the master strip and the meters in their quiet state', () => {
    render(<ClipInspector project={base()} tap={tap} presets={presets} runCommands={() => null}/>);
    expect(screen.getByTestId('master-inspector')).toBeTruthy();
    expect(screen.getByTestId('meters').getAttribute('data-live')).toBe('false');
    expect(screen.getByTestId('meter-lufs').textContent).toBe('–');
    expect(screen.queryByTestId('inspect-color')).toBeNull();
  });
});

describe('ClipInspector commands: one batch per gesture, accepted by applyCommands', () => {
  it('a slider key step previews, then commits exactly one command and clears the preview', () => {
    const { state, patches } = mount();
    expect(screen.getByTestId('fx-preset').textContent).toContain('원본'); // no fx = the 원본 preset
    key(thumb('grade-exposure'), 'ArrowRight');
    expect(state.calls).toEqual([[{ op: 'set_grade', clip_id: 'c', exposure: 0.05 }]]);
    expect(patches[0]).toEqual({ grade: { exposure: 0.05 } });
    expect(patches.at(-1)).toBeNull();
    expect(state.project.clips[0]!.grade).toEqual({ exposure: 0.05 });
  });
  it('double-click resets a control in one step; the number field commits on Enter, clamped', () => {
    const start = base(); start.clips[0]!.grade = { contrast: 20 };
    const { state } = mount(start);
    act(() => { fireEvent.doubleClick(screen.getByTestId('grade-contrast')); });
    expect(state.calls).toEqual([[{ op: 'set_grade', clip_id: 'c', contrast: 0 }]]);
    expect(state.project.clips[0]!.grade).toBeUndefined();
    const n = screen.getByTestId('grade-saturation-n');
    act(() => { fireEvent.change(n, { target: { value: '250' } }); fireEvent.keyDown(n, { key: 'Enter' }); });
    expect(state.calls[1]).toEqual([{ op: 'set_grade', clip_id: 'c', saturation: 100 }]);
  });
  it('channel strip: high-pass by key (log slider still moves), stage bypass clears and restores, compressor on and off', () => {
    const start = base(); start.clips[0]!.audio = { gainDb: -3, fx: { hpfHz: 100, presenceDb: 2 } };
    const m = mount(start);
    key(thumb('fx-hpf-hz'), 'ArrowRight');
    expect(m.state.calls[0]).toEqual([{ op: 'set_audio_fx', clip_id: 'c', hpf_hz: 101 }]);
    m.sync();
    act(() => { fireEvent.click(screen.getByTestId('fx-hpf-on')); });
    expect(m.state.calls[1]).toEqual([{ op: 'set_audio_fx', clip_id: 'c', clear: ['hpf_hz'] }]);
    expect(m.state.project.clips[0]!.audio).toEqual({ gainDb: -3, fx: { presenceDb: 2 } });
    m.sync();
    act(() => { fireEvent.click(screen.getByTestId('fx-hpf-on')); });
    expect(m.state.calls[2]).toEqual([{ op: 'set_audio_fx', clip_id: 'c', hpf_hz: 101 }]);
    m.sync();
    act(() => { fireEvent.click(screen.getByTestId('fx-comp-on')); });
    expect(m.state.calls[3]).toEqual([{ op: 'set_audio_fx', clip_id: 'c', comp: true }]);
    m.sync();
    key(thumb('fx-comp-ratio'), 'ArrowRight');
    expect(m.state.project.clips[0]!.audio!.fx!.comp).toMatchObject({ ratio: 3.1, thresholdDb: -18 });
    m.sync();
    act(() => { fireEvent.click(screen.getByTestId('fx-comp-on')); });
    expect(m.state.project.clips[0]!.audio).toEqual({ gainDb: -3, fx: { hpfHz: 101, presenceDb: 2 } });
    expect(m.state.calls).toHaveLength(6);
  });
  it('A/B is a preview only: no command, bypass patch then cleared', () => {
    const start = base(); start.clips[0]!.audio = { fx: { hpfHz: 100 } };
    const { state, patches } = mount(start);
    act(() => { fireEvent.click(screen.getByTestId('fx-ab')); });
    expect(patches.at(-1)).toEqual({ bypassFx: true });
    expect(screen.getByTestId('fx-ab').getAttribute('aria-pressed')).toBe('true');
    act(() => { fireEvent.click(screen.getByTestId('fx-ab')); });
    expect(patches.at(-1)).toBeNull();
    expect(state.calls).toEqual([]);
  });
  it('volume, mute and audio fades keep fx; the legacy clean-up moves onto the strip in one step', () => {
    const start = base(); start.clips[0]!.audio = { clean: 'light', fx: { airDb: 2 } };
    const m = mount(start);
    const gain = screen.getByTestId('audio-gain') as HTMLInputElement;
    act(() => { fireEvent.change(gain, { target: { value: '-6' } }); });
    expect(m.state.calls[0]).toEqual([{ op: 'set_audio', clip_id: 'c', gain_db: -6 }]);
    act(() => { fireEvent.click(screen.getByTestId('audio-mute')); });
    expect(m.state.project.clips[0]!.audio).toEqual({ gainDb: -6, muted: true, clean: 'light', fx: { airDb: 2 } });
    m.sync();
    act(() => { fireEvent.click(screen.getByTestId('fx-from-clean')); });
    expect(m.state.calls).toHaveLength(3);
    const audio = m.state.project.clips[0]!.audio!;
    expect(audio.clean).toBeUndefined();
    expect(audio.fx).toMatchObject({ hpfHz: 80, deEss: 0.4, airDb: 2, comp: { ratio: 3 } });
  });
  it('a look is one command; fades together write picture and sound in ONE batch, apart only the picture', () => {
    const m = mount();
    act(() => { fireEvent.click(screen.getByTestId('look-warm-film')); });
    expect(m.state.calls[0]).toEqual([{ op: 'set_look', clip_id: 'c', look: 'warm-film' }]);
    const fade = screen.getByTestId('video-fade-in') as HTMLInputElement;
    act(() => { fireEvent.change(fade, { target: { value: '0.5' } }); });
    expect(m.state.calls[1]).toEqual([{ op: 'set_video_fade', clip_id: 'c', fade_in_ms: 500, fade_out_ms: 0 }, { op: 'set_audio', clip_id: 'c', fade_in_ms: 500, fade_out_ms: 0 }]);
    expect(m.state.project.clips[0]).toMatchObject({ videoFade: { inMs: 500 }, audio: { fadeInMs: 500 }, look: 'warm-film' });
    m.sync();
    act(() => { fireEvent.click(screen.getByTestId('fade-apart')); });
    const out = screen.getByTestId('video-fade-out') as HTMLInputElement;
    act(() => { fireEvent.change(out, { target: { value: '1' } }); });
    expect(m.state.calls[2]).toEqual([{ op: 'set_video_fade', clip_id: 'c', fade_in_ms: 500, fade_out_ms: 1000 }]);
  });
  it('master: the inspector opens the console instead of duplicating its controls', () => {
    mount();
    act(() => { fireEvent.click(screen.getByRole('radio', { name: '마스터' })); });
    const seen = vi.fn(); window.addEventListener('theia:console', seen);
    act(() => { fireEvent.click(screen.getByTestId('master-open-console')); });
    window.removeEventListener('theia:console', seen);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('master-limiter')).toBeNull();
  });
  it('trim and framing fall back to commands; read-only disables every control', () => {
    const m = mount();
    act(() => { fireEvent.change(screen.getByTestId('trim-in'), { target: { value: '2' } }); fireEvent.click(screen.getByTestId('trim-apply')); });
    expect(m.state.calls[0]).toEqual([{ op: 'trim_clip', clip_id: 'c', in_ms: 2000, out_ms: 5000 }]);
    act(() => { fireEvent.click(screen.getByRole('button', { name: '150%' })); });
    expect(m.state.project.clips[0]!.framing).toMatchObject({ zoom: 1.5 });
    m.unmount();
    const ro = mount(base(), { readonly: true });
    const live = [...ro.getByTestId('clip-inspector').querySelectorAll<HTMLButtonElement | HTMLInputElement>('input, [role="switch"], [role="slider"], .ed-look')].filter((el) => !(el as HTMLInputElement).disabled && el.getAttribute('data-disabled') === null && el.getAttribute('aria-disabled') !== 'true');
    expect(live.map((el) => el.getAttribute('data-testid') ?? el.getAttribute('aria-label'))).toEqual([]);
  });
  it('apply-to-all commands copy the exact chain and grade onto another clip and reset cleanly', () => {
    let p = base();
    p.clips[0] = { ...p.clips[0]!, audio: { fx: { hpfHz: 90, deEss: 0.3, comp: { thresholdDb: -20, ratio: 4, attackMs: 3, releaseMs: 120, makeupDb: 2 } } }, grade: { exposure: 0.3, lift: 8 }, look: 'night' };
    p.clips[1] = { ...p.clips[1]!, audio: { gainDb: 2, fx: { gateDb: -50, airDb: 3 } }, grade: { tint: 30 }, look: 'mono' };
    const r = applyCommands(p, [fxCommand('d', p.clips[0]!.audio!.fx), ...gradeCommands('d', p.clips[0]!.grade, p.clips[0]!.look)], ctx);
    if (!r.ok) throw new Error(r.error.hint);
    p = r.project;
    expect(p.clips[1]).toMatchObject({ audio: { gainDb: 2, fx: p.clips[0]!.audio!.fx }, grade: { exposure: 0.3, lift: 8 }, look: 'night' });
    expect(p.clips[1]!.audio!.fx).toEqual(p.clips[0]!.audio!.fx);
    expect(p.clips[1]!.grade).toEqual({ exposure: 0.3, lift: 8 });
    const cleared = applyCommands(p, [fxCommand('d', {}), ...gradeCommands('d', null, null)], ctx);
    if (!cleared.ok) throw new Error(cleared.error.hint);
    expect(cleared.project.clips[1]).toEqual({ id: 'd', assetId: 'a', inMs: 5000, outMs: 8000, audio: { gainDb: 2 } });
  });
});
