import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateEditorProjectShape, type EditorProject } from '../../../../contracts/editor.ts';
import { CAPTION_PRESETS } from '../../../../contracts/editor-captions.ts';
import { LOOKS } from '../../../../contracts/editor-grade.ts';
import { Assistant } from './Assistant.tsx';
import {
  DEFAULT_BRIEF,
  DirectorPanel,
  MAX_SHARED_FRAMES,
  NEUTRAL_TITLE,
  ROLE_COPY,
  ROLE_IDS,
  parseRoles,
  directorRequest,
  editedTitle,
  pollJob,
  restoreFromDirector,
  sanitizeForDirector,
  timelineLabel,
  type DirectorJob,
  type DirectorRole,
} from './DirectorPanel.tsx';

const base: EditorProject = {
  version: 1,
  title: '/Users/me/Movies/비밀 촬영본_final.mov',
  aspect: '16:9',
  muted: false,
  clips: [
    { id: 'c1', assetId: 'a1', inMs: 0, outMs: 4000 },
    { id: 'c2', assetId: 'a1', inMs: 6000, outMs: 9000 },
  ],
  captions: [{ id: 'k1', clipId: 'c1', startMs: 500, endMs: 1500, text: '안녕하세요' }],
  graphics: [{ id: 'g1', clipId: 'c1', kind: 'title', text: '오프닝', startMs: 0, endMs: 1000 }],
};
const noop = () => {};
const panel = (over: Partial<Parameters<typeof DirectorPanel>[0]> = {}) =>
  renderToString(
    createElement(DirectorPanel, {
      project: base,
      projectId: 'p1',
      blocked: false,
      latest: () => base,
      onBusy: noop,
      onPreview: () => true,
      onCreate: async () => {},
      ...over,
    }),
  ).replace(/<!-- -->/g, '');

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(() => Promise.reject(new Error('network is not allowed in unit tests')));
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => vi.unstubAllGlobals());

