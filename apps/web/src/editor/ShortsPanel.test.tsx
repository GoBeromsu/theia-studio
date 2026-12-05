// @vitest-environment jsdom
import './ui/test-dom.ts';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { ApiError } from '../lib/api.ts';
import { NEUTRAL_TITLE } from './DirectorPanel.tsx';
import { CANDIDATES, ShortsPanel, applyRanking, parseBatch, parseCandidates, parseTemplates, rankBlock, schematic, scoreRatio } from './ShortsPanel.tsx';
import { UIProvider } from './ui/index.ts';

const base: EditorProject = {
  version: 1, title: '비밀 제목', aspect: '16:9', muted: false,
  clips: [{ id: 'c1', assetId: 'a1', inMs: 0, outMs: 90000 }],
  captions: [{ id: 'k1', clipId: 'c1', startMs: 500, endMs: 1500, text: '안녕하세요.' }],
};
const served = { candidates: [
  { id: 's1', startMs: 1000, endMs: 31000, score: 45, scoreMax: 60, reasons: ['질문으로 시작', '길이 적당'] },
  { id: 's2', startMs: 40000, endMs: 70000, score: 30, scoreMax: 60, reasons: ['숫자 포함'] },
] };

describe('shorts helpers', () => {
  it('parses candidates defensively and keeps the order', () => {
    expect(parseCandidates(served).map((c) => c.id)).toEqual(['s1', 's2']);
    expect(parseCandidates({ candidates: [{ id: 's1', startMs: 5, endMs: 5 }, null, { id: 2 }, { id: 'ok', startMs: 0, endMs: 10, reasons: [1, 'a'] }] })).toEqual([{ id: 'ok', startMs: 0, endMs: 10, score: 0, scoreMax: 60, reasons: ['a'] }]);
    for (const junk of [null, 'x', {}, { candidates: 'no' }]) expect(parseCandidates(junk)).toEqual([]);
  });
  it('agent ranking reorders, titles and shifts; unpicked candidates follow; duplicates and bad ranges dropped', () => {
    const list = parseCandidates(served);
    const out = applyRanking(list, [
      { candidate: 's2', startMs: 39000, endMs: 70000, title: ' Why it works ', score: 30, scoreMax: 60, reasons: ['숫자 포함'], shifted: true },
      { candidate: 's2', startMs: 1, endMs: 2, title: 'dup', score: 1, scoreMax: 60, reasons: [] },
      { candidate: 's9', startMs: 9, endMs: 3, title: 'bad', score: 1, scoreMax: 60, reasons: [] },
    ]);
    expect(out.map((c) => c.id)).toEqual(['s2', 's1']);
    expect(out[0]).toMatchObject({ startMs: 39000, title: 'Why it works', shifted: true });
    expect(out[1]).toEqual(list[0]);
  });
  it('score bar ratio is clamped', () => {
    expect(scoreRatio({ score: 30, scoreMax: 60 })).toBe(0.5);
    expect(scoreRatio({ score: 90, scoreMax: 60 })).toBe(1);
    expect(scoreRatio({ score: 1, scoreMax: 0 })).toBe(0);
  });
  it('501/404/409 disable the agent button with a reason; other failures do not', () => {
    const err = (s: number) => new ApiError(s, null, 'x');
    expect(rankBlock(err(501))).toBe('에이전트 미연결');
    expect(rankBlock(err(409))).toBe('모델 연결을 확인하세요');
    expect(rankBlock(err(429))).toBe('');
    expect(rankBlock(new Error('x'))).toBe('');
  });
});

const recProject: EditorProject = {
  version: 1, title: 'RAG 이야기', aspect: '16:9', muted: false,
  clips: [{ id: 'c1', assetId: 'a1', inMs: 0, outMs: 90000 }],
  captions: [
    { id: 'k1', clipId: 'c1', startMs: 0, endMs: 10000, text: '왜 RAG가 틀릴까요?' },
    { id: 'k2', clipId: 'c1', startMs: 10000, endMs: 30000, text: '임베딩 때문입니다.' },
    { id: 'k3', clipId: 'c1', startMs: 30000, endMs: 50000, text: '그래서 고쳤습니다.' },
    { id: 'k4', clipId: 'c1', startMs: 50000, endMs: 80000, text: '끝입니다.' },
  ],
};
const recServed = { key: 'k1', terms: [{ term: 'RAG', aliases: ['rag'] }], rows: [
  { startMs: 0, endMs: 30000, score: 71, parts: { hook: 24, boundary: 30, density: 5, terms: 12 }, hookLine: '왜 RAG가 틀릴까요?', excerpt: '왜 RAG가 틀릴까요? 임베딩 때문입니다.', termsFound: ['RAG'], why: { ko: '강한 첫 문장 덕분에 골랐습니다.', en: 'It opens with a strong hook.' }, warnings: [], overlapsWith: [] },
  { startMs: 10000, endMs: 50000, score: 40, parts: { hook: 4, boundary: 30, density: 6, terms: 0 }, hookLine: '임베딩 때문입니다.', excerpt: '임베딩 때문입니다. 그래서 고쳤습니다.', termsFound: [], why: { ko: '깔끔한 문장 경계 덕분에 골랐습니다.', en: 'It starts and ends on sentence boundaries.' }, warnings: ['overlaps'], overlapsWith: [0] },
] };

