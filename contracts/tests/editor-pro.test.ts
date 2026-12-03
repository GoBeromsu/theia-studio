import { describe, expect, it } from 'vitest';
import {
  CAPTION_LANGS, carryTranslations, durationOf, overlayOpacityAt, overlayRect, sequenceCaptions, sequenceMusic, sequenceOverlays, validStyleProfile, validateEditorProjectShape,
  withOverlays, type EditorOverlay, type EditorProject,
} from '../editor.ts';
import { COMMANDS, applyCommands, commandsForDomain, type CommandOp } from '../editor-commands.ts';
import { duplicateClip, moveClip, removeClip, splitAt, trimClip } from '../editor-edit.ts';
import { validateEditorGraphics } from '../editor-motion.ts';
import { cutRange } from '../editor-range.ts';
import { makeShort } from '../editor-shorts.ts';
import { ctx, freeze, legacy, pro, rng } from './editor-pro-fixture.ts';

const P = freeze(pro());
const run = (commands: unknown[], project: EditorProject = P) => applyCommands(project, freeze(commands), ctx);
const ok = (commands: unknown[], project: EditorProject = P) => {
  const r = run(commands, project);
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  expect(validateEditorProjectShape(r.project)).toBe(true);
  return r;
};
const err = (commands: unknown[], project: EditorProject = P) => {
  const r = run(commands, project);
  if (r.ok) throw new Error('expected an error');
  expect(r.error.hint.length).toBeGreaterThan(10);
  expect(r.error.hint).not.toMatch(/undefined|NaN|\[object/);
  return [r.error.code, r.error.path];
};
const without = (key: keyof EditorProject): EditorProject => {
  const { [key]: _gone, ...rest } = pro();
  return freeze(rest as EditorProject);
};
const derived = (_k: string, base: string, ms: number) => `${base}_c${ms}`;

describe('compatibility', () => {
  it('projects from version 1 and stages 1-3 round-trip byte-identically through applyCommands([])', () => {
    for (const p of [...legacy(), pro()]) {
      const before = JSON.stringify(p);
      expect(validateEditorProjectShape(p), p.title).toBe(true);
      const r = applyCommands(freeze(p), [], ctx);
      expect(r.ok && JSON.stringify(r.project)).toBe(before);
      expect(r.ok && r.project).toBe(p);
    }
  });
  it('a command on an old project adds none of the new keys', () => {
    for (const p of legacy()) {
      const r = ok([{ op: 'split_clip', at_ms: 400 }], freeze(p));
      expect(Object.keys(r.project)).toEqual(Object.keys(p));
      for (const c of r.project.clips) expect(Object.keys(c).filter((k) => ['grade', 'look', 'videoFade'].includes(k))).toEqual([]);
    }
  });
  it('every new field is optional: removing any one of them leaves a valid project', () => {
    for (const key of ['master', 'overlays', 'captionStyle', 'translations', 'captionLang', 'style'] as const) expect(validateEditorProjectShape(without(key)), key).toBe(true);
  });
  it('commands that set a default leave no key behind', () => {
    const p = freeze(legacy()[0]!);
    const r = ok([
      { op: 'set_grade', clip_id: 'x', exposure: 0 }, { op: 'set_look', clip_id: 'x', look: 'none' }, { op: 'set_video_fade', clip_id: 'x', fade_in_ms: 0 },
      { op: 'set_audio_fx', clip_id: 'x', de_ess: 0 }, { op: 'set_master', width_pct: 100 }, { op: 'set_caption_style', preset: 'clean-bottom' },
      { op: 'set_caption_lang', lang: 'original' }, { op: 'set_style', clear: ['density'] }, { op: 'set_translations', lang: 'en', entries: [{ caption_id: 'y', text: '' }] },
    ], p);
    expect(JSON.stringify(r.project)).toBe(JSON.stringify(p));
    expect(r.summary).toHaveLength(9);
  });
  it('every new command has a Korean title, an English agent description, a strict schema and an example', () => {
    const added: CommandOp[] = ['set_audio_fx', 'set_master', 'set_grade', 'set_look', 'set_video_fade', 'add_overlay', 'set_overlay', 'delete_overlays', 'set_caption_style', 'set_translations', 'set_caption_lang', 'set_style'];
    for (const op of added) {
      const spec = COMMANDS[op];
      expect(/[가-힣]/.test(spec.title), op).toBe(true);
      expect(spec.description).toMatch(/^[A-Z][^\n]*\.$/);
      expect(spec.schema.additionalProperties).toBe(false);
      expect(ok([spec.example]).summary).toHaveLength(1);
      for (const [name, prop] of Object.entries(spec.schema.properties as Record<string, { description?: string }>)) if (name !== 'op') expect(prop.description, `${op}.${name}`).toBeTruthy();
    }
    expect(commandsForDomain('color')).toEqual(['set_grade', 'set_look', 'set_video_fade']);
  });
  it('graphics accept an optional font id and nothing else changes', () => {
    const clips = new Map([['a', { inMs: 0, outMs: 1000 }]]);
    const g = { id: 'g', clipId: 'a', kind: 'title', text: 'T', startMs: 0, endMs: 500 };
    expect(validateEditorGraphics([g], clips)).toBe(true);
    expect(validateEditorGraphics([{ ...g, font: 'pretendard-bold' }], clips)).toBe(true);
    for (const font of ['', 'a b', 5, null, '../x']) expect(validateEditorGraphics([{ ...g, font }], clips), String(font)).toBe(false);
    const r = ok([{ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 400, text: 'Hi', font: 'inter-bold', style: 'box' }]);
    expect(r.project.graphics).toEqual([{ id: 'graphic_n0', clipId: 'a', kind: 'title', text: 'Hi', startMs: 1000, endMs: 1400, font: 'inter-bold', style: 'box' }]);
    expect(ok([{ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 400, text: 'Hi' }]).project.graphics![0]).not.toHaveProperty('font');
    expect(err([{ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 400, text: 'Hi', font: 'a b' }])).toEqual(['wrong_type', 'font']);
    expect(err([{ op: 'add_graphic', kind: 'title', start_ms: 0, end_ms: 400, text: 'Hi', font: 'inter', style: 'neon' }])).toEqual(['invalid_style', 'style']);
  });
});

describe('overlays', () => {
  const o1 = P.overlays![0]!;
  it('validates shape, ranges, unique ids and no overlap within a lane', () => {
    const withList = (overlays: unknown) => validateEditorProjectShape({ ...pro(), overlays } as EditorProject);
    expect(withList([])).toBe(true);
    expect(withList([o1, { ...o1, id: 'o2', lane: 3 }])).toBe(true); // same time, other lane
    expect(withList([o1, { ...o1, id: 'o2', startMs: 2500 }])).toBe(true); // touching
    expect(withList([{ ...o1, opacity: 0, muted: false, fadeInMs: 0, fadeOutMs: 2000 }])).toBe(true);
    const bad: unknown[] = [
      {}, [o1, o1], [o1, { ...o1, id: 'o2', startMs: 2499 }], [{ ...o1, id: 'a' }], [{ ...o1, lane: 1 }], [{ ...o1, lane: 5 }], [{ ...o1, lane: '2' }], [{ ...o1, fit: 'stretch' }], [{ ...o1, x: -0.1 }], [{ ...o1, y: 1.1 }],
      [{ ...o1, scale: 0.04 }], [{ ...o1, scale: 1.01 }], [{ ...o1, opacity: 1.5 }], [{ ...o1, muted: 1 }], [{ ...o1, inMs: 2000 }], [{ ...o1, startMs: -1 }], [{ ...o1, startMs: 1.5 }],
      [{ ...o1, fadeInMs: 1500, fadeOutMs: 600 }], [{ ...o1, fadeInMs: 10_001 }], [{ ...o1, z: 1 }], [{ ...o1, assetId: '' }], [null],
      Array.from({ length: 65 }, (_, i) => ({ ...o1, id: `o${i}`, startMs: i * 2000 })),
    ];
    for (const list of bad) expect(withList(list), JSON.stringify(list).slice(0, 120)).toBe(false);
    expect(withList(Array.from({ length: 64 }, (_, i) => ({ ...o1, id: `o${i}`, startMs: i * 2000 })))).toBe(true);
    expect(validateEditorProjectShape({ ...pro(), music: [{ id: 'ov1', assetId: 'bb', startMs: 0, inMs: 0, outMs: 100 }] })).toBe(false); // ids shared with music
  });
  it('sequenceOverlays clamps to the sequence end like music and sorts by start, lane, id', () => {
    expect(durationOf(P)).toBe(5000);
    expect(sequenceOverlays(P).map((o) => [o.id, o.lane, o.seqStartMs, o.seqEndMs, o.inMs, o.outMs])).toEqual([['ov1', 2, 500, 2500, 0, 2000], ['ov2', 3, 4000, 5000, 1000, 2000]]);
    expect(sequenceOverlays({ clips: P.clips, overlays: [{ ...o1, startMs: 5000 }] })).toEqual([]);
    expect(sequenceOverlays({ clips: P.clips, overlays: [{ ...o1, startMs: 4900, fadeInMs: 200, fadeOutMs: 500 }] })[0]).toMatchObject({ outMs: 100, fadeInMs: 100 });
    expect(sequenceOverlays({ clips: P.clips })).toEqual([]);
    expect(sequenceOverlays({ clips: P.clips, overlays: [{ ...o1, id: 'z', lane: 3 }, { ...o1, id: 'y', lane: 3 }, o1] }).map((o) => o.id)).toEqual(['ov1', 'y', 'z']);
  });
  it('overlayRect gives the same even-pixel rectangle to preview and export; opacity follows the fades', () => {
    expect(overlayRect({ x: 0.5, y: 0.5, scale: 1 }, { w: 1920, h: 1080 }, { w: 1920, h: 1080 })).toEqual({ width: 1920, height: 1080, left: 0, top: 0 });
    expect(overlayRect({ x: 0.8, y: 0.2, scale: 0.3 }, { w: 1920, h: 1080 }, { w: 1920, h: 1080 })).toEqual({ width: 576, height: 324, left: 1248, top: 54 });
    expect(overlayRect({ x: 0.5, y: 0.5, scale: 0.333 }, { w: 1000, h: 1000 }, { w: 1080, h: 1920 })).toEqual({ width: 360, height: 360, left: 360, top: 780 });
    expect(overlayRect({ x: 0, y: 1, scale: 0.05 }, { w: 0, h: 0 }, { w: 1920, h: 1080 })).toEqual({ width: 96, height: 54, left: -48, top: 1053 });
    const o = { inMs: 0, outMs: 2000, opacity: 0.5, fadeInMs: 200, fadeOutMs: 400 };
    expect([0, 100, 200, 1000, 1800, 2000].map((t) => overlayOpacityAt(o, t))).toEqual([0, 0.25, 0.5, 0.5, 0.25, 0]);
    expect(overlayOpacityAt({ inMs: 0, outMs: 100 }, 50)).toBe(1);
  });
  it('add_overlay places an overlay with defaults; set_overlay patches; delete_overlays omits the key', () => {
    const added = ok([{ op: 'add_overlay', asset_id: 'bb', lane: 2, start_ms: 2500 }]);
    expect(added.project.overlays![2]).toEqual({ id: 'overlay_n0', assetId: 'bb', lane: 2, startMs: 2500, inMs: 0, outMs: 9000, x: 0.5, y: 0.5, scale: 0.35 });
    expect(added.created).toEqual([{ index: 0, ids: ['overlay_n0'] }]);
    expect(added.summary).toEqual(['2.5초에 오버레이 추가 (V2, 9초)']);
    expect(ok([{ op: 'add_overlay', asset_id: 'aa', lane: 3, start_ms: 0, in_ms: 100, out_ms: 600, x: 0, y: 1, scale: 0.05, opacity: 0.4, muted: true }]).project.overlays![2])
      .toEqual({ id: 'overlay_n0', assetId: 'aa', lane: 3, startMs: 0, inMs: 100, outMs: 600, x: 0, y: 1, scale: 0.05, opacity: 0.4, muted: true });
    expect(ok([{ op: 'add_overlay', asset_id: 'aa', lane: 3, start_ms: 0, out_ms: 600, opacity: 1, muted: false }]).project.overlays![2]).not.toHaveProperty('opacity');
    const set = ok([{ op: 'set_overlay', overlay_id: 'ov1', lane: 3, start_ms: 0, out_ms: 1000, x: 0.1, scale: 0.5, opacity: 0.9, fade_out_ms: 300, muted: true }]);
    expect(set.project.overlays![0]).toEqual({ id: 'ov1', assetId: 'bb', lane: 3, startMs: 0, inMs: 0, outMs: 1000, x: 0.1, y: 0.2, scale: 0.5, opacity: 0.9, fadeInMs: 200, fadeOutMs: 300, muted: true });
    expect(ok([{ op: 'set_overlay', overlay_id: 'ov1', out_ms: 100 }]).project.overlays![0]!.fadeInMs).toBe(100); // inherited fade clamped
    expect(ok([{ op: 'set_overlay', overlay_id: 'ov2', opacity: 1, muted: false }]).project.overlays![1]).toEqual({ id: 'ov2', assetId: 'aa', lane: 3, startMs: 4000, inMs: 1000, outMs: 4000, x: 0.5, y: 0.5, scale: 1 });
    expect(ok([{ op: 'delete_overlays', overlay_ids: ['ov1'] }]).project.overlays!.map((o) => o.id)).toEqual(['ov2']);
    const none = ok([{ op: 'delete_overlays', overlay_ids: ['ov2', 'ov1'] }]);
    expect('overlays' in none.project).toBe(false);
    expect(Object.keys(ok([{ op: 'set_overlay', overlay_id: 'ov1', x: 0.3 }]).project)).toEqual(Object.keys(P));
  });
  it('rejects bad overlay commands with a code and a path', () => {
    expect(err([{ op: 'add_overlay', asset_id: 'zz', lane: 2, start_ms: 0 }])).toEqual(['unknown_asset', 'asset_id']);
    expect(err([{ op: 'add_overlay', asset_id: 'bb', lane: 1, start_ms: 0 }])).toEqual(['out_of_range', 'lane']);
    expect(err([{ op: 'add_overlay', asset_id: 'bb', lane: 2, start_ms: 1000 }])).toEqual(['overlap', 'start_ms']);
    expect(err([{ op: 'add_overlay', asset_id: 'bb', lane: 2, start_ms: 5000 }])).toEqual(['outside_timeline', 'start_ms']);
    expect(err([{ op: 'add_overlay', asset_id: 'bb', lane: 2, start_ms: 3000, out_ms: 9001 }])).toEqual(['outside_source', 'out_ms']);
    expect(err([{ op: 'add_overlay', asset_id: 'bb', lane: 2, start_ms: 3000, in_ms: 500, out_ms: 500 }])).toEqual(['invalid_range', 'out_ms']);
    expect(err([{ op: 'add_overlay', asset_id: 'bb', lane: 2, start_ms: 3000, in_ms: 0, out_ms: 20 }])).toEqual(['too_short', 'out_ms']);
    expect(err([{ op: 'add_overlay', asset_id: 'bb', lane: 2, start_ms: 3000, scale: 0.01 }])).toEqual(['out_of_range', 'scale']);
    expect(err([{ op: 'add_overlay', asset_id: 'bb', lane: 2, start_ms: 3000, fade_in_ms: 5 }])).toEqual(['unknown_key', 'fade_in_ms']);
    expect(err([{ op: 'set_overlay', overlay_id: 'nope', x: 0 }])).toEqual(['unknown_overlay', 'overlay_id']);
    expect(err([{ op: 'set_overlay', overlay_id: 'ov1' }])).toEqual(['empty_patch', '']);
    expect(err([{ op: 'set_overlay', overlay_id: 'ov1', fade_in_ms: 1500, fade_out_ms: 600 }])).toEqual(['invalid_fades', 'fade_out_ms']);
    expect(err([{ op: 'set_overlay', overlay_id: 'ov1', out_ms: 9500 }])).toEqual(['outside_source', 'out_ms']);
    expect(err([{ op: 'set_overlay', overlay_id: 'ov2', lane: 2, start_ms: 2000 }])).toEqual(['overlap', 'start_ms']);
    expect(err([{ op: 'set_overlay', overlay_id: 'ov2', start_ms: 600, out_ms: 2000 }, { op: 'set_overlay', overlay_id: 'ov2', lane: 2 }])).toEqual(['overlap', 'lane']);
    expect(err([{ op: 'delete_overlays', overlay_ids: ['ov1', 'nope'] }])).toEqual(['unknown_overlay', 'overlay_ids[1]']);
    const full = freeze({ ...pro(), overlays: Array.from({ length: 64 }, (_, i) => ({ ...o1, id: `o${i}`, lane: 3 as const, startMs: i * 2000 })) });
    expect(err([{ op: 'add_overlay', asset_id: 'bb', lane: 2, start_ms: 0, out_ms: 100 }], full)).toEqual(['limit', '']);
  });
  it('overlays never ripple: cuts, splits, moves and deletes of clips leave them alone (property)', () => {
    const next = rng(31);
    for (let i = 0; i < 150; i++) {
      const a = Math.floor(next() * 4900), b = a + 1 + Math.floor(next() * (4999 - a));
      const edits = [cutRange(P, a, b), splitAt(P, 34 + Math.floor(next() * 2900), derived), moveClip(P, 'a', 1), removeClip(P, 'b'), trimClip(P, 'a', 1000, 2000, 10_000), duplicateClip(P, 'a', (_k, base) => `${base}_d`)];
      for (const p of edits) {
        expect(validateEditorProjectShape(p)).toBe(true);
        expect(p.overlays).toBe(P.overlays);
        expect(p.music).toBe(P.music);
      }
    }
    const shorter = removeClip(P, 'b'); // 3000 ms left: ov2 at 4000 is no longer shown but still stored
    expect(shorter.overlays).toHaveLength(2);
    expect(sequenceOverlays(shorter).map((o) => o.id)).toEqual(['ov1']);
  });
  it('a derived clip id never collides with an overlay id', () => {
    const p = freeze({ ...pro(), overlays: [{ ...o1, id: 'a_c2000' }] });
    const cut = cutRange(p, 900, 1000); // tail would be a_c2000
    expect(cut.clips.map((c) => c.id)).toEqual(['a', 'a_c2000_2', 'b']);
    expect(ok([{ op: 'split_clip', at_ms: 1000 }], p).project.clips.map((c) => c.id)).toEqual(['a', 'a_c2000_2', 'b']);
  });
});

describe('translations', () => {
  it('validates languages and text; orphaned entries are tolerated', () => {
    const t = (translations: unknown) => validateEditorProjectShape({ ...pro(), translations } as EditorProject);
    expect(CAPTION_LANGS).toEqual(['en', 'ko', 'ja', 'zh', 'es', 'de', 'fr', 'vi', 'id', 'pt']);
    for (const good of [{}, { en: {} }, { en: { cap1: 'x' }, pt: { cap2: 'y' } }, { en: { gone: 'kept until the next command' } }]) expect(t(good), JSON.stringify(good)).toBe(true);
    for (const bad of [null, [], { xx: {} }, { EN: {} }, { en: null }, { en: [] }, { en: { cap1: '' } }, { en: { cap1: '  ' } }, { en: { cap1: 5 } }, { en: { 'bad id': 'x' } }, { en: { cap1: 'x'.repeat(2001) } }])
      expect(t(bad), JSON.stringify(bad).slice(0, 80)).toBe(false);
    for (const lang of ['en', 'pt']) expect(validateEditorProjectShape({ ...pro(), captionLang: lang } as EditorProject)).toBe(true);
    for (const lang of ['xx', 'original', '', 5, null]) expect(validateEditorProjectShape({ ...pro(), captionLang: lang } as EditorProject), String(lang)).toBe(false);
  });
  it('sequenceCaptions(project, lang) translates per caption and falls back to the original', () => {
    expect(sequenceCaptions(P).map((c) => c.text)).toEqual(['가운데를 지나는 자막', '두 번째 자막']);
    expect(sequenceCaptions(P)).toEqual(sequenceCaptions(without('translations')));
    expect(sequenceCaptions(P, 'en').map((c) => [c.id, c.text, c.original])).toEqual([['cap1', 'A caption across the middle', '가운데를 지나는 자막'], ['cap2', 'Second caption', '두 번째 자막']]);
    expect(sequenceCaptions(P, 'ja').map((c) => [c.id, c.text, c.original])).toEqual([['cap1', '真ん中の字幕', '가운데를 지나는 자막'], ['cap2', '두 번째 자막', undefined]]);
    expect(sequenceCaptions(P, P.captionLang)).toEqual(sequenceCaptions(P, 'en'));
    for (const lang of ['de', 'xx', '', null, undefined, '__proto__', 'constructor']) expect(sequenceCaptions(P, lang)).toEqual(sequenceCaptions(P));
    expect(sequenceCaptions(P, 'en').map((c) => [c.seqStartMs, c.seqEndMs])).toEqual([[500, 2500], [3000, 3400]]);
  });
  it('set_translations stores, replaces and removes entries; set_caption_lang picks the language', () => {
    const r = ok([{ op: 'set_translations', lang: 'de', entries: [{ caption_id: 'cap2', text: ' Zweite ' }, { caption_id: 'cap1', text: 'Erste\nZeile' }] }]);
    expect(r.project.translations!.de).toEqual({ cap2: 'Zweite', cap1: 'Erste\nZeile' });
    expect(r.summary).toEqual(['번역 (de): 2개 저장']);
    expect(Object.keys(r.project.translations!)).toEqual(['en', 'ja', 'de']);
    expect(ok([{ op: 'set_translations', lang: 'en', entries: [{ caption_id: 'cap1', text: 'New' }] }]).project.translations!.en).toEqual({ cap1: 'New', cap2: 'Second caption' });
    const gone = ok([{ op: 'set_translations', lang: 'ja', entries: [{ caption_id: 'cap1', text: '' }, { caption_id: 'cap2', text: '' }] }]);
    expect(Object.keys(gone.project.translations!)).toEqual(['en']);
    expect(gone.summary).toEqual(['번역 (ja): 0개 저장 · 1개 삭제']);
    const all = ok([{ op: 'set_translations', lang: 'ja', entries: [{ caption_id: 'cap1', text: '' }] }, { op: 'set_translations', lang: 'en', entries: [{ caption_id: 'cap1', text: '' }, { caption_id: 'cap2', text: '' }] }]);
    expect('translations' in all.project).toBe(false);
    expect(ok([{ op: 'set_caption_lang', lang: 'ja' }]).project.captionLang).toBe('ja');
    expect(ok([{ op: 'set_caption_lang', lang: 'vi' }]).project.captionLang).toBe('vi'); // a language without entries simply shows the originals
    expect('captionLang' in ok([{ op: 'set_caption_lang', lang: 'original' }]).project).toBe(false);
    const fresh = ok([{ op: 'set_translations', lang: 'en', entries: [{ caption_id: 'cap1', text: 'Hi' }] }], without('translations'));
    expect(fresh.project.translations).toEqual({ en: { cap1: 'Hi' } });
  });
  it('rejects bad translation commands with a code and a path', () => {
    const e = (entries: unknown, lang: unknown = 'en') => err([{ op: 'set_translations', lang, entries }]);
    expect(e([{ caption_id: 'cap1', text: 'x' }], 'xx')).toEqual(['out_of_range', 'lang']);
    expect(e([])).toEqual(['out_of_range', 'entries']);
    expect(e('cap1')).toEqual(['wrong_type', 'entries']);
    expect(e(['cap1'])).toEqual(['wrong_type', 'entries[0]']);
    expect(e([{ caption_id: 'cap1' }])).toEqual(['missing_key', 'entries[0].text']);
    expect(e([{ text: 'x' }])).toEqual(['missing_key', 'entries[0].caption_id']);
    expect(e([{ caption_id: 'cap1', text: 'x', lang: 'en' }])).toEqual(['unknown_key', 'entries[0].lang']);
    expect(e([{ caption_id: 'cap1', text: 5 }])).toEqual(['wrong_type', 'entries[0].text']);
    expect(e([{ caption_id: 5, text: 'x' }])).toEqual(['wrong_type', 'entries[0].caption_id']);
    expect(e([{ caption_id: 'cap1', text: 'x' }, { caption_id: 'cap1', text: 'y' }])).toEqual(['duplicate_id', 'entries[1].caption_id']);
    expect(e([{ caption_id: 'cap1', text: 'x' }, { caption_id: 'nope', text: 'y' }])).toEqual(['unknown_caption', 'entries[1].caption_id']);
    expect(e([{ caption_id: 'cap1', text: 'x'.repeat(2001) }])).toEqual(['invalid_text', 'entries[0].text']);
    expect(e([{ caption_id: 'cap1', text: 'a\u0000b' }])).toEqual(['invalid_text', 'entries[0].text']);
    expect(e(Array.from({ length: 501 }, () => ({ caption_id: 'cap1', text: 'x' })))).toEqual(['out_of_range', 'entries']);
    expect(err([{ op: 'set_caption_lang', lang: 'xx' }])).toEqual(['out_of_range', 'lang']);
    expect(err([{ op: 'set_caption_lang' }])).toEqual(['missing_key', 'lang']);
  });
  it('translations follow their caption through split, range cut, duplicate, trim and delete', () => {
    const split = splitAt(P, 1000, derived); // cap1 (seq 500..2500) is divided at source 2000
    expect(split.captions.map((c) => c.id)).toEqual(['cap1', 'cap1_c2000', 'cap2']);
    expect(split.translations).toEqual({ en: { cap1: 'A caption across the middle', cap2: 'Second caption', cap1_c2000: 'A caption across the middle' }, ja: { cap1: '真ん中の字幕', cap1_c2000: '真ん中の字幕' } });
    expect(sequenceCaptions(split, 'ja').map((c) => c.text)).toEqual(['真ん中の字幕', '真ん中の字幕', '두 번째 자막']);
    const cut = cutRange(P, 1000, 1500);
    expect(cut.captions.map((c) => c.id)).toEqual(['cap1', 'cap1_c2500', 'cap2']);
    expect(cut.translations!.ja).toEqual({ cap1: '真ん中の字幕', cap1_c2500: '真ん中の字幕' });
    const dup = ok([{ op: 'duplicate_clip', clip_id: 'a' }]).project;
    expect(dup.translations!.en).toEqual({ cap1: 'A caption across the middle', cap2: 'Second caption', cap1_d0: 'A caption across the middle' });
    expect(removeClip(P, 'a').translations).toEqual({ en: { cap2: 'Second caption' } });
    expect(trimClip(P, 'a', 3600, 4000, 10_000).translations).toEqual({ en: { cap2: 'Second caption' } });
    expect(ok([{ op: 'delete_captions', caption_ids: ['cap1'] }]).project.translations).toEqual({ en: { cap2: 'Second caption' } });
    expect('translations' in ok([{ op: 'delete_captions', caption_ids: ['cap1', 'cap2'] }]).project).toBe(false);
    expect('translations' in ok([{ op: 'delete_clips', clip_ids: ['a'] }, { op: 'delete_captions', caption_ids: ['cap2'] }]).project).toBe(false);
    expect(moveClip(P, 'a', 1).translations).toBe(P.translations);
    expect(ok([{ op: 'edit_caption', caption_id: 'cap1', text: '고침' }]).project.translations).toEqual(P.translations);
  });
  it('a command prunes entries left behind by an edit made outside the commands', () => {
    const stale = freeze({ ...pro(), translations: { en: { cap1: 'kept', ghost: 'stale' }, ja: { ghost: 'stale' } } });
    expect(validateEditorProjectShape(stale)).toBe(true);
    expect(sequenceCaptions(stale, 'en').map((c) => c.text)).toEqual(['kept', '두 번째 자막']);
    expect(ok([{ op: 'set_marker', at_ms: 100, label: 'x' }], stale).project.translations).toEqual({ en: { cap1: 'kept' } });
    expect(ok([], stale).project).toBe(stale);
    expect(carryTranslations(P)).toBe(P);
    expect(carryTranslations(without('translations'))).toEqual(without('translations'));
  });
  it('every translation always points at a live caption after any batch (property)', () => {
    const next = rng(77);
    const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!;
    for (let i = 0; i < 150; i++) {
      let p: EditorProject = P;
      for (let step = 0; step < 6; step++) {
        const total = durationOf(p);
        if (!p.clips.length || total < 2) break;
        const a = Math.floor(next() * (total - 1)), b = Math.min(total, a + 1 + Math.floor(next() * 800));
        const command = pick<unknown>([
          { op: 'split_clip', at_ms: a }, { op: 'ripple_delete', start_ms: a, end_ms: b }, { op: 'duplicate_clip', clip_id: pick(p.clips).id },
          { op: 'delete_clips', clip_ids: [pick(p.clips).id] }, ...(p.captions.length ? [{ op: 'delete_captions', caption_ids: [pick(p.captions).id] }, { op: 'set_translations', lang: pick(CAPTION_LANGS), entries: [{ caption_id: pick(p.captions).id, text: `t${step}` }] }] : []),
        ]);
        const r = applyCommands(p, [command], ctx);
        if (!r.ok) continue;
        p = r.project;
        expect(validateEditorProjectShape(p)).toBe(true);
        const ids = new Set(p.captions.map((c) => c.id));
        for (const words of Object.values(p.translations ?? {})) {
          expect(Object.keys(words!).length).toBeGreaterThan(0);
          for (const id of Object.keys(words!)) expect(ids.has(id), `${JSON.stringify(command)} ${id}`).toBe(true);
        }
      }
    }
  });
});

describe('style profile', () => {
  it('validates strictly', () => {
    for (const s of [{}, { graphics: [] }, { graphics: ['title', 'cta'], graphicStyle: 'box', edit: ['jump-cut', 'j-cut'], density: 'rich' }]) expect(validStyleProfile(s), JSON.stringify(s)).toBe(true);
    for (const s of [null, [], { graphics: ['banner'] }, { graphics: ['title', 'title'] }, { graphics: 'title' }, { graphicStyle: 'neon' }, { edit: ['Jump Cut'] }, { edit: ['a', 'a'] },
      { edit: Array.from({ length: 13 }, (_, i) => `e${i}`) }, { density: 'dense' }, { tone: 'x' }]) {
      expect(validStyleProfile(s), JSON.stringify(s)).toBe(false);
      expect(validateEditorProjectShape({ ...pro(), style: s } as EditorProject)).toBe(false);
    }
  });
  it('set_style patches, clears and omits the key when empty', () => {
    expect(ok([{ op: 'set_style', density: 'rich', graphics: [] }]).project.style).toEqual({ graphics: [], graphicStyle: 'bold', edit: ['jump-cut'], density: 'rich' });
    expect(ok([{ op: 'set_style', clear: ['graphics', 'edit'], graphic_style: 'clean' }]).project.style).toEqual({ graphicStyle: 'clean', density: 'sparse' });
    expect('style' in ok([{ op: 'set_style', clear: ['graphics', 'graphic_style', 'edit', 'density'] }]).project).toBe(false);
    expect(ok([{ op: 'set_style', edit: ['l-cut', 'match-cut'] }], without('style')).project.style).toEqual({ edit: ['l-cut', 'match-cut'] });
    expect(ok([{ op: 'set_style', density: 'normal' }]).summary).toEqual(['스타일 프로필: 밀도 normal']);
    expect(err([{ op: 'set_style' }])).toEqual(['empty_patch', '']);
    expect(err([{ op: 'set_style', graphics: ['banner'] }])).toEqual(['out_of_range', 'graphics[0]']);
    expect(err([{ op: 'set_style', graphics: ['title', 'title'] }])).toEqual(['duplicate_id', 'graphics[1]']);
    expect(err([{ op: 'set_style', edit: ['Bad Name'] }])).toEqual(['out_of_range', 'edit[0]']);
    expect(err([{ op: 'set_style', edit: Array.from({ length: 13 }, (_, i) => `e${i}`) }])).toEqual(['out_of_range', 'edit']);
    expect(err([{ op: 'set_style', edit: 'jump-cut' }])).toEqual(['wrong_type', 'edit']);
    expect(err([{ op: 'set_style', density: 'rich', clear: ['density'] }])).toEqual(['conflicting_fields', 'clear[0]']);
  });
});

describe('makeShort carries the stage-4 fields', () => {
  it('keeps colour, fx, caption style, translations, master and style; trims overlays like music', () => {
    const p = freeze({ ...pro(), music: [{ id: 'mu', assetId: 'bb', startMs: 0, inMs: 0, outMs: 5000 }] });
    const short = makeShort(p, { startMs: 1000, endMs: 4500 });
    expect(validateEditorProjectShape(short)).toBe(true);
    expect(short.aspect).toBe('9:16');
    expect(durationOf(short)).toBe(3500);
    const a = short.clips[0]!;
    expect([a.grade, a.look, a.audio?.fx]).toEqual([p.clips[0]!.grade, 'warm-film', p.clips[0]!.audio!.fx]);
    expect([a.videoFade, a.audio?.fadeInMs, a.audio?.fadeOutMs]).toEqual([{ inMs: 500, outMs: 400 }, 300, 200]); // a clip that is only shortened keeps both fades
    expect([short.master, short.captionStyle, short.captionLang, short.style]).toEqual([p.master, p.captionStyle, 'en', p.style]);
    expect(short.overlays).toEqual([
      { id: 'ov1', assetId: 'bb', lane: 2, startMs: 0, inMs: 500, outMs: 2000, x: 0.8, y: 0.2, scale: 0.3, fadeInMs: 200 },
      { id: 'ov2', assetId: 'aa', lane: 3, startMs: 3000, inMs: 1000, outMs: 1500, x: 0.5, y: 0.5, scale: 1, opacity: 0.5, muted: true },
    ]);
    expect(sequenceMusic(short)).toHaveLength(1);
    expect(sequenceCaptions(short, 'en').map((c) => c.text)).toEqual(['A caption across the middle', 'Second caption']);
    expect(Object.keys(short.translations!.en!).sort()).toEqual(short.captions.map((c) => c.id).sort());
    const tail = makeShort(p, { startMs: 3000, endMs: 3900 });
    expect('overlays' in tail).toBe(false);
    expect(tail.translations).toEqual({ en: { cap2: 'Second caption' } });
    expect(makeShort(legacy()[2]!, { startMs: 0, endMs: 500 })).not.toHaveProperty('overlays');
  });
});

describe('withOverlays', () => {
  it('keeps the key position and omits an empty list', () => {
    const o: EditorOverlay = P.overlays![0]!;
    expect(Object.keys(withOverlays(P, [o]))).toEqual(Object.keys(P));
    expect('overlays' in withOverlays(P, [])).toBe(false);
    expect('overlays' in withOverlays(P, undefined)).toBe(false);
  });
});