describe('DirectorPanel initial render', () => {
  it('shows one primary button with a populated, editable brief and sends nothing', () => {
    const html = panel();
    expect(html).toContain('data-testid="director-panel"');
    expect(html).toContain('aria-label="자동 편집본 만들기"');
    expect(html).toMatch(/<textarea[^>]*data-testid="director-brief"/);
    expect(html).toContain(DEFAULT_BRIEF);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('keeps the run button disabled until an available provider is known', () => {
    expect(panel()).toMatch(/data-testid="director-submit"[^>]*disabled/);
  });
  it('sharing is two icon toggles, off by default, named by exactly what is sent; no helper paragraphs', () => {
    const html = panel();
    expect(html).toMatch(/aria-label="장면 사진 최대 \d+장 보내기"[^>]*aria-pressed="false"|aria-pressed="false"[^>]*aria-label="장면 사진 최대 \d+장 보내기"/);
    expect(html).toMatch(/aria-label="자막 글자 보내기"[^>]*aria-pressed="false"|aria-pressed="false"[^>]*aria-label="자막 글자 보내기"/);
    expect(html).toContain(`최대 ${MAX_SHARED_FRAMES}장`);
    expect(html).not.toMatch(/<p[ >]/);
    expect(html).not.toContain('<details');
    expect(html).not.toContain(base.title);
  });
  it('keeps presets and run settings behind icon triggers', () => {
    const html = panel();
    expect(html).toContain('data-testid="director-presets"');
    expect(html).toContain('data-testid="director-settings"');
    expect(html).not.toContain('director-preset-screen');
  });
});

describe('privacy-preserving request', () => {
  it('never sends the title and blanks caption/graphic text unless opted in', () => {
    const req = directorRequest(base, 'sub', '  다듬어 줘 ', false, false);
    expect(req.consent).toBe(true);
    expect(req.instruction).toBe('다듬어 줘');
    expect(req.project.title).toBe(NEUTRAL_TITLE);
    expect(JSON.stringify(req)).not.toContain('비밀');
    expect(JSON.stringify(req)).not.toContain('/Users');
    expect(req.project.captions[0]!.text).toBe('[C1]');
    expect(req.project.graphics?.[0]?.text).toBe('[G1]');
    expect(JSON.stringify(req)).not.toContain('안녕하세요');
    expect(JSON.stringify(req)).not.toContain('오프닝');
    expect(req.project.clips).toEqual(base.clips);
  });
  it('includes existing caption text only for an opted-in run, still without the title', () => {
    const req = directorRequest(base, 'sub', 'x', true, true);
    expect(req.shareText && req.shareFrames).toBe(true);
    expect(req.project.captions[0]!.text).toBe('안녕하세요');
    expect(req.project.title).toBe(NEUTRAL_TITLE);
  });
});

describe('result restoration', () => {
  it('names the new project from the original title and restores blanked text', () => {
    const proposed = sanitizeForDirector({ ...base, clips: [base.clips[0]!] }, false);
    const out = restoreFromDirector(base, proposed, editedTitle(base.title))!;
    expect(out.title.startsWith(base.title)).toBe(true);
    expect(out.title).toContain('자동 편집본');
    expect(out.captions[0]!.text).toBe('안녕하세요');
    expect(out.graphics?.[0]?.text).toBe('오프닝');
  });
  it('restores exact words on split segments whose cues got new ids', () => {
    const sent = sanitizeForDirector(base, false);
    const proposed = {
      ...sent,
      clips: [
        { id: 'c1a', assetId: 'a1', inMs: 0, outMs: 1000 },
        { id: 'c1b', assetId: 'a1', inMs: 1000, outMs: 4000 },
      ],
      captions: [
        { id: 'k1a', clipId: 'c1a', startMs: 500, endMs: 1000, text: '[C1]' },
        { id: 'k1b', clipId: 'c1b', startMs: 1000, endMs: 1500, text: '[C1]' },
        { id: 'k9', clipId: 'c1b', startMs: 2000, endMs: 2500, text: '[C9]' },
      ],
      graphics: [
        { id: 'g1', clipId: 'c1a', kind: 'title', text: '[G1]', startMs: 0, endMs: 1000 },
        { id: 'gNew', clipId: 'c1b', kind: 'callout', text: 'Key moment', startMs: 1200, endMs: 2000 },
      ],
    };
    const out = restoreFromDirector(base, proposed)!;
    expect(out).not.toBeNull();
    expect(out.captions.map((c) => c.text)).toEqual(['안녕하세요', '안녕하세요']);
    expect(out.graphics?.map((g) => g.text)).toEqual(['오프닝', 'Key moment']);
    expect(JSON.stringify(out)).not.toMatch(/\[(C|G)\d+\]/);
  });
  it('keeps long titles valid', () => {
    expect(editedTitle('가'.repeat(200)).length).toBeLessThanOrEqual(160);
  });
  it('rejects invalid or foreign-media proposals', () => {
    expect(restoreFromDirector(base, { nope: 1 })).toBeNull();
    expect(
      restoreFromDirector(base, { ...base, clips: [{ id: 'x', assetId: 'other', inMs: 0, outMs: 10 }], captions: [], graphics: [] }),
    ).toBeNull();
  });
  it('describes clip, caption and graphic counts for assistive tech', () => {
    expect(timelineLabel(base)).toContain('그래픽 1개');
    expect(timelineLabel(base)).toContain('클립 2개');
  });
});

describe('pollJob (offline fake api)', () => {
  it('stops without another request once the user stops', async () => {
    let stopped = false;
    const get = vi.fn(async (): Promise<DirectorJob> => {
      stopped = true;
      return { id: 'j', status: 'analyzing', message: '' };
    });
    const r = await pollJob('j', { api: { get: get as never, delete: vi.fn() as never }, stop: () => stopped, onUpdate: noop, sleep: async () => {} });
    expect(r).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });
  it('returns the terminal job and reports progress', async () => {
    const seq: DirectorJob[] = [
      { id: 'j', status: 'analyzing', message: 'a' },
      { id: 'j', status: 'planning', message: 'b' },
      { id: 'j', status: 'failed', message: 'c', error: 'quota' },
    ];
    const seen: string[] = [];
    const r = await pollJob('j', {
      api: { get: (async () => seq.shift()!) as never, delete: vi.fn() as never },
      stop: () => false,
      onUpdate: (j) => seen.push(j.status),
      sleep: async () => {},
    });
    expect(r?.error).toBe('quota');
    expect(seen).toEqual(['analyzing', 'planning', 'failed']);
  });
});

describe('Assistant integration', () => {
  const common = {
    project: base,
    selected: null,
    busy: '',
    error: '',
    preview: true,
    onPreview: noop,
    onRun: noop,
    onApply: noop,
    onDiscard: noop,
  };
  it('places the director above the local quick tools', () => {
    const html = renderToString(
      createElement(Assistant, { ...common, proposal: null, director: createElement('div', { id: 'dr-slot' }) }),
    );
    expect(html.indexOf('dr-slot')).toBeGreaterThan(-1);
    expect(html.indexOf('dr-slot')).toBeLessThan(html.indexOf('무음 줄이기'));
    expect(html).toContain('data-testid="assistant-command"');
    expect(html).toContain('빠른 편집');
  });
  it('shows an accessible graphic count and a save-as-new option for director proposals', () => {
    const next = { ...base, clips: [base.clips[0]!], graphics: [] };
    const html = renderToString(
      createElement(Assistant, {
        ...common,
        proposal: { project: next, summary: 's', details: [], engine: 'e', base, source: 'director' },
        onSaveCopy: noop,
      }),
    ).replace(/<!-- -->/g, '');
    expect(html).toContain('aria-label="그래픽 1개에서 0개로"');
    expect(html).toContain('role="img"');
    expect(html).toContain('data-testid="director-apply-copy"');
    expect(html).toContain('data-testid="director-reject"');
    expect(html).toContain('data-testid="proposal-apply"');
  });
});

describe('framing preservation', () => {
  const framed = { ...base, clips: base.clips.map((c, i) => (i ? c : { ...c, framing: { zoom: 1.5, x: 0.2, y: 0.1 } })) } as typeof base;
  it('sends only a valid numeric framing and drops malformed ones', () => {
    expect((sanitizeForDirector(framed, false).clips[0] as { framing?: unknown }).framing).toEqual({ zoom: 1.5, x: 0.2, y: 0.1 });
    const bad = { ...base, clips: [{ ...base.clips[0]!, framing: { zoom: 9, x: 0, y: 0, path: '/p' } }] } as unknown as typeof base;
    expect(sanitizeForDirector(bad, false).clips[0]).not.toHaveProperty('framing');
  });
  it('keeps the crop on split clips the director returned', () => {
    const sent = sanitizeForDirector(framed, false);
    const out = restoreFromDirector(framed, { ...sent, clips: [
      { id: 'sa', assetId: framed.clips[0]!.assetId, inMs: 0, outMs: 1000 },
      { id: 'sb', assetId: framed.clips[0]!.assetId, inMs: 1000, outMs: 2000 },
    ], captions: [], graphics: undefined })!;
    expect(out).not.toBeNull();
    const other = restoreFromDirector(framed, { ...sent, clips: [{ id: 'new', assetId: 'a1', inMs: 5000, outMs: 5500 }], captions: [], graphics: undefined })!;
    expect(other.clips[0]).not.toHaveProperty('framing');
    expect(out.clips.map((c) => (c as { framing?: unknown }).framing)).toEqual([framed.clips[0] && { zoom: 1.5, x: 0.2, y: 0.1 }, { zoom: 1.5, x: 0.2, y: 0.1 }]);
  });
});

describe('framing on duplicate uses of one asset', () => {
  const f = { zoom: 2, x: 0.3, y: 0.6 };
  const dup = { ...base, clips: [{ ...base.clips[0]!, framing: f }, { ...base.clips[1]!, framing: { zoom: 1.25, x: 0.5, y: 0.5 } }] } as typeof base;
  const run = (clips: unknown[]) => restoreFromDirector(dup, { ...sanitizeForDirector(dup, false), clips, captions: [], graphics: undefined });
  it('never copies a crop across instances; inherits only by exact id or unique enclosure', () => {
    const out = run([
      { id: 'c1', assetId: 'a1', inMs: 0, outMs: 1000 },
      { id: 'n1', assetId: 'a1', inMs: 6500, outMs: 7000 },
      { id: 'n2', assetId: 'a1', inMs: 4500, outMs: 5500 },
    ])!;
    expect(out.clips.map((c) => (c as { framing?: unknown }).framing)).toEqual([f, { zoom: 1.25, x: 0.5, y: 0.5 }, undefined]);
  });
  it('does not guess when two originals enclose the range', () => {
    const twin = { ...dup, clips: [dup.clips[0]!, { ...dup.clips[1]!, inMs: 0, outMs: 4000 }] } as typeof base;
    const out = restoreFromDirector(twin, { ...sanitizeForDirector(twin, false), clips: [{ id: 'z', assetId: 'a1', inMs: 100, outMs: 200 }], captions: [], graphics: undefined })!;
    expect(out.clips[0]).not.toHaveProperty('framing');
  });
  it('rejects a returned out-of-contract framing instead of rewriting it', () => {
    expect(run([{ id: 'c1', assetId: 'a1', inMs: 0, outMs: 1000, framing: { zoom: 9, x: 0, y: 0 } }])).toBeNull();
  });
});

describe('specialist roster', () => {
  const served = [
    { id: 'motion', title: '모션 담당', description: '화면 확대와 그래픽을 넣습니다.', needsText: false, usesFrames: true, ops: ['set_transform', 'add_graphic'] },
    { id: 'cut', title: '컷 담당', description: '무음과 늘어지는 구간을 잘라 냅니다. 자막·소리는 바꾸지 않습니다.', needsText: false, usesFrames: false, ops: ['ripple_delete'] },
    { id: 'audio', title: '음성 담당', description: '음량과 페이드를 맞춥니다.', needsText: false, usesFrames: false, ops: ['set_audio'] },
    { id: 'caption', title: '자막 담당', description: '자막 시간과 글자를 다듬습니다.', needsText: true, usesFrames: false, ops: ['edit_caption'] },
    { id: 'translate', title: '번역 담당', description: '자막을 옮깁니다.', needsText: true, usesFrames: false, ops: ['set_translations'] },
    { id: 'color', title: '색 담당', description: '색을 맞춥니다.', needsText: false, usesFrames: false, ops: ['set_grade'] },
  ];
  const roles: DirectorRole[] = parseRoles(served);
  const boxes = (html: string) => ['director-safe-frame', 'director-safe-text'].filter((id) => html.includes(`data-testid="${id}"`));

  it('parses defensively: fixed order, unknown ids, duplicates and junk dropped, wrapped lists accepted', () => {
    expect(roles.map((r) => r.id)).toEqual([...ROLE_IDS]);
    expect(parseRoles({ roles: served }).map((r) => r.id)).toEqual([...ROLE_IDS]);
    expect(parseRoles([{ id: 'cut' }, { id: 'cut', title: 'again' }, { id: 'hack', title: 'x' }, null, 'cut', 7])).toEqual([
      { id: 'cut', title: ROLE_COPY.cut.label, description: ROLE_COPY.cut.scope, needsText: false, usesFrames: false, ops: [] },
    ]);
    for (const junk of [null, undefined, 'x', 404, {}, { roles: 'no' }, { error: { code: 'not_found' } }]) expect(parseRoles(junk)).toEqual([]);
    expect(parseRoles([{ id: 'caption', needsText: false }])[0]!.needsText, 'caption always offers the text opt-in').toBe(true);
    expect(parseRoles([{ id: 'cut', description: ' a\n b ' }])[0]!.description).toBe('a b');
  });
  it('the whole-edit panel has no roster of its own (CrewPanel owns the chips)', () => {
    const html = panel();
    expect(html).not.toContain('role="radiogroup"');
    expect(html).not.toContain('agent-role-');
    expect(boxes(html)).toHaveLength(2);
  });
  it('music goes out as ids, times and levels only', () => {
    const withMusic = { ...base, music: [{ id: 'm1', assetId: 'song', startMs: 0, inMs: 0, outMs: 3000, gainDb: -12, duck: true, note: '비밀' }] } as unknown as EditorProject;
    const sent = sanitizeForDirector(withMusic, false);
    expect(sent.music).toEqual([{ id: 'm1', assetId: 'song', startMs: 0, inMs: 0, outMs: 3000, gainDb: -12, duck: true }]);
    expect(JSON.stringify(sent)).not.toContain('비밀');
    expect(sanitizeForDirector(base, false)).not.toHaveProperty('music');
  });
  it('sends `role` only for a specialist; the whole-edit request has no such key', () => {
    expect(directorRequest(base, 'p', 'x', false, false)).not.toHaveProperty('role');
    expect(Object.keys(directorRequest(base, 'p', 'x', false, false))).toEqual(['project', 'provider', 'instruction', 'shareText', 'shareFrames', 'consent']);
    const req = directorRequest(base, 'p', ' x ', false, false, 'cut');
    expect(req).toMatchObject({ role: 'cut', instruction: 'x', consent: true });
    expect(req.project).toEqual(sanitizeForDirector(base, false));
  });
  it('forwards audio, loudness and marker positions as numbers; marker labels stay local and come back by id', () => {
    const rich = {
      ...base,
      clips: [{ ...base.clips[0]!, audio: { gainDb: -3, fadeInMs: 200 } }, { ...base.clips[1]!, audio: { gainDb: 99 } }],
      markers: [{ id: 'm1', clipId: 'c1', atMs: 1000, label: '비밀 메모' }],
      loudness: { targetLufs: -14 },
    } as unknown as EditorProject;
    const sent = sanitizeForDirector(rich, false);
    expect(sent.clips[0]).toMatchObject({ audio: { gainDb: -3, fadeInMs: 200 } });
    expect(sent.clips[1], 'out-of-contract audio is not forwarded').not.toHaveProperty('audio');
    expect(sent.markers).toEqual([{ id: 'm1', clipId: 'c1', atMs: 1000, label: '' }]);
    expect(sent.loudness).toEqual({ targetLufs: -14 });
    expect(JSON.stringify(sent)).not.toContain('비밀');
    expect(sanitizeForDirector(base, false)).not.toHaveProperty('markers');
    expect(sanitizeForDirector(base, false)).not.toHaveProperty('loudness');
    const back = restoreFromDirector(rich, { ...sent, clips: [{ ...sent.clips[0]!, audio: { gainDb: -6 } }, sent.clips[1]] })!;
    expect(back.markers).toEqual([{ id: 'm1', clipId: 'c1', atMs: 1000, label: '비밀 메모' }]);
    expect(back.clips[0]).toMatchObject({ audio: { gainDb: -6 } });
    expect(back.title).toBe(rich.title);
  });
  it('proposal view names the specialist and keeps the change lines collapsed', () => {
    const details = Array.from({ length: 9 }, (_, i) => `구간 삭제 ${i + 1}`);
    const view = (role?: string) =>
      renderToString(
        createElement(Assistant, {
          project: base, selected: null, busy: '', error: '', preview: true, onPreview: noop, onRun: noop, onApply: noop, onDiscard: noop, onSaveCopy: noop,
          proposal: { project: base, summary: '무음 9곳을 잘랐습니다', details, engine: 'e', base, source: 'director', role },
        }),
      ).replace(/<!-- -->/g, '');
    const html = view('컷');
    expect(html).toMatch(/data-testid="proposal-role"[^>]*>컷 담당의 편집안</);
    expect(html).toContain('무음 9곳을 잘랐습니다');
    expect(html).toMatch(/<details(?![^>]*open)[^>]*data-testid="proposal-changes"[^>]*><summary>변경 9건<\/summary>/);
    expect(html.match(/<li>/g)).toHaveLength(9);
    expect(html.indexOf('proposal-apply')).toBeLessThan(html.indexOf('director-apply-copy'));
    expect(view()).toContain('무음 9곳을 잘랐습니다');
    expect(view()).not.toContain('담당의 편집안');
  });
});

describe('privacy rule for the stage-4 fields', () => {
  const rich = {
    ...base,
    clips: [{
      ...base.clips[0]!,
      audio: { gainDb: -3, fx: { hpfHz: 80, deEss: 0.4, comp: { thresholdDb: -18, ratio: 3, attackMs: 5, releaseMs: 80, makeupDb: 2 } } },
      grade: { exposure: 0.5, contrast: 10, saturation: -5, temperature: 8, tint: 0, lift: 4 },
      look: LOOKS[0]!.id,
      videoFade: { inMs: 300 },
      note: '클립 비밀',
    }],
    master: { limiterDb: -1, widthPct: 110 },
    overlays: [{ id: 'o1', assetId: 'logo', lane: 2, startMs: 0, inMs: 0, outMs: 1000, x: 0.8, y: 0.2, scale: 0.2, opacity: 0.9, muted: true, name: '오버레이 비밀' }],
    captionStyle: { preset: CAPTION_PRESETS[0]!.id, sizePct: 5 },
    style: { graphics: ['title'], graphicStyle: 'bold', edit: ['jump-cut'], density: 'sparse' },
    translations: { en: { [base.captions[0]!.id]: 'secret words', gone: 'orphan words' } },
    captionLang: 'en',
  } as unknown as EditorProject;

  it('numbers and ids go out; nothing else on those objects does', () => {
    const sent = sanitizeForDirector(rich, false);
    expect(validateEditorProjectShape(sent)).toBe(true);
    expect(sent.clips[0]).toMatchObject({ audio: { gainDb: -3, fx: { hpfHz: 80, deEss: 0.4, comp: { ratio: 3 } } }, grade: { exposure: 0.5, lift: 4 }, look: LOOKS[0]!.id, videoFade: { inMs: 300 } });
    expect(sent.master).toEqual({ limiterDb: -1, widthPct: 110 });
    expect(sent.overlays).toEqual([{ id: 'o1', assetId: 'logo', lane: 2, startMs: 0, inMs: 0, outMs: 1000, x: 0.8, y: 0.2, scale: 0.2, opacity: 0.9, muted: true }]);
    expect(sent.captionStyle).toEqual({ preset: CAPTION_PRESETS[0]!.id, sizePct: 5 });
    expect(sent.style).toEqual({ graphics: ['title'], graphicStyle: 'bold', edit: ['jump-cut'], density: 'sparse' });
    const wire = JSON.stringify(sent);
    for (const secret of ['클립 비밀', '오버레이 비밀', 'secret words', 'orphan words', base.title]) expect(wire).not.toContain(secret);
  });
  it('translations and the shown language leave only with the caption text, and only for live captions', () => {
    const closed = sanitizeForDirector(rich, false);
    expect(closed).not.toHaveProperty('translations');
    expect(closed).not.toHaveProperty('captionLang');
    const open = sanitizeForDirector(rich, true);
    expect(open.translations).toEqual({ en: { [base.captions[0]!.id]: 'secret words' } });
    expect(open.captionLang).toBe('en');
    expect(JSON.stringify(open)).not.toContain('orphan words');
  });
  it('out-of-contract values are dropped, not forwarded', () => {
    const bad = { ...base, clips: [{ ...base.clips[0]!, grade: { exposure: 99 }, look: '../etc', videoFade: { inMs: -1 } }], master: { limiterDb: 9 }, style: { edit: ['Has Space'] }, captionStyle: { preset: 'nope' } } as unknown as EditorProject;
    const sent = sanitizeForDirector(bad, true);
    for (const k of ['grade', 'look', 'videoFade']) expect(sent.clips[0]).not.toHaveProperty(k);
    for (const k of ['master', 'style', 'captionStyle', 'translations']) expect(sent).not.toHaveProperty(k);
  });
  it('withheld translations come back locally: by id, and through the marker for a split cue', () => {
    const sent = sanitizeForDirector(rich, false);
    const k = sent.captions[0]!, mid = (k.startMs + k.endMs) / 2;
    const returned = { ...sent, captions: [{ ...k, endMs: mid }, { ...k, id: k.id + '-b', startMs: mid }] };
    const back = restoreFromDirector(rich, returned)!;
    expect(back.translations).toEqual({ en: { [k.id]: 'secret words', [k.id + '-b']: 'secret words' } });
    expect(back.captionLang).toBe('en');
    expect(back.clips[0]!.grade).toEqual(rich.clips[0]!.grade);
    const translated = restoreFromDirector(rich, { ...sanitizeForDirector(rich, true), translations: { en: { [k.id]: 'new words' } } })!;
    expect(translated.translations, 'a result with its own translations is trusted').toEqual({ en: { [k.id]: 'new words' } });
  });
});
