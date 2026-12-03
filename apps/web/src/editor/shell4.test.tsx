// @vitest-environment jsdom
import './ui/test-dom.ts';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyCommands } from '../../../../contracts/editor-commands.ts';
import { MOTION_ROLE_KINDS as GRAPHIC_KINDS } from '../../../../contracts/editor-motion.ts';
import { MAX_STYLE_EDIT, validStyleProfile, type EditorProject } from '../../../../contracts/editor.ts';
import { renderQuery } from './ExportDialog.tsx';
import { HistoryPopover } from './HistoryPopover.tsx';
import { createMonitorTap } from './monitorTap.ts';
import { readFonts } from './fonts.ts';
import { hitRange, splitMatch } from './SearchMoments.tsx';
import { GLOSSARY, GLOSSARY_GROUPS, StylePanel, styleCommand, toggleKind } from './StylePanel.tsx';
import { StudioContext, type StudioShared } from './studioShared.ts';
import { timeAgo, type ProjectVersion, type Versions } from './versions.ts';
import { UIProvider } from './ui/index.ts';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const project: EditorProject = { version: 1, title: 't', aspect: '16:9', muted: false, clips: [{ id: 'c1', assetId: 'a', inMs: 0, outMs: 5000 }], captions: [] };

describe('glossary', () => {
  it('has unique contract-safe ids, the four groups, and tips of at most 60 characters without a full stop', () => {
    expect(new Set(GLOSSARY.map((g) => g.id)).size).toBe(GLOSSARY.length);
    for (const g of GLOSSARY) {
      expect(g.id).toMatch(/^[a-z0-9][a-z0-9-]*$/);
      expect(g.tip.length).toBeGreaterThan(0); expect(g.tip.length).toBeLessThanOrEqual(60); expect(g.tip.endsWith('.')).toBe(false);
      expect(g.ko && g.en).toBeTruthy();
    }
    for (const group of GLOSSARY_GROUPS) expect(GLOSSARY.some((g) => g.group === group.id)).toBe(true);
    expect(validStyleProfile({ edit: GLOSSARY.slice(0, MAX_STYLE_EDIT).map((g) => g.id) })).toBe(true);
  });
});

describe('style profile', () => {
  it('toggles kinds in catalogue order and writes only non-default fields through set_style', () => {
    expect(toggleKind({}, 'title')).toEqual(GRAPHIC_KINDS.filter((k) => k !== 'title'));
    expect(toggleKind({ graphics: ['callout'] }, 'title')).toEqual(['title', 'callout']);
    const r = applyCommands(project, [styleCommand({ graphics: ['title'], graphicStyle: 'bold', density: 'rich', edit: ['jump-cut'] })], { assets: { a: { durationMs: 5000 } } });
    expect(r.ok && r.project.style).toEqual({ graphics: ['title'], graphicStyle: 'bold', edit: ['jump-cut'], density: 'rich' });
    const back = r.ok ? applyCommands(r.project, [styleCommand({ graphics: [...GRAPHIC_KINDS], graphicStyle: 'clean', density: 'normal', edit: [] })], { assets: { a: { durationMs: 5000 } } }) : r;
    expect(back.ok && 'style' in back.project).toBe(false);
  });
  it('chips write the profile, the term limit holds, and Auto asks the crew once', async () => {
    const runs: unknown[] = [];
    const shared = { project, projectId: 'p', writable: true, runCommands: (c: unknown[]) => { runs.push(c[0]); return null; } } as unknown as StudioShared;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ presets: [] }))));
    const onAuto = vi.fn(() => true);
    render(<UIProvider keymap={{}}><StudioContext.Provider value={shared}><StylePanel project={{ ...project, style: { edit: GLOSSARY.slice(0, MAX_STYLE_EDIT).map((g) => g.id) } }} onAuto={onAuto} /></StudioContext.Provider></UIProvider>);
    fireEvent.click(screen.getByTestId('style-kind-title'));
    expect(runs.at(-1)).toMatchObject({ op: 'set_style', graphics: GRAPHIC_KINDS.filter((k) => k !== 'title') });
    expect(screen.getByTestId('style-edit-count').textContent).toBe(`${MAX_STYLE_EDIT} / ${MAX_STYLE_EDIT}`);
    const n = runs.length;
    const free = GLOSSARY.filter((g) => g.group === 'cut').find((g) => screen.getByTestId(`style-term-${g.id}`).getAttribute('aria-pressed') === 'false');
    if (free) { fireEvent.click(screen.getByTestId(`style-term-${free.id}`)); expect(runs.length).toBe(n); }
    fireEvent.click(screen.getByTestId('style-auto'));
    await waitFor(() => expect(onAuto).toHaveBeenCalledTimes(1));
    expect(document.querySelector('p')).toBeNull();
  });
});

