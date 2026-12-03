import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EditorProject } from '../../../contracts/editor.ts';
import { applyCommands } from '../../../contracts/editor-commands.ts';
import { validateEditorProjectShape } from '../../../contracts/editor.ts';
import { frameAt, graphicLayout } from '../../../contracts/editor-motion.ts';
import { findMention, planExplainers } from '../src/editor/glossary-cards.ts';
import { motionFilters } from '../src/editor/render-motion.ts';

const cap = (i: number, clipId: string, startMs: number, text: string) => ({ id: `cap${i}`, clipId, startMs, endMs: startMs + 3000, text });
function project(extra: Partial<EditorProject> = {}): EditorProject {
  return { version: 1, title: 't', aspect: '16:9', muted: false,
    clips: [{ id: 'a', assetId: 'x', inMs: 0, outMs: 30_000 }, { id: 'b', assetId: 'x', inMs: 40_000, outMs: 70_000 }],
    captions: [cap(1, 'a', 0, 'Hello and welcome back'), cap(2, 'a', 9_000, 'I keep my notes in Obsidian every day'), cap(3, 'a', 15_000, '그리고 옵시디언에서 임베딩 검색을 해요'),
      cap(4, 'b', 41_000, 'QMD is the search tool I use, and QMD again'), cap(5, 'b', 50_000, 'embedding models differ')],
    graphics: [], ...extra } as EditorProject;
}
describe('findMention', () => {
  it('matches whole ASCII words (plural ok), Korean ignoring spacing, and nothing inside other words', () => {
    expect(findMention('I use Obsidian daily', ['obsidian'])).toBeCloseTo(0.3, 5);
    expect(findMention('word embeddings are neat', ['embedding'])).not.toBeNull();
    expect(findMention('subembedding', ['embedding'])).toBeNull();
    expect(findMention('에이전트 스킬을 만든다', ['에이전트스킬', '에이전트 스킬'])).not.toBeNull();
    expect(findMention('nothing here', ['qmd'])).toBeNull();
  });
});
describe('planExplainers', () => {
  it('one card per term at its FIRST mention, never in the intro, alternating sides clear of the speaker', () => {
    const plan = planExplainers(project());
    expect(plan.commands.map((c) => c.text)).toEqual(['Obsidian', 'Embedding', 'QMD']);   // 옵시디언 at 15 s is the later mention of Obsidian; the first (9 s) wins; 임베딩 before 'embedding models'
    expect(plan.mentions[0]!.captionId).toBe('cap2');
    expect(plan.mentions.every((m) => m.startMs >= 6000)).toBe(true);
    expect(plan.commands.map((c) => c.place)).toEqual(['left', 'right', 'left']);
    for (const c of plan.commands) { expect(c.kind).toBe('term'); expect(c.end_ms - c.start_ms).toBeGreaterThanOrEqual(2400); }
    expect(plan.skipped.map((s) => s.term).sort()).toEqual(['Agent Skill', 'MCP', 'RAG']);
    expect(plan.skipped.every((s) => s.reason === 'not_mentioned')).toBe(true);
  });
  it('commands apply cleanly through the real command path and the result is a valid project', () => {
    const p = project(), plan = planExplainers(p);
    const r = applyCommands(p, plan.commands, { assets: { x: { durationMs: 80_000 } } });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (r.ok) expect(validateEditorProjectShape(r.project)).toBe(true);
  });
  it('keeps original graphics, stays clear of them in time, and says which ones already mention a term', () => {
    const mine = { id: 'q', clipId: 'a', kind: 'callout' as const, text: 'Obsidian = my logs', startMs: 9_000, endMs: 12_000, font: 'pretendard' };
    const p = project({ graphics: [mine] }), plan = planExplainers(p);
    expect(plan.retained).toEqual([{ graphicId: 'q', kind: 'callout', text: 'Obsidian = my logs', startMs: 9000, endMs: 12000, relatesTo: 'obsidian' }]);
    const o = plan.mentions.find((m) => m.termId === 'obsidian')!;
    expect(o.startMs).toBeGreaterThanOrEqual(12_000 + 700); expect(o.slippedMs).toBeGreaterThan(0);
    expect(plan.commands[0]!.font).toBe('pretendard');
  });
  it('defers instead of forcing: intro mentions, limits, max, no clear space, invalid own terms', () => {
    const early = project({ captions: [cap(1, 'a', 500, 'Obsidian right away')] });
    expect(planExplainers(early, { introMs: 20_000, slipMs: 1000 }).skipped).toContainEqual(expect.objectContaining({ term: 'Obsidian', reason: 'intro' }));
    expect(planExplainers(project(), { max: 1 }).skipped.filter((s) => s.reason === 'max_cards')).toHaveLength(2);
    const full = project({ graphics: Array.from({ length: 31 }, (_, i) => ({ id: `g${i}`, clipId: 'b', kind: 'title' as const, text: 'x', startMs: 60_000 + i * 100, endMs: 60_050 + i * 100 })) });
    const lim = planExplainers(full);
    expect(lim.commands).toHaveLength(1); expect(lim.skipped.filter((s) => s.reason === 'graphic_limit').length).toBeGreaterThan(0);
    expect(planExplainers(project({ aspect: '1:1' })).skipped.filter((s) => s.reason === 'no_clear_space').length).toBe(3);
    expect(planExplainers(project(), { terms: [{ term: 'Bad', def: 'two\nlines' }] }).skipped).toContainEqual(expect.objectContaining({ term: 'Bad', reason: 'invalid_term' }));
  });
  it('is deterministic, never mutates the project and keeps a card inside one clip', () => {
    const p = project(), before = JSON.stringify(p), a = planExplainers(p), b = planExplainers(p);
    expect(a).toEqual(b); expect(JSON.stringify(p)).toBe(before);
    for (const m of a.mentions) { const inA = m.endMs <= 30_000, inB = m.startMs >= 30_000; expect(inA || inB).toBe(true); }
  });
  it('accepts own terms (text only, icon from the built-in set) and portrait uses the top banner', () => {
    const p = project({ aspect: '9:16', captions: [cap(1, 'a', 9000, 'we love Kimchi here')] });
    const plan = planExplainers(p, { only: ['kimchi'], terms: [{ term: 'Kimchi', def: 'Fermented napa cabbage.', ko: '김치', icon: 'database' }] });
    expect(plan.commands).toEqual([expect.objectContaining({ text: 'Kimchi', icon: 'database', place: 'top' })]);
  });
});
describe('export filters for a term card', () => {
  it('emit plate, tile, glyph boxes per animated frame plus text per tier, with fade and slide, from the same layout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'card-'));
    const p = project({ graphics: [{ id: 'g', clipId: 'a', kind: 'term', text: 'QMD', def: 'A local search tool.', ko: '노트 검색', icon: 'search', place: 'left', startMs: 1000, endMs: 4500 }] });
    const f = await motionFilters(p, p.clips[0]!, 0, dir, 0, undefined, '');
    const l = graphicLayout(p.graphics![0]!, '16:9'), card = l.card!, lo = frameAt(1000);
    const boxes = f.filter((x) => x.startsWith('drawbox')), texts = f.filter((x) => x.startsWith('drawtext'));
    expect(texts).toHaveLength(3);
    expect(readdirSync(dir).filter((n) => n.endsWith('.txt')).sort()).toEqual(['graphic-0-0-def.txt', 'graphic-0-0-ko.txt', 'graphic-0-0-term.txt']);
    expect(readFileSync(join(dir, 'graphic-0-0-term.txt'), 'utf8')).toBe('QMD');
    // first animated frame: plate is shifted by the slide offset and partly transparent; the hold frame sits exactly at rest and fully opaque.
    const first = boxes.find((x) => x.includes(`between(n,${lo},${lo})`))!;
    expect(first).toContain(`w=${card.rect.w}:h=${card.rect.h}`); expect(first).not.toContain(`x=${card.rect.x}:`);
    expect(boxes.some((x) => x.includes(`x=${card.rect.x}:y=${card.rect.y}:w=${card.rect.w}`) && x.includes(`color=0x0B0D12@${card.plate.opacity.toFixed(3)}`))).toBe(true);
    expect(boxes.length).toBeGreaterThan(card.glyph.length);
    for (const t of texts) { expect(t).toContain("alpha='"); expect(t).toContain('textfile=graphic-0-0-'); }
    expect(f.join('\n')).not.toMatch(/movie=|\.svg|https?:/);
  });
});