describe('ShortsPanel', () => {
  let calls: { method: string; path: string; body?: any }[];
  let recCalls: any[] = [];
  let rankStatus = 501, batchStatus = 201;
  const templates = { templates: [
    { id: 'clean', title: '깔끔', hint: '자막만', preview: { captionPreset: 'clean-bottom', captionPosition: 'lower', captionSizePct: 4, hook: false, zoom: 1, fade: false } },
    { id: 'quote', title: '인용', hint: '첫 2초 훅 카드', preview: { captionPreset: 'karaoke-pill', captionPosition: 'middle', captionSizePct: 6, hook: true, hookKind: 'hook', zoom: 1, fade: true } },
  ] };
  const made = { batchId: null, template: 'quote', shorts: [1, 2, 3].map((n) => ({ projectId: 'short-' + n, n, title: `비밀 제목 · 쇼츠 ${n}`, startMs: n * 20000, endMs: n * 20000 + 30000, score: 40, scoreMax: 60, reasons: [], notes: [] })) };
  beforeEach(() => {
    calls = []; recCalls = [];
    rankStatus = 501;
    batchStatus = 201;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const path = String(url).replace('/api', ''), method = init.method ?? 'GET';
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
      // The recommendations load by themselves; they are tested below and kept out of the call log of the older tools.
      if (path === '/editor/recommend/shorts') { recCalls.push(JSON.parse(String(init.body))); return json(recServed); }
      calls.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : undefined });
      if (path === '/editor/shorts/suggest') return json(served);
      if (path === '/editor/shorts/templates') return json(templates);
      if (path === '/editor/shorts/batch') return batchStatus === 201 ? json(made, 201) : json({ error: { code: 'not_found', message: 'x' } }, batchStatus);
      if (path === '/editor/shorts/create') return json({ id: 'short-1', revision: 1, project: base }, 201);
      if (path === '/editor/shorts/rank' && rankStatus !== 202) return json({ error: { code: 'shorts_agent_unwired', message: '미연결' } }, rankStatus);
      if (path === '/editor/shorts/rank') return json({ id: 'r1', status: 'analyzing', message: '' }, 202);
      if (path === '/editor/shorts/rank/r1') return json({ id: 'r1', status: 'ready', result: { summary: 's', engine: 'mock', shorts: [{ candidate: 's2', startMs: 40000, endMs: 70000, title: 'Numbers first', score: 30, scoreMax: 60, reasons: ['숫자 포함'], shifted: false }] } });
      return json({ error: { code: 'not_found', message: 'x' } }, 404);
    }));
  });
  afterEach(() => vi.unstubAllGlobals());
  const mount = () => {
    const props = { project: base, projectId: 'p1', onPreviewRange: vi.fn(), onOpenProject: vi.fn(), pollMs: 5 };
    render(<UIProvider><ShortsPanel {...props} /></UIProvider>);
    return props;
  };
  const find = async () => { fireEvent.click(screen.getByTestId('shorts-find')); await waitFor(() => expect(screen.getAllByTestId('shorts-row')).toHaveLength(2)); };

  const posts = () => calls.filter((c) => c.method === 'POST');
  it('starts empty with one line; only the local template list is read', async () => {
    mount();
    expect(screen.getByTestId('shorts-empty').textContent).toBe('후보 없음');
    await waitFor(() => expect(screen.getByTestId('shorts-template-quote')).toBeTruthy());
    expect(calls).toEqual([{ method: 'GET', path: '/editor/shorts/templates', body: undefined }]);
    expect(screen.getByTestId('shorts-template-clean').getAttribute('aria-checked'), 'first template is the default').toBe('true');
    expect(screen.getByTestId('shorts-batch').textContent).toBe('3개 만들기');
  });
  it('N개 만들기: count, template and length go to the batch route; results open one by one, never all at once', async () => {
    const p = mount();
    await waitFor(() => fireEvent.click(screen.getByTestId('shorts-template-quote')));
    fireEvent.click(screen.getByRole('radio', { name: '5' }));
    expect(screen.getByTestId('shorts-batch').textContent).toBe('5개 만들기');
    fireEvent.click(screen.getByTestId('shorts-batch'));
    await waitFor(() => expect(screen.getAllByTestId('shorts-made-row')).toHaveLength(3));
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({ path: '/editor/shorts/batch', body: { projectId: 'p1', count: 5, template: 'quote', minMs: 15000, maxMs: 60000 } });
    expect(posts()[0]!.body.project.title, 'local route: the document goes as it is').toBe(base.title);
    expect(p.onOpenProject, 'nothing opens by itself').not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('shorts-open-first'));
    expect(p.onOpenProject).toHaveBeenLastCalledWith('short-1');
    fireEvent.click(screen.getAllByTestId('shorts-open')[2]!);
    expect(p.onOpenProject).toHaveBeenLastCalledWith('short-3');
  });
  it('no batch route (older API): the button turns off with the reason', async () => {
    batchStatus = 404;
    mount();
    fireEvent.click(screen.getByTestId('shorts-batch'));
    await waitFor(() => expect(screen.getByTestId('shorts-batch').hasAttribute('disabled')).toBe(true));
    expect(screen.queryByTestId('shorts-made')).toBeNull();
  });
  it('후보 찾기 lists ranked rows with range, length, score bar and reasons', async () => {
    mount();
    await find();
    expect(posts()[0]).toMatchObject({ method: 'POST', path: '/editor/shorts/suggest', body: { count: CANDIDATES } });
    const row = screen.getAllByTestId('shorts-row')[0]!;
    expect(row.textContent).toContain('30초');
    expect(row.querySelector('[data-testid="shorts-score"]')!.getAttribute('data-score')).toBe('75');
    expect(row.querySelector('[data-testid="shorts-info"]')!.getAttribute('aria-label')).toContain('질문으로 시작, 길이 적당');
  });
  it('미리보기 hands the range to Studio; 쇼츠 만들기 creates the draft and opens it', async () => {
    const p = mount();
    await find();
    fireEvent.click(screen.getAllByTestId('shorts-preview')[1]!);
    expect(p.onPreviewRange).toHaveBeenCalledWith(40000, 70000);
    fireEvent.click(screen.getAllByTestId('shorts-create')[0]!);
    await waitFor(() => expect(p.onOpenProject).toHaveBeenCalledWith('short-1'));
    expect(calls.at(-1)).toMatchObject({ path: '/editor/shorts/create', body: { projectId: 'p1', startMs: 1000, endMs: 31000, template: 'clean' } });
  });
  it('agent ranking: 501 disables the button with the reason and keeps the deterministic order', async () => {
    mount();
    await find();
    fireEvent.click(screen.getByTestId('shorts-rank'));
    await waitFor(() => expect(screen.getByTestId('shorts-rank').hasAttribute('disabled')).toBe(true));
    expect(screen.getByTestId('shorts-rank').getAttribute('aria-label')).toBe('에이전트 미연결');
    expect(screen.getAllByTestId('shorts-row').map((r) => r.getAttribute('data-candidate'))).toEqual(['s1', 's2']);
  });
  it('agent ranking: consent + numbers only by default; picks reorder and title the rows; the title goes to create', async () => {
    rankStatus = 202;
    const p = mount();
    await find();
    fireEvent.click(screen.getByTestId('shorts-rank'));
    await waitFor(() => expect(screen.getByTestId('shorts-title').textContent).toBe('Numbers first'));
    const sent = calls.find((c) => c.path === '/editor/shorts/rank')!.body;
    expect(sent).toMatchObject({ consent: true, nativeOnly: true, shareText: false, count: CANDIDATES });
    expect(sent.project.title).toBe(NEUTRAL_TITLE);
    expect(JSON.stringify(sent)).not.toContain('안녕하세요');
    expect(screen.getAllByTestId('shorts-row').map((r) => r.getAttribute('data-candidate'))).toEqual(['s2', 's1']);
    fireEvent.click(screen.getAllByTestId('shorts-create')[0]!);
    await waitFor(() => expect(p.onOpenProject).toHaveBeenCalled());
    expect(calls.at(-1)!.body).toMatchObject({ title: 'Numbers first', startMs: 40000 });
  });
  it('recommendations appear by themselves: parts, hook, why, warnings; preview, nudge, dismiss, one draft, timeline bands', async () => {
    const onBands = vi.fn(), onPreviewRange = vi.fn(), onOpenProject = vi.fn();
    render(<UIProvider><ShortsPanel project={recProject} projectId="p9" onPreviewRange={onPreviewRange} onOpenProject={onOpenProject} onBands={onBands} pollMs={5} /></UIProvider>);
    await waitFor(() => expect(screen.getAllByTestId('shorts-rec')).toHaveLength(2), { timeout: 5000 });
    expect(recCalls).toHaveLength(1); expect(recCalls[0].project.title).toBe('RAG 이야기');
    const first = screen.getAllByTestId('shorts-rec')[0]!;
    expect(first.querySelector('[data-testid="shorts-rec-hook"]')!.textContent).toContain('왜 RAG가 틀릴까요?');
    expect(first.querySelector('[data-testid="shorts-rec-score"]')!.textContent).toBe('71/100');
    expect([...first.querySelectorAll('[data-part]')].map((e) => e.getAttribute('data-part'))).toEqual(['hook', 'boundary', 'density', 'terms']);
    expect(screen.getAllByTestId('shorts-rec')[1]!.querySelector('[data-testid="shorts-rec-warnings"]')!.textContent).toContain('겹침');
    expect(onBands).toHaveBeenLastCalledWith([expect.objectContaining({ startMs: 0, endMs: 30000 }), expect.objectContaining({ startMs: 10000, endMs: 50000 })]);
    fireEvent.click(first.querySelector('[data-testid="shorts-rec-preview"]')!);
    expect(onPreviewRange).toHaveBeenCalledWith(0, 30000);
    // Nudge the end to the next sentence end (50 s): re-scored locally with the same contract.
    fireEvent.click(first.querySelector('[data-testid="shorts-rec-end-later"]')!);
    await waitFor(() => expect(screen.getAllByTestId('shorts-rec')[0]!.getAttribute('data-range')).toBe('0-50000'));
    // Dismiss the second row.
    fireEvent.click(screen.getAllByTestId('shorts-rec')[1]!.querySelector('[data-testid="shorts-rec-dismiss"]')!);
    await waitFor(() => expect(screen.getAllByTestId('shorts-rec')).toHaveLength(1));
    expect(sessionStorage.getItem('theia:shorts-dismissed:p9:k1')).toContain('10000-50000');
    fireEvent.click(screen.getByTestId('shorts-rec-make'));
    await waitFor(() => expect(onOpenProject).toHaveBeenCalledWith('short-1'));
    const creates = calls.filter((c) => c.path === '/editor/shorts/create');
    expect(creates).toHaveLength(1); expect(creates[0]!.body).toMatchObject({ projectId: 'p9', startMs: 0, endMs: 50000 });
    expect(calls.some((c) => c.path === '/editor/shorts/batch')).toBe(false);
  }, 15_000);
});