describe('search helpers', () => {
  it('marks the match ignoring case, spacing and punctuation', () => {
    expect(splitMatch('오늘은 해안선을, 따라 걷습니다', '해안선을 따라')).toEqual(['오늘은 ', '해안선을, 따라', ' 걷습니다']);
    expect(splitMatch('Hello World', 'WORLD')).toEqual(['Hello ', 'World', '']);
    expect(splitMatch('abc', 'zzz')).toEqual(['abc', '', '']);
  });
  it('pads a hit inside the media and never returns less than a frame', () => {
    expect(hitRange({ startMs: 1000, endMs: 2000 }, 10_000)).toEqual({ inMs: 750, outMs: 2250 });
    expect(hitRange({ startMs: 100, endMs: 9950 }, 10_000)).toEqual({ inMs: 0, outMs: 10_000 });
    const tiny = hitRange({ startMs: 5, endMs: 6 }, 20, 0);
    expect(tiny.outMs - tiny.inMs).toBeGreaterThanOrEqual(15);
  });
});

describe('export options', () => {
  it('sends nothing at the defaults or without capabilities, and never asks for GPU where there is none', () => {
    const caps = { videotoolbox: true, workers: 4, cacheBytes: 0 };
    expect(renderQuery('auto', 'standard', caps)).toBe('');
    expect(renderQuery('videotoolbox', 'high', caps)).toBe('?encoder=videotoolbox&quality=high');
    expect(renderQuery('videotoolbox', 'draft', { ...caps, videotoolbox: false })).toBe('?quality=draft');
    expect(renderQuery('x264', 'high', null)).toBe('');
  });
});

describe('monitor tap', () => {
  it('accepts both register forms, merges parts, forwards preview patches and clears', () => {
    const tap = createMonitorTap(), el = document.createElement('canvas'), seen: unknown[] = [];
    expect(tap.frame()).toBeNull(); expect(tap.reduction()).toBeNull(); expect(tap.previewed()).toEqual([]);
    tap.register(() => el, { analyser: () => null, reduction: () => -3, previewed: () => ['hpf'] });
    expect([tap.frame(), tap.reduction(), tap.previewed()]).toEqual([el, -3, ['hpf']]);
    tap.register({ reduction: () => -6 });
    expect([tap.frame(), tap.reduction()]).toEqual([el, -6]);
    const off = tap.onPatch((id, p) => seen.push([id, p]));
    tap.previewPatch('c1', { look: 'warm', bypassFx: true }); off(); tap.previewPatch('c1', null);
    expect(seen).toEqual([['c1', { look: 'warm', bypassFx: true }]]);
    tap.register(null);
    expect(tap.frame()).toBeNull();
  });
});

describe('fonts and history helpers', () => {
  it('reads the server font view and ignores junk', () => {
    expect(readFonts({ fonts: [{ id: 'pretendard-700', family: 'Pretendard', weight: 700, bundled: true, url: '/api/editor/fonts/pretendard-700/file' }, { nope: 1 }, null] }))
      .toEqual([{ id: 'pretendard-700', name: 'Pretendard 700', family: 'Pretendard', builtin: true, url: '/api/editor/fonts/pretendard-700/file', weight: 700 }]);
    expect(readFonts(null)).toEqual([]);
  });
  it('time ago is short Korean', () => {
    const now = Date.parse('2026-12-03T12:00:00Z');
    expect(timeAgo('2026-12-03T11:59:50Z', now)).toBe('방금');
    expect(timeAgo('2026-12-03T11:57:00Z', now)).toBe('3분 전');
    expect(timeAgo('2026-12-03T09:00:00Z', now)).toBe('3시간 전');
    expect(timeAgo('2026-12-02T10:00:00Z', now)).toBe('어제');
  });
  it('history popover: label + save, diff lines on hover only, restore asks once in the row', async () => {
    const v = (id: string, extra: Partial<ProjectVersion> = {}): ProjectVersion => ({ id, hash: id, at: new Date().toISOString(), reason: 'manual', revision: 1, title: 't', durationMs: 0,
      counts: { clips: 1, captions: 0, graphics: 0, markers: 0, music: 0 }, diff: { durationMs: 0, seconds: 0, same: false, lines: ['클립 1개 삭제'] }, ...extra });
    const versions: Versions = { ready: true, versions: [v('v2', { label: '컷 정리' }), v('v1', { reason: 'agent' })], reload: async () => {}, snapshot: async () => null, restore: () => Promise.reject(new Error('x')), remove: async () => {} };
    const onSave = vi.fn(async () => v('v3')), onRestore = vi.fn(async () => {});
    render(<UIProvider keymap={{}}><HistoryPopover versions={versions} open onOpenChange={() => {}} onSave={onSave} onRestore={onRestore} /></UIProvider>);
    const rows = screen.getAllByTestId('history-row');
    expect(rows.map((r) => r.getAttribute('data-reason'))).toEqual(['manual', 'agent']);
    expect(rows[0]!.textContent).toContain('컷 정리'); expect(rows[1]!.textContent).toContain('에이전트');
    expect(screen.getByTestId('history-diff').textContent).toBe('');
    fireEvent.pointerEnter(rows[1]!);
    expect(screen.getByTestId('history-diff').textContent).toBe('클립 1개 삭제');
    fireEvent.change(screen.getByTestId('history-label'), { target: { value: '납품 전' } });
    fireEvent.click(screen.getByTestId('history-save'));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('납품 전'));
    fireEvent.click(screen.getAllByTestId('history-restore')[1]!);
    expect(onRestore).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('history-restore-confirm'));
    await waitFor(() => expect(onRestore).toHaveBeenCalledWith(versions.versions[1]));
  });
});
