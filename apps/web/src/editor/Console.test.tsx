// @vitest-environment jsdom
import './ui/test-dom.ts';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { EditorClip, EditorProject } from '../../../../contracts/editor.ts';
import { applyCommands, type EditorCommand } from '../../../../contracts/editor-commands.ts';
import { createMonitorTap } from './monitorTap.ts';

vi.mock('../lib/api.ts', () => ({
  api: {
    post: vi.fn(async () => ({ integrated_lufs: -21.3, true_peak_db: -4.1, noise_floor_db: -52, speech_level_db: -18, findings: [{ code: 'quiet', severity: 'note', message: 'quiet recording', value: -21.3, unit: 'LUFS' }], previous_render: { render_id: 'r1', finished_at: '' } })),
    get: vi.fn(async () => ({ loudness: { targetLufs: -14, outputLufs: -14.2, outputTruePeakDb: -1.1 } })),
  },
}));
const { Console } = await import('./Console.tsx');

vi.setConfig({ testTimeout: 30_000 });
const clips: EditorClip[] = [{ id: 'c', assetId: 'a', inMs: 1000, outMs: 5000 }, { id: 'd', assetId: 'a', inMs: 5000, outMs: 8000 }];
const base = (): EditorProject => ({ version: 1, title: 't', aspect: '16:9', muted: false, clips: structuredClone(clips), captions: [] } as EditorProject);
const ctx = { assets: { a: { durationMs: 9000 } } };

function mount(start = base(), playing = false) {
  const state = { project: start, calls: [] as EditorCommand[][] }, tap = createMonitorTap(), patches: unknown[] = [];
  tap.onPatch((_id, p) => patches.push(p));
  const close = vi.fn();
  const view = (p: EditorProject) => <Console project={p} projectId="p1" clip={p.clips[0]!} clipHasAudio clipUnderPlayhead playing={playing} onPlayToggle={() => {}} timeLabel="00:00:00:00"
    readonly={false} tap={tap} onClose={close}
    run={(cmds) => { const r = applyCommands(state.project, cmds, ctx); if (!r.ok) throw new Error(`${r.error.code}: ${r.error.hint}`); state.project = r.project; state.calls.push(cmds); return r; }}/>;
  const ui = render(view(start));
  return { state, close, patches, sync: () => ui.rerender(view(state.project)), ...ui };
}
const slider = (testId: string) => { const el = screen.getByTestId(testId); return (el.getAttribute('role') === 'slider' ? el : el.querySelector('[role="slider"]')) as HTMLElement; };

