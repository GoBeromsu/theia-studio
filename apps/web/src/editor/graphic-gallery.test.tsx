// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { GRAPHIC_KINDS, GRAPHIC_TEMPLATES, validGraphicText } from '../../../../contracts/editor-motion.ts';
import { clampGraphicMs, GraphicGallery } from './GraphicGallery.tsx';
import { GraphicInspector } from './GraphicInspector.tsx';

afterEach(cleanup);
// jsdom has no <dialog> modal API.
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.removeAttribute('open'); };

describe('GraphicGallery', () => {
  it('offers every kind and three looks as radiogroups, each tile with a live preview, a title and a tooltip', () => {
    render(<GraphicGallery onInsert={() => {}}/>);
    const kinds = within(screen.getByRole('radiogroup', { name: '종류' })).getAllByRole('radio');
    expect(kinds.map(k => k.getAttribute('aria-label'))).toEqual(GRAPHIC_KINDS.map(k => GRAPHIC_TEMPLATES[k].title));
    expect(kinds.map(k => k.title)).toEqual(GRAPHIC_KINDS.map(k => GRAPHIC_TEMPLATES[k].hint));
    for (const k of kinds) expect(k.querySelector('.ed-motion-preview .ed-motion-text')).not.toBeNull();
    expect(kinds.filter(k => k.getAttribute('aria-checked') === 'true').map(k => k.dataset.value)).toEqual(['title']);
    expect(kinds.filter(k => k.tabIndex === 0)).toHaveLength(1);
    const looks = within(screen.getByRole('radiogroup', { name: '모양' })).getAllByRole('radio');
    expect(looks.map(l => l.getAttribute('aria-label'))).toEqual(['기본', '굵게', '박스']);
    expect(looks.map(l => l.querySelector('.ed-motion-preview')?.getAttribute('data-style'))).toEqual(['clean', 'bold', 'box']);
    expect(screen.getByLabelText('문구')).toHaveProperty('value', GRAPHIC_TEMPLATES.title.sample);
    // Product bar: no helper paragraphs.
    expect(document.querySelector('.gg p, .gg small')).toBeNull();
  });
  it('inserts the chosen kind, look, trimmed text and duration', () => {
    const onInsert = vi.fn();
    render(<GraphicGallery onInsert={onInsert}/>);
    fireEvent.click(screen.getByRole('radio', { name: '훅 카드' }));
    expect(screen.getByLabelText('문구')).toHaveProperty('value', GRAPHIC_TEMPLATES.hook.sample); // untouched sample follows the kind
    expect(screen.getByRole('status').getAttribute('data-ms')).toBe(String(GRAPHIC_TEMPLATES.hook.defaultMs));
    fireEvent.click(screen.getByRole('radio', { name: '굵게' }));
    fireEvent.change(screen.getByLabelText('문구'), { target: { value: '  끝까지 보세요 ' } });
    fireEvent.click(screen.getByRole('button', { name: '길이 늘리기' }));
    fireEvent.click(screen.getByRole('radio', { name: '인용' })); // typed text and a changed duration stay
    fireEvent.click(screen.getByRole('button', { name: '넣기' }));
    expect(onInsert).toHaveBeenCalledExactlyOnceWith({ kind: 'quote', style: 'bold', text: '끝까지 보세요', durationMs: GRAPHIC_TEMPLATES.hook.defaultMs + 500 });
  });
  it('a term card inserts its definition, Korean gloss, icon and place, and refuses an empty definition', () => {
    const onInsert = vi.fn();
    render(<GraphicGallery onInsert={onInsert} initialKind="term"/>);
    expect(screen.getByTestId('explainer-fields')).not.toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: '검색' }));
    fireEvent.click(screen.getByRole('radio', { name: '오른쪽' }));
    fireEvent.change(screen.getByLabelText('설명'), { target: { value: ' A local search tool. ' } });
    fireEvent.change(screen.getByLabelText('한글'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '넣기' }));
    expect(onInsert).toHaveBeenCalledExactlyOnceWith({ kind: 'term', style: 'clean', text: 'Embedding', durationMs: GRAPHIC_TEMPLATES.term.defaultMs, def: 'A local search tool.', icon: 'search', place: 'right' });
    fireEvent.change(screen.getByLabelText('설명'), { target: { value: '  ' } });
    expect(screen.getByRole('button', { name: '넣기' })).toHaveProperty('disabled', true);
  });
  it('moves through card and text previews without hook-order warnings and refuses invalid text', () => {
    using errors = vi.spyOn(console, 'error');
    const onInsert = vi.fn();
    render(<GraphicGallery onInsert={onInsert} initialKind="term"/>);
    const group = screen.getByRole('radiogroup', { name: '종류' });
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(screen.getByRole('radio', { name: '타이틀' }).getAttribute('aria-checked')).toBe('true'); // wraps
    fireEvent.keyDown(group, { key: 'ArrowLeft' });
    expect(screen.getByRole('radio', { name: '용어 카드' }).getAttribute('aria-checked')).toBe('true');
    const input = screen.getByLabelText('문구');
    fireEvent.change(input, { target: { value: '가'.repeat(61) } });
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('button', { name: '넣기' })).toHaveProperty('disabled', true);
    fireEvent.submit(input.closest('form')!);
    expect(onInsert).not.toHaveBeenCalled();
    expect(errors.mock.calls.flat().map(String).join(' ')).not.toMatch(/static flag|order of hooks|rendered (?:more|fewer) hooks/i);
  });
  it('keeps the duration inside 0.5 s steps and the room left in the clip', () => {
    expect([clampGraphicMs(1234), clampGraphicMs(10), clampGraphicMs(99_999), clampGraphicMs(3000, 1700), clampGraphicMs(3000, 100)]).toEqual([1000, 500, 30_000, 1700, 500]);
    render(<GraphicGallery onInsert={() => {}} maxMs={1200}/>);
    expect(screen.getByRole('status').getAttribute('data-ms')).toBe('1200'); // fills the room that is left
    expect(screen.getByRole('button', { name: '길이 늘리기' })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('button', { name: '길이 줄이기' }));
    expect(screen.getByRole('status').textContent).toBe('0.5초');
    expect(screen.getByRole('button', { name: '길이 줄이기' })).toHaveProperty('disabled', true);
    for (const k of GRAPHIC_KINDS) expect(validGraphicText(GRAPHIC_TEMPLATES[k].sample)).toBe(true);
  });
});