describe('templates and batch parsing', () => {
  it('templates: junk, duplicates and unsafe ids dropped; a missing preview draws the plain look', () => {
    const got = parseTemplates({ templates: [{ id: 'clean', title: '깔끔' }, { id: 'clean', title: 'again' }, { id: 'Bad Id', title: 'x' }, { id: 'quote', title: ' 인용 ', hint: 'h', preview: { captionPreset: 'karaoke-pill', captionPosition: 'top', captionSizePct: 99, hook: true, fade: true } }, null, 3] });
    expect(got.map((t) => t.id)).toEqual(['clean', 'quote']);
    expect(got[0]!.preview).toEqual({ captionPreset: '', captionPosition: 'lower', captionSizePct: 4, hook: false, fade: false });
    expect(got[1]).toMatchObject({ title: '인용', preview: { captionPosition: 'top', captionSizePct: 8, hook: true } });
    for (const junk of [null, {}, { templates: 'no' }, []]) expect(parseTemplates(junk)).toEqual([]);
  });
  it('schematic follows position, size and preset', () => {
    const base = { captionPreset: 'clean-bottom', captionPosition: 'lower' as const, captionSizePct: 4, hook: false, fade: false };
    expect(schematic({ ...base, captionPosition: 'top' }).y).toBeLessThan(schematic({ ...base, captionPosition: 'middle' }).y);
    expect(schematic({ ...base, captionPosition: 'middle' }).y).toBeLessThan(schematic(base).y);
    expect(schematic({ ...base, captionSizePct: 8 }).h).toBeGreaterThan(schematic(base).h);
    expect(schematic({ ...base, captionPreset: 'karaoke-pill' }).backing).toBe(true);
    expect(schematic({ ...base, captionPreset: 'creator-bold' })).toMatchObject({ backing: false, bold: true });
  });
  it('batch: rows without a project id are dropped; the note survives', () => {
    expect(parseBatch({ shorts: [{ projectId: 'a', n: 1, title: 't', startMs: 0, endMs: 1000 }, { id: 'x' }, null], note: ' 2개만 ' })).toEqual({ shorts: [{ projectId: 'a', n: 1, title: 't', startMs: 0, endMs: 1000 }], note: '2개만' });
    expect(parseBatch(null)).toEqual({ shorts: [], note: '' });
  });

});
