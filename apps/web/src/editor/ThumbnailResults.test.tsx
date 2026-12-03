// @vitest-environment jsdom
import './ui/test-dom.ts';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorProject } from '../../../../contracts/editor.ts';
import { ThumbnailResults, changedConcepts, parseChoice } from './ThumbnailResults.tsx';
import { parseShortRows, parseThumbCards, partRatio } from './recommend.ts';
import { UIProvider } from './ui/index.ts';

const project: EditorProject = { version: 1, title: 'RAG 이야기', aspect: '16:9', muted: false, clips: [{ id: 'c1', assetId: 'a1', inMs: 0, outMs: 60000 }], captions: [] };
const card = (concept: string, id: string, extra: Record<string, unknown> = {}) => ({
  concept, label: { ko: `${concept}-ko`, en: concept }, status: 'ok', text: `${concept} text`, alt: 0, reason: { ko: `${concept} 이유`, en: `${concept} reason` },
  timeMs: 12000, thumbnailId: id, imageUrl: `/api/editor/thumbnails/${id}/image`, face: { status: 'unavailable', reason: 'no face detector on this server' },
  signals: { sharpness: 0.91, faceHeight: null, eyesOpen: null, words: 2, chars: 9, contrast: 7.2 }, warnings: ['no_face_detector'], ...extra,
});
const served = (texts: Record<string, string> = {}) => ({ key: 'k', detector: false, cards: [card('face', 'aa'), card('question', texts.question ? 'cc' : 'bb', texts.question ? { text: texts.question } : {}), card('keyword', 'dd')] });

describe('card state (pure)', () => {
  it('always three cards in concept order; junk becomes a failed card', () => {
    const got = parseThumbCards({ cards: [card('keyword', 'dd'), { concept: 'face', status: 'ok', imageUrl: 'http://evil/x.jpg' }] });
    expect(got.cards.map((c) => c.concept)).toEqual(['face', 'question', 'keyword']);
    expect(got.cards.map((c) => c.status)).toEqual(['failed', 'failed', 'ok']);
    expect(parseThumbCards(null).cards).toHaveLength(3);
  });
  it('only changed concepts are marked as redrawing', () => {
    expect([...changedConcepts({ texts: { face: 'x' }, alts: {} }, { texts: {}, alts: {} })]).toEqual(['face']);
    expect([...changedConcepts({ texts: {}, alts: { keyword: 1 } }, { texts: {}, alts: {} })]).toEqual(['keyword']);
    expect(changedConcepts({ texts: {}, alts: {} }, { texts: {}, alts: {} }).size).toBe(0);
  });
  it('choice and shorts rows are read defensively', () => {
    expect(parseChoice({ choice: { thumbnailId: 'a', imageUrl: '/api/editor/thumbnails/a/image' } })).toMatchObject({ thumbnailId: 'a' });
    expect(parseChoice({ choice: { thumbnailId: 'a', imageUrl: 'https://x' } })).toBeNull();
    expect(parseShortRows({ rows: [{ startMs: 5, endMs: 5 }, { startMs: 0, endMs: 9, parts: { hook: 30 } }] }).rows).toHaveLength(1);
    expect(partRatio('hook', 45)).toBe(1); expect(partRatio('terms', 10)).toBe(0.5);
  });
});

describe('ThumbnailResults', () => {
  let posts: any[], puts: any[];
  beforeEach(() => {
    posts = []; puts = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
      if (url === '/api/editor/recommend/thumbnails') { const b = JSON.parse(String(init.body)); posts.push(b); return json(served(b.texts)); }
      if (url.endsWith('/thumbnail-choice') && init.method === 'PUT') { const b = JSON.parse(String(init.body)); puts.push(b); return json({ choice: { thumbnailId: b.thumbnailId, imageUrl: `/api/editor/thumbnails/${b.thumbnailId}/image`, concept: b.concept, text: 'x' } }); }
      if (url.endsWith('/thumbnail-choice')) return json({ choice: null });
      return json({}, 404);
    }));
  });
  afterEach(() => vi.unstubAllGlobals());
  it('three cards appear without a button; text edit redraws that card; Use this stores the choice; time seeks', async () => {
    const onSeek = vi.fn();
    render(<UIProvider><ThumbnailResults project={project} projectId="p1" onSeek={onSeek} /></UIProvider>);
    expect(screen.queryByTestId('thumb-generate')).toBeNull();
    await waitFor(() => expect(screen.getAllByTestId('thumb-rec')).toHaveLength(3), { timeout: 5000 });
    expect(posts).toHaveLength(1);
    expect(screen.getAllByTestId('thumb-rec-type').map((e) => e.textContent)).toEqual(['face-ko', 'question-ko', 'keyword-ko']);
    expect(screen.getByTestId('thumb-no-detector')).toBeTruthy();
    expect(screen.getAllByTestId('thumb-rec-warnings')[0]!.textContent).toContain('얼굴 인식');
    expect(screen.getAllByTestId('thumb-rec-signals')[0]!.textContent).toContain('0.91');
    fireEvent.click(screen.getAllByTestId('thumb-rec-time')[0]!);
    expect(onSeek).toHaveBeenCalledWith(12000);
    const input = screen.getAllByTestId('thumb-rec-text')[1] as HTMLInputElement;
    fireEvent.change(input, { target: { value: '진짜일까?' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1].texts).toEqual({ question: '진짜일까?' });
    await waitFor(() => expect((screen.getAllByTestId('thumb-rec-img')[1] as HTMLImageElement).src).toContain('/cc/'));
    fireEvent.click(screen.getAllByTestId('thumb-rec-another')[2]!);
    await waitFor(() => expect(posts).toHaveLength(3)); expect(posts[2].alts).toEqual({ keyword: 1 });
    fireEvent.click(screen.getAllByTestId('thumb-rec-use')[0]!);
    await waitFor(() => expect(screen.getByTestId('thumb-rec-chosen')).toBeTruthy());
    expect(puts).toEqual([{ thumbnailId: 'aa', concept: 'face' }]);
    expect(screen.getByTestId('thumb-choice')).toBeTruthy();
  }, 15_000);
  it('empty project: a one-line empty state and no request', async () => {
    render(<UIProvider><ThumbnailResults project={{ ...project, clips: [] }} projectId="p2" /></UIProvider>);
    expect(screen.getByTestId('thumb-empty')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 1700));
    expect(posts).toHaveLength(0);
  }, 10_000);
});