describe('GraphicInspector', () => {
  const graphic = { id: 'g', clipId: 'c', kind: 'title' as const, text: '바닷가', startMs: 0, endMs: 1000, seqStartMs: 0, seqEndMs: 1000, startFrame: 0, endFrame: 30 };
  it('switches kind and look with the gallery pickers and saves one draft', () => {
    const onApply = vi.fn();
    render(<GraphicInspector graphic={graphic} onApply={onApply} onClose={() => {}}/>);
    expect(screen.getByRole('dialog', { name: '그래픽 편집' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '변경 저장' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('radio', { name: '기본' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: '박스' }));
    expect(screen.getByRole('button', { name: '변경 저장' })).toHaveProperty('disabled', false);
    fireEvent.click(screen.getByRole('radio', { name: '챕터' }));
    fireEvent.change(screen.getByLabelText('문구'), { target: { value: '2. 본론' } });
    fireEvent.click(screen.getByRole('button', { name: '변경 저장' }));
    expect(onApply).toHaveBeenCalledExactlyOnceWith({ kind: 'chapter', text: '2. 본론', style: 'box' });
    fireEvent.click(screen.getByRole('button', { name: '그래픽 삭제' }));
    expect(onApply).toHaveBeenLastCalledWith(null);
    expect(document.querySelector('dialog small, dialog p, dialog select')).toBeNull();
  });
  it('opens on the stored look', () => {
    render(<GraphicInspector graphic={{ ...graphic, kind: 'cta', style: 'bold' }} onApply={() => {}} onClose={() => {}}/>);
    expect(screen.getByRole('radio', { name: '굵게' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('radio', { name: '엔드 카드' }).getAttribute('aria-checked')).toBe('true');
  });
});
