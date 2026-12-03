// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { FinishDialog, CHECK_LABEL, SKIP_LABEL, checkTip } from './FinishDialog.tsx';

vi.mock('../lib/api.ts', () => ({ api: { get: vi.fn(), post: vi.fn() }, errorText: (e: unknown) => String(e) }));
import { api } from '../lib/api.ts';
afterEach(cleanup);
const ready = (terms: object[], skipped: object[] = []) => ({ id: 'j', phase: 'ready', message: '교정안 준비됨', captions: 2, withEvidence: 0, review: { highConfidence: [], review: [] },
  preview: { timing: { measured: 0, mixed: 0, estimated: 2 }, terms, skipped } });
const t = (name: string, status: string, framesWithFaces: number, coverage: string) => ({ name, startMs: 9000, endMs: 13_000, place: 'right', check: { status, frames: 3, framesWithFaces, coverage, faces: framesWithFaces, sampled: true } });

describe('FinishDialog face-check review (Korean)', () => {
  it('shows cleared / moved / partial / unknown / skipped separately and says sampled, not continuous', async () => {
    vi.mocked(api.post).mockResolvedValueOnce(ready([t('Obsidian', 'certified', 3, 'full'), t('QMD', 'moved', 3, 'full'), t('RAG', 'partial', 1, 'partial'), t('MCP', 'unknown', 0, 'none')], [{ name: 'LLM', reason: 'no_safe_position' }]));
    render(<FinishDialog projectId="p" revision={1} title="t" onClose={() => {}} onOpen={async () => {}}/>);
    screen.getByRole('button', { name: '로컬 분석 시작' }).click();
    await waitFor(() => expect(screen.getAllByTestId('term-row')).toHaveLength(4));
    const rows = screen.getAllByTestId('term-row');
    expect(rows.map(r => r.querySelector('[data-status]')?.textContent)).toEqual(['확인됨', '위치 이동', '일부만 측정', '미확인']);
    expect(rows[0]!.textContent).toContain('오른쪽'); expect(document.body.textContent).toContain('샘플 3장 기준 · 연속 확인 아님'); expect(document.body.textContent).toContain('LLM(안전한 자리 없음)');
    // partial and unknown are never presented as cleared
    expect(rows[2]!.querySelector('[data-status]')!.getAttribute('title')).toContain('샘플 3장 중 1장에서 얼굴 감지'); expect(rows[2]!.querySelector('[data-status]')!.getAttribute('title')).toContain('안전 확인은 아닙니다');
    expect(rows[3]!.querySelector('[data-status]')!.getAttribute('title')).toContain('안전 확인은 되지 않았습니다');
  });
  it('labels cover every status and skip reason', () => {
    expect(Object.keys(CHECK_LABEL).sort()).toEqual(['certified', 'moved', 'partial', 'unchecked', 'unknown']);
    expect(SKIP_LABEL.no_safe_position).toBe('안전한 자리 없음');
    expect(checkTip({ status: 'certified', frames: 3, framesWithFaces: 3, coverage: 'full', faces: 3, sampled: true })).not.toContain('아닙니다');
  });
});
