// @vitest-environment jsdom
import './test-dom.ts';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Scissors, Undo2 } from 'lucide-react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KEYMAP_STORAGE_KEY, KEYMAP_VERSION, displayCombo, rebind, resolveKeymap } from '../keymap.ts';
import { KitDemo } from './demo/KitDemo.tsx';
import {
  Button, Dialog, DialogContent, DialogFooter, DialogSection, DialogTrigger, IconButton, Input, Segmented, Select, Slider, TIP_DELAY_MS, Tip, UIProvider,
  actionKeys, dismissToast, portalContainer,
} from './index.ts';
import { resetPointer } from './Tooltip.tsx';

const tipKeys = (): string | undefined => screen.queryByTestId('tip-keys')?.textContent ?? undefined;

describe('Tip', () => {
  beforeEach(() => { vi.useFakeTimers(); resetPointer(); });
  afterEach(() => { vi.useRealTimers(); });
  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  const hover = (el: Element) => fireEvent.pointerMove(el, { pointerType: 'mouse' });
  const unhover = (el: Element) => fireEvent.pointerLeave(el, { pointerType: 'mouse' });
  const tabTo = (el: HTMLElement) => { fireEvent.keyDown(document.body, { key: 'Tab' }); act(() => { el.focus(); }); };
  const tip = (): Element | null => document.querySelector('[data-ui="tip"]');

  it('opens after 300 ms with the label and the action\'s key as a chip', () => {
    render(<UIProvider keymap={resolveKeymap()}><IconButton label="분할" action="edit.split"><Scissors /></IconButton></UIProvider>);
    hover(screen.getByRole('button', { name: '분할' }));
    wait(TIP_DELAY_MS - 50);
    expect(tip()).toBeNull();
    wait(60);
    expect(tip()!.textContent).toContain('분할');
    expect(tipKeys()).toBe(displayCombo('Mod+B'));
    expect(tip()!.className).toContain('text-xs');
  });

  it('follows rebinding: the chip is rendered from the live keymap', () => {
    const ui = (keymap = resolveKeymap()) => <UIProvider keymap={keymap}><IconButton label="분할" action="edit.split"><Scissors /></IconButton></UIProvider>;
    const view = render(ui());
    hover(screen.getByRole('button', { name: '분할' }));
    wait(TIP_DELAY_MS + 10);
    expect(tipKeys()).toBe(displayCombo('Mod+B'));
    const r = rebind({}, 'edit.split', 0, 'Mod+Shift+K');
    if (!r.ok) throw new Error(r.message);
    view.rerender(ui(resolveKeymap(r.overrides)));
    expect(tipKeys()).toBe(displayCombo('Mod+Shift+K'));
    expect(actionKeys('edit.split', resolveKeymap(r.overrides), true)).toEqual(['⇧⌘K']);
  });

  it('reads the stored keymap when no provider is mounted, and shows no chip for an action without keys', () => {
    localStorage.setItem(KEYMAP_STORAGE_KEY, JSON.stringify({ v: KEYMAP_VERSION, keys: { 'edit.undo': ['Mod+U'] } }));
    render(<><IconButton label="실행 취소" action="edit.undo"><Undo2 /></IconButton><IconButton label="집중 보기" action="view.focus"><Scissors /></IconButton></>);
    hover(screen.getByRole('button', { name: '실행 취소' }));
    wait(TIP_DELAY_MS + 10);
    expect(tipKeys()).toBe(displayCombo('Mod+U'));
    unhover(screen.getByRole('button', { name: '실행 취소' }));
    hover(screen.getByRole('button', { name: '집중 보기' }));
    wait(TIP_DELAY_MS + 10);
    expect([...document.querySelectorAll('[data-ui="tip"] > span:first-child')].map((t) => t.textContent)).toEqual(['집중 보기']);
    expect(tipKeys()).toBeUndefined();
  });

  it('opens at once when moving to the next control under one provider', () => {
    render(<UIProvider><IconButton label="분할" action="edit.split"><Scissors /></IconButton><IconButton label="실행 취소" action="edit.undo"><Undo2 /></IconButton></UIProvider>);
    hover(screen.getByRole('button', { name: '분할' }));
    wait(TIP_DELAY_MS + 10);
    unhover(screen.getByRole('button', { name: '분할' }));
    hover(screen.getByRole('button', { name: '실행 취소' }));
    wait(1);
    expect([...document.querySelectorAll('[data-ui="tip"] > span:first-child')].map((t) => t.textContent)).toEqual(['실행 취소']);
    expect(tipKeys()).toBe(displayCombo('Mod+Z'));
  });

  it('shows for keyboard focus, not for focus that code moved, never after a touch; any key hides it', () => {
    render(<UIProvider><Tip label="자막 추가" keys="T"><Button>자막</Button></Tip></UIProvider>);
    const button = screen.getByRole('button', { name: '자막' });
    act(() => { button.focus(); });
    wait(TIP_DELAY_MS + 10);
    expect(tip()).toBeNull();
    act(() => { button.blur(); });
    wait(300);
    tabTo(button);
    expect(tipKeys()).toBe('T');
    const esc = fireEvent.keyDown(button, { key: 'Escape' });
    expect(tip()).toBeNull();
    expect(esc).toBe(true); // not consumed: a dialog under the tip, or the editor, still gets this Esc
    act(() => { button.blur(); });
    wait(300);
    fireEvent.pointerDown(button, { pointerType: 'touch' });
    fireEvent.pointerMove(button, { pointerType: 'touch' });
    hover(button);
    wait(TIP_DELAY_MS + 10);
    expect(tip()).toBeNull();
  });

  it('a disabled icon button keeps its name and still explains itself on hover', () => {
    render(<UIProvider><IconButton label="다시 실행" action="edit.redo" disabled><Undo2 /></IconButton></UIProvider>);
    const button = screen.getByRole('button', { name: '다시 실행' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    hover(button.parentElement!);
    wait(TIP_DELAY_MS + 10);
    expect(tipKeys()).toBe(displayCombo('Mod+Shift+Z'));
  });
});

describe('Segmented', () => {
  function Roles({ onChange }: { onChange: (v: string) => void }) {
    const [v, setV] = useState('cut');
    return (
      <Segmented
        aria-label="에이전트"
        value={v}
        onValueChange={(next) => { setV(next); onChange(next); }}
        options={[{ value: 'cut', label: '컷' }, { value: 'audio', label: '음성' }, { value: 'caption', label: '자막', disabled: true }, { value: 'motion', label: '모션' }]}
      />
    );
  }
  it('is a radiogroup: arrows move and select, skip disabled, wrap; Tab leaves in one step', async () => {
    const u = userEvent.setup();
    // Hold the key for a tick: Radix selects on the focus that follows an arrow that is still down, as with a real key press.
    const press = async (key: string) => { await u.keyboard(`{${key}>}`); await new Promise((r) => setTimeout(r, 5)); await u.keyboard(`{/${key}}`); };
    const seen: string[] = [];
    render(<><Roles onChange={(v) => seen.push(v)} /><button type="button">다음</button></>);
    const group = screen.getByRole('radiogroup', { name: '에이전트' });
    const radio = (name: string) => within(group).getByRole('radio', { name });
    expect(radio('컷').getAttribute('aria-checked')).toBe('true');
    await u.tab();
    expect(document.activeElement).toBe(radio('컷'));
    await press('ArrowRight');
    expect(document.activeElement).toBe(radio('음성'));
    expect(radio('음성').getAttribute('aria-checked')).toBe('true');
    await press('ArrowRight');
    expect(document.activeElement).toBe(radio('모션'));
    await press('ArrowRight');
    expect(document.activeElement).toBe(radio('컷'));
    await press('ArrowLeft');
    expect(seen).toEqual(['audio', 'motion', 'cut', 'motion']);
    await u.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '다음' }));
    await u.click(radio('음성'));
    expect(seen.at(-1)).toBe('audio');
  });
  it('icon-only segments take their name from `name`', () => {
    render(<Segmented aria-label="도구" value="select" onValueChange={() => {}} options={[{ value: 'select', icon: <Scissors />, name: '선택 도구' }, { value: 'blade', icon: <Scissors />, name: '블레이드 도구' }]} />);
    expect(screen.getByRole('radio', { name: '선택 도구' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('radio', { name: '블레이드 도구' })).toBeTruthy();
  });
});

describe('Dialog', () => {
  function Settings({ onOpenChange }: { onOpenChange?: (open: boolean) => void }) {
    return (
      <Dialog onOpenChange={onOpenChange}>
        <DialogTrigger asChild><Button>설정</Button></DialogTrigger>
        <DialogContent title="설정">
          <DialogSection name="에이전트"><Input aria-label="모델" /></DialogSection>
          <DialogFooter><Button variant="primary">저장</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }
  it('is a named modal dialog; focus starts on the first control, is trapped, and returns to the opener on Esc', async () => {
    const u = userEvent.setup();
    const changes: boolean[] = [];
    render(<><Settings onOpenChange={(o) => changes.push(o)} /><button type="button">바깥</button></>);
    const opener = screen.getByRole('button', { name: '설정' });
    await u.click(opener);
    const dialog = screen.getByRole('dialog', { name: '설정' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const model = within(dialog).getByRole('textbox', { name: '모델' });
    const save = within(dialog).getByRole('button', { name: '저장' });
    const close = within(dialog).getByRole('button', { name: '닫기' });
    expect(document.activeElement).toBe(model);
    await u.tab();
    expect(document.activeElement).toBe(save);
    await u.tab();
    expect(document.activeElement).toBe(close);
    await u.tab();
    expect(document.activeElement).toBe(model);
    await u.tab({ shift: true });
    expect(document.activeElement).toBe(close);
    expect(dialog.contains(document.activeElement)).toBe(true);
    await u.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(changes).toEqual([true, false]);
  });
  it('the close button closes it, and it renders into the editor root so the theme tokens reach it', async () => {
    const u = userEvent.setup();
    render(<div className="ed-app" data-theme="grey"><Settings /></div>);
    await u.click(screen.getByRole('button', { name: '설정' }));
    const dialog = screen.getByRole('dialog');
    const host = document.querySelector('.ed-app > .ed-portal')!;
    expect(host.contains(dialog)).toBe(true);
    expect(portalContainer()).toBe(host);
    await u.click(within(dialog).getByRole('button', { name: '닫기' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Select', () => {
  it('lists the options and reports the chosen value', async () => {
    const u = userEvent.setup();
    const seen: string[] = [];
    function Loudness() {
      const [v, setV] = useState<'off' | '-14' | '-16'>('off');
      return <Select aria-label="음량 맞춤" value={v} onValueChange={(next) => { setV(next); seen.push(next); }} options={[{ value: 'off', label: '끔' }, { value: '-14', label: '−14 LUFS · YouTube' }, { value: '-16', label: '−16 LUFS', disabled: true }]} />;
    }
    render(<Loudness />);
    const trigger = screen.getByRole('combobox', { name: '음량 맞춤' });
    expect(trigger.textContent).toBe('끔');
    await u.click(trigger);
    const list = screen.getByRole('listbox');
    expect(within(list).getAllByRole('option').map((o) => o.textContent)).toEqual(['끔', '−14 LUFS · YouTube', '−16 LUFS']);
    expect(within(list).getByRole('option', { name: '−16 LUFS' }).getAttribute('aria-disabled')).toBe('true');
    await u.click(within(list).getByRole('option', { name: '−14 LUFS · YouTube' }));
    expect(seen).toEqual(['-14']);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByRole('combobox', { name: '음량 맞춤' }).textContent).toBe('−14 LUFS · YouTube');
    // keyboard: Enter opens with focus on the current option; Esc closes without a change and focus returns
    act(() => { screen.getByRole('combobox').focus(); });
    await u.keyboard('{Enter}');
    await waitFor(() => expect(document.activeElement?.textContent).toBe('−14 LUFS · YouTube'));
    await u.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(seen).toEqual(['-14']);
  });
});

describe('Slider', () => {
  function Gain({ log }: { log: string[] }) {
    const [v, setV] = useState(0);
    return <Slider aria-label="볼륨" min={-60} max={12} step={0.5} value={v} resetTo={0} onValueChange={(n) => { setV(n); log.push(`change ${n}`); }} onValueCommit={(n) => log.push(`commit ${n}`)} />;
  }
  it('reports every step while dragging and commits once, on release', () => {
    const log: string[] = [];
    render(<Gain log={log} />);
    const root = document.querySelector<HTMLElement>('[data-ui="slider"]')!;
    root.getBoundingClientRect = () => ({ left: 0, top: 0, right: 144, bottom: 14, width: 144, height: 14, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 108, clientY: 7 }); // 108/144 => -60 + 54 = -6
    fireEvent.pointerMove(root, { pointerId: 1, clientX: 110, clientY: 7 });            // -5
    fireEvent.pointerMove(root, { pointerId: 1, clientX: 132, clientY: 7 });            // +6
    expect(log).toEqual(['change -6', 'change -5', 'change 6']);
    fireEvent.pointerUp(root, { pointerId: 1, clientX: 132, clientY: 7 });
    expect(log).toEqual(['change -6', 'change -5', 'change 6', 'commit 6']);
    expect(screen.getByRole('slider', { name: '볼륨' }).getAttribute('aria-valuenow')).toBe('6');
  });
  it('keyboard steps commit each step; limits hold; double-click resets', async () => {
    const u = userEvent.setup();
    const log: string[] = [];
    render(<Gain log={log} />);
    const thumb = screen.getByRole('slider', { name: '볼륨' });
    expect(thumb.getAttribute('aria-valuemin')).toBe('-60');
    expect(thumb.getAttribute('aria-valuemax')).toBe('12');
    act(() => { thumb.focus(); });
    await u.keyboard('{ArrowRight}');
    expect(log).toEqual(['change 0.5', 'commit 0.5']);
    await u.keyboard('{End}{ArrowRight}');
    expect(thumb.getAttribute('aria-valuenow')).toBe('12');
    expect(log.at(-1)).toBe('commit 12');
    fireEvent.doubleClick(document.querySelector('[data-ui="slider"]')!);
    expect(log.slice(-2)).toEqual(['change 0', 'commit 0']);
  });
});

describe('kit demo page', () => {
  afterEach(() => { act(() => dismissToast()); });
  it('renders every component; every button has a name; icon-only buttons carry aria-label', async () => {
    const u = userEvent.setup();
    render(<div className="ed-app"><UIProvider keymap={resolveKeymap()}><KitDemo /></UIProvider></div>);
    const demo = screen.getByTestId('kit-demo');
    for (const b of within(demo).getAllByRole('button')) {
      const named = (b.getAttribute('aria-label') ?? b.textContent ?? '').trim();
      expect(named, b.outerHTML.slice(0, 120)).not.toBe('');
      if (!(b.textContent ?? '').trim()) expect(b.getAttribute('aria-label')).toBeTruthy();
    }
    for (const kind of ['button', 'segmented', 'tabs', 'input', 'textarea', 'select', 'slider', 'switch', 'checkbox', 'scroll', 'skeleton', 'empty', 'separator', 'kbd', 'command', 'field']) {
      expect(demo.querySelector(`[data-ui="${kind}"]`), kind).not.toBeNull();
    }
    expect(within(demo).getByRole('button', { name: '스냅' }).getAttribute('aria-pressed')).toBe('true');
    await u.click(within(demo).getByRole('tab', { name: '자막' }));
    expect(within(demo).getByText('자막 없음')).toBeTruthy();
    await u.click(screen.getByTestId('demo-toast'));
    expect(screen.getByText('외부 편집을 불러왔습니다')).toBeTruthy();
    expect(within(document.querySelector<HTMLElement>('[data-ui="toast"]')!).getByRole('button', { name: '실행 취소' })).toBeTruthy();
    // menu: items show the action's key; a key typed in the menu does not leak to window shortcuts
    const leaked: string[] = [];
    const onKey = (e: KeyboardEvent) => leaked.push(e.key);
    window.addEventListener('keydown', onKey);
    await u.click(within(demo).getByRole('button', { name: '추가' }));
    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: new RegExp(`가져오기`) }).textContent).toContain(displayCombo('Mod+I'));
    await u.keyboard('m');
    window.removeEventListener('keydown', onKey);
    expect(leaked).toEqual([]);
    expect(document.querySelector('.ed-app > .ed-portal')!.contains(menu)).toBe(true);
  });
});
