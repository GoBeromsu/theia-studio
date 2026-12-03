import { beforeEach, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

const store = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) };

const gp = await import('./gradePresets.ts');
const { ColorInspector, gradeCommands } = await import('./ColorInspector.tsx');
const { setLocale } = await import('./theiaLocale.ts');

describe('grade presets', () => {
  beforeEach(() => { store.clear(); gp._resetGradePresetCache(); });
  it('saves, renames, deletes and persists across reloads (clips/projects share the browser store)', () => {
    const p = gp.savePreset('  Warm day ', { exposure: 0.5, temperature: 20, contrast: 0 }, 'not-a-look');
    expect(p).toMatchObject({ name: 'Warm day', grade: { exposure: 0.5, temperature: 20 }, look: null });
    expect(gp.savePreset('   ', {}, null)).toBeNull();
    gp._resetGradePresetCache();
    expect(JSON.parse(store.get(gp.GRADE_PRESETS_KEY)!)).toHaveLength(1);
    expect(gp.renamePreset(p!.id, 'Warmer')).toBe(true);
    expect(gp.renamePreset(p!.id, ' ')).toBe(false);
    expect(gp.useGradePresets).toBeTypeOf('function');
    gp.deletePreset(p!.id);
    expect(JSON.parse(store.get(gp.GRADE_PRESETS_KEY)!)).toEqual([]);
  });
  it('drops malformed stored presets and applies every grade key (full replace)', () => {
    expect(gp.sanitizePresets([{ id: 1 }, null, { id: 'a', name: 'x', grade: { exposure: 99 } }])).toHaveLength(1);
    const full = gp.presetGrade({ id: 'a', name: 'x', grade: { tint: 5 }, look: null });
    expect(full).toMatchObject({ exposure: 0, contrast: 0, saturation: 0, temperature: 0, tint: 5, lift: 0 });
    const cmds = gradeCommands('c1', full, null);
    expect(cmds.map((c) => c.op)).toEqual(['set_grade', 'set_look']);
    expect(cmds[1]).toMatchObject({ look: 'none' });
  });
});

describe('ColorInspector chrome', () => {
  const clip = { id: 'c1', assetId: 'a', inMs: 0, outMs: 4000, grade: { exposure: 0.25 } } as any;
  const props = { clip, run: () => {}, preview: () => {}, tap: { frame: () => null } } as any;
  it('renders presets, before/after, restore and a separate grading settings section without LUT claims', () => {
    setLocale('ko');
    const html = renderToStaticMarkup(<ColorInspector {...props} />);
    for (const id of ['grade-presets', 'grade-before', 'grade-restore', 'grade-settings', 'grade-scopes-toggle']) expect(html).toContain(`data-testid="${id}"`);
    expect(html).toContain('그레이딩 설정');
    expect(html).not.toMatch(/\bLUT\b|Rec\.?\s?709/);
  });
  it('switches app chrome to English', () => {
    setLocale('en');
    const html = renderToStaticMarkup(<ColorInspector {...props} />);
    expect(html).toContain('Grading settings');
    expect(html).toContain('Before / after');
    setLocale('ko');
  });
});