describe('Console', () => {
  it('states every strip\'s scope in plain words, clip/tracks left and MAIN right', () => {
    mount();
    expect(screen.getByTestId('cs-scribble-clip-scope').textContent).toBe('이 클립만');
    expect(screen.getByTestId('cs-scribble-a1-scope').textContent).toBe('A1 전체');
    expect(screen.getByTestId('cs-scribble-main-scope').textContent).toBe('영상 전체');
    expect(screen.queryByTestId('cs-strip-a2')).toBeNull(); // no music: no A2 strip
    // Track strips have no fader: the project has no per-track level.
    expect(screen.getByTestId('cs-strip-a1').querySelector('[role="slider"]')).toBeNull();
  });
  it('faders and encoders are aria sliders; a drag is ONE command, double-click resets to unity, Shift is fine', () => {
    const m = mount();
    const f = slider('cs-clip-fader');
    expect(f.getAttribute('aria-valuenow')).toBe('0');
    expect(f.getAttribute('aria-orientation')).toBe('vertical');
    Object.defineProperty(f, 'clientHeight', { value: 200 });
    act(() => {
      fireEvent.pointerDown(f, { pointerId: 1, button: 0, clientY: 100 });
      for (let y = 102; y <= 140; y += 2) fireEvent.pointerMove(f, { pointerId: 1, clientY: y });
      fireEvent.pointerUp(f, { pointerId: 1, clientY: 140 });
    });
    expect(m.state.calls).toHaveLength(1);
    const cmd = m.state.calls[0]![0] as Extract<EditorCommand, { op: 'set_audio' }>;
    expect(cmd.op).toBe('set_audio'); expect(cmd.gain_db).toBeLessThan(0);
    expect(m.patches.at(-1)).toBeNull(); // the live preview is dropped on release
    m.sync();
    act(() => { fireEvent.doubleClick(slider('cs-clip-fader')); });
    expect(m.state.calls[1]).toEqual([{ op: 'set_audio', clip_id: 'c', gain_db: 0 }]);
  });
  it('keyboard arrows step and Enter types a value; each is one command', () => {
    const m = mount();
    const f = slider('cs-clip-fader');
    act(() => { f.focus(); fireEvent.keyDown(f, { key: 'ArrowUp' }); });
    expect(m.state.calls[0]).toEqual([{ op: 'set_audio', clip_id: 'c', gain_db: 1 }]);
    m.sync();
    act(() => { fireEvent.keyDown(slider('cs-clip-fader'), { key: 'Enter' }); });
    const entry = screen.getByTestId('cs-entry') as HTMLInputElement;
    act(() => { fireEvent.change(entry, { target: { value: '-6.3' } }); fireEvent.keyDown(entry, { key: 'Enter' }); });
    expect(m.state.calls[1]).toEqual([{ op: 'set_audio', clip_id: 'c', gain_db: -6.5 }]);
  });
  it('MAIN: limiter on, ceiling, width, loudness target and whole-video mute write set_master / set_sequence', () => {
    const m = mount();
    act(() => { fireEvent.click(screen.getByTestId('cs-main-limiter-on')); }); m.sync();
    act(() => { const k = slider('cs-main-limiter'); k.focus(); fireEvent.keyDown(k, { key: 'ArrowDown' }); }); m.sync();
    act(() => { const k = slider('cs-main-width'); k.focus(); fireEvent.keyDown(k, { key: 'ArrowDown', shiftKey: true }); }); m.sync();
    act(() => { fireEvent.click(screen.getByTestId('cs-main-target--14')); }); m.sync();
    act(() => { fireEvent.click(screen.getByTestId('cs-main-mute')); });
    expect(m.state.calls).toEqual([
      [{ op: 'set_master', limiter_db: -1 }], [{ op: 'set_master', limiter_db: -1.1 }], [{ op: 'set_master', width_pct: 99 }],
      [{ op: 'set_sequence', loudness_lufs: -14 }], [{ op: 'set_sequence', muted: true }],
    ]);
    expect(m.state.project).toMatchObject({ master: { limiterDb: -1.1, widthPct: 99 }, loudness: { targetLufs: -14 }, muted: true });
  });
  it('a stage that is off keeps its encoder inert until its key turns it on', () => {
    const m = mount();
    expect(slider('cs-clip-gate-db').getAttribute('aria-disabled')).toBe('true');
    act(() => { fireEvent.click(screen.getByTestId('cs-clip-gate-on')); });
    expect(m.state.calls[0]).toEqual([{ op: 'set_audio_fx', clip_id: 'c', gate_db: -45 }]);
    m.sync();
    expect(slider('cs-clip-gate-db').getAttribute('aria-disabled')).toBeNull();
  });
  it('meters are dark while stopped; measured numbers fill the readouts; Esc closes', async () => {
    const m = mount();
    for (const id of ['clip', 'a1', 'mainL', 'mainR', 'gr']) {
      const el = screen.getByTestId(`cs-meter-${id}`);
      expect(el.getAttribute('data-live')).toBe('false');
      expect(el.querySelectorAll('[data-on]')).toHaveLength(0);
    }
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.getByTestId('cs-exp-tp').textContent).toBe('−1.1');
    // The export's true peak is drawn as a measured mark on the main ladders, never as a live light.
    expect(screen.getByTestId('cs-meter-mainL').querySelectorAll('[data-measured]')).toHaveLength(1);
    act(() => { fireEvent.keyDown(screen.getByTestId('console'), { key: 'Escape' }); });
    expect(m.close).toHaveBeenCalled();
  });
});
