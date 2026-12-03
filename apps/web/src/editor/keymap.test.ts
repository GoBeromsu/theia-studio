import { describe, expect, it } from 'vitest';
import {
  ACTIONS, KEYMAP_STORAGE_KEY, actionForCombo, comboFromEvent, commandHint, displayCombo, fuzzyScore, isReserved, loadOverrides,
  nextShuttle, rebind, resetAction, resolveKeymap, sanitizeOverrides, saveOverrides, searchActions, typingTarget, type KeyLike,
} from './keymap.ts';
import { externalPickup, type ExternalState } from './workspace.ts';

const ev = (key: string, code = '', mods: Partial<KeyLike> = {}): KeyLike => ({ key, code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });
const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
};

describe('keymap registry', () => {
  it('has unique ids and no two actions share a default combo, none of them reserved', () => {
    expect(new Set(ACTIONS.map((a) => a.id)).size).toBe(ACTIONS.length);
    const all = ACTIONS.flatMap((a) => a.keys);
    expect(new Set(all).size).toBe(all.length);
    expect(all.filter(isReserved)).toEqual([]);
  });
  it('carries the default keymap of the build spec', () => {
    const map = resolveKeymap();
    const at = (c: string) => actionForCombo(c, map);
    expect([at('Space'), at('J'), at('K'), at('L')]).toEqual(['play.toggle', 'shuttle.back', 'shuttle.stop', 'shuttle.forward']);
    expect([at('Left'), at('Shift+Right'), at('Up'), at('Down'), at('Home'), at('End')]).toEqual(['step.back', 'step.forward10', 'edit.prev', 'edit.next', 'go.start', 'go.end']);
    expect([at('I'), at('O'), at('Shift+I'), at('Shift+O'), at('Alt+X'), at('Shift+X'), at('Shift+Space'), at('Mod+L')]).toEqual(['mark.in', 'mark.out', 'go.in', 'go.out', 'mark.clear', 'mark.clear', 'range.play', 'loop.toggle']);
    // ⌘K and / belong to the centre prompt composer; split keeps ⌘B, range preview moved to ⇧Space.
    expect([at('Mod+K'), at('/')]).toEqual(['prompt.focus', 'prompt.focus']);
    expect([at('V'), at('A'), at('C'), at('B'), at('Mod+B'), at('Q'), at('W')]).toEqual(['tool.select', 'tool.select', 'tool.blade', 'tool.blade', 'edit.split', 'trim.start', 'trim.end']);
    expect([at('Delete'), at('Backspace'), at('Shift+Delete'), at('Mod+Shift+D'), at('Shift+E'), at('T')]).toEqual(['edit.delete', 'edit.delete', 'edit.ripple', 'clip.duplicate', 'clip.mute', 'caption.add']);
    expect([at('M'), at('Shift+M'), at('Mod+Shift+M'), at('S'), at('='), at('-'), at('Shift+Z'), at('\\')]).toEqual(['marker.add', 'marker.next', 'marker.prev', 'snap.toggle', 'zoom.in', 'zoom.out', 'zoom.fit', 'zoom.fit']);
    expect([at('Mod+,'), at('Mod+F')]).toEqual(['app.settings', 'app.find']);
    expect([at('Mod+E'), at('Mod+I'), at('Mod+Shift+P'), at('Shift+/'), at('Mod+Z'), at('Mod+Shift+Z'), at('Mod+Y')]).toEqual(['app.export', 'app.import', 'app.palette', 'app.shortcuts', 'edit.undo', 'edit.redo', 'edit.redo']);
    expect(at('Mod+W')).toBeNull();
  });
});

describe('comboFromEvent', () => {
  it('maps Mod to ⌘ on macOS and Ctrl elsewhere', () => {
    expect(comboFromEvent(ev('k', 'KeyK', { metaKey: true }), true)).toBe('Mod+K');
    expect(comboFromEvent(ev('k', 'KeyK', { ctrlKey: true }), false)).toBe('Mod+K');
    expect(comboFromEvent(ev('k', 'KeyK', { ctrlKey: true }), true)).toBe('Ctrl+K');
    expect(comboFromEvent(ev('k', 'KeyK', { metaKey: true }), false)).toBeNull();
    expect(comboFromEvent(ev('Z', 'KeyZ', { metaKey: true, shiftKey: true }), true)).toBe('Mod+Shift+Z');
  });
  it('names arrows, space and delete, and ignores bare modifiers', () => {
    expect(comboFromEvent(ev(' ', 'Space'))).toBe('Space');
    expect(comboFromEvent(ev('ArrowLeft', 'ArrowLeft', { shiftKey: true }))).toBe('Shift+Left');
    expect(comboFromEvent(ev('Delete', 'Delete', { shiftKey: true }))).toBe('Shift+Delete');
    expect(comboFromEvent(ev('Shift', 'ShiftLeft', { shiftKey: true }))).toBeNull();
    expect(comboFromEvent(ev('Meta', 'MetaLeft', { metaKey: true }), true)).toBeNull();
  });
  it('treats ? as Shift+/ with or without the shift flag, and = - \\ as themselves', () => {
    expect(comboFromEvent(ev('?', 'Slash', { shiftKey: true }))).toBe('Shift+/');
    expect(comboFromEvent(ev('?', 'Slash'))).toBe('Shift+/');
    expect(comboFromEvent(ev('/', 'Slash'))).toBe('/');
    expect(comboFromEvent(ev('=', 'Equal'))).toBe('=');
    expect(comboFromEvent(ev('\\', 'Backslash'))).toBe('\\');
  });
  it('falls back to the physical key on a Korean layout and with ⌥ on macOS', () => {
    expect(comboFromEvent(ev('ㅠ', 'KeyB'))).toBe('B');
    expect(comboFromEvent(ev('≈', 'KeyX', { altKey: true }), true)).toBe('Alt+X');
    expect(comboFromEvent(ev('Process', ''))).toBeNull();
  });
});

describe('displayCombo', () => {
  it('uses platform glyphs', () => {
    expect(displayCombo('Mod+Shift+K', true)).toBe('⇧⌘K');
    expect(displayCombo('Mod+Shift+K', false)).toBe('Ctrl+Shift+K');
    expect(displayCombo('Alt+X', true)).toBe('⌥X');
    expect(displayCombo('Shift+Left', false)).toBe('Shift+←');
    expect(displayCombo('Shift+/', true)).toBe('?');
    expect(displayCombo('Backspace', true)).toBe('⌫');
    expect(displayCombo('Delete', false)).toBe('Del');
    expect(displayCombo('Space', true)).toBe('Space');
  });
});

describe('rebinding', () => {
  it('replaces one key, stores only the difference, and resets', () => {
    const r = rebind({}, 'edit.split', 0, 'X', true);
    expect(r).toEqual({ ok: true, overrides: { 'edit.split': ['X'] } });
    if (!r.ok) return;
    const map = resolveKeymap(r.overrides);
    expect(actionForCombo('X', map)).toBe('edit.split');
    expect(actionForCombo('Mod+B', map)).toBeNull();
    const back = rebind(r.overrides, 'edit.split', 0, 'Mod+B', true);
    expect(back).toEqual({ ok: true, overrides: {} });
    expect(resetAction(r.overrides, 'edit.split')).toEqual({ ok: true, overrides: {} });
  });
  it('appends a key past the last slot', () => {
    expect(rebind({}, 'marker.rename', 0, 'Shift+R', true)).toEqual({ ok: true, overrides: { 'marker.rename': ['Shift+R'] } });
  });
  it('refuses a combo another action holds and names the holder', () => {
    const r = rebind({}, 'edit.split', 0, 'M', true);
    expect(r.ok).toBe(false);
    if (r.ok || r.reason !== 'conflict') throw new Error('expected a conflict');
    expect(r.holder.id).toBe('marker.add');
    expect(r.message).toContain('마커 추가');
  });
  it('refuses browser-reserved combos', () => {
    expect(rebind({}, 'edit.split', 0, 'Mod+W', true)).toMatchObject({ ok: false, reason: 'reserved' });
    expect(rebind({}, 'edit.split', 0, 'Mod+T', false)).toMatchObject({ ok: false, reason: 'reserved' });
  });
  it('refuses a reset whose default was given to another action meanwhile', () => {
    const a = rebind({}, 'edit.split', 0, 'X', true);
    if (!a.ok) throw new Error('setup');
    const b = rebind(a.overrides, 'caption.add', 0, 'Mod+B', true);
    if (!b.ok) throw new Error('setup');
    expect(resetAction(b.overrides, 'edit.split', true)).toMatchObject({ ok: false, reason: 'conflict', holder: { id: 'caption.add' } });
  });
});

describe('storage', () => {
  it('round-trips under a versioned key and removes it at the defaults', () => {
    const store = memory();
    saveOverrides({ 'edit.split': ['X'] }, store);
    expect(JSON.parse(store.m.get(KEYMAP_STORAGE_KEY)!)).toEqual({ v: 1, keys: { 'edit.split': ['X'] } });
    expect(loadOverrides(store)).toEqual({ 'edit.split': ['X'] });
    saveOverrides({}, store);
    expect(store.m.has(KEYMAP_STORAGE_KEY)).toBe(false);
  });
  it('ignores other versions, junk, unknown actions, reserved keys and stores with clashes', () => {
    const store = memory();
    store.setItem(KEYMAP_STORAGE_KEY, JSON.stringify({ v: 2, keys: { 'edit.split': ['X'] } }));
    expect(loadOverrides(store)).toEqual({});
    store.setItem(KEYMAP_STORAGE_KEY, '{nope');
    expect(loadOverrides(store)).toEqual({});
    expect(sanitizeOverrides({ nope: ['X'], 'edit.split': ['Mod+W'], 'caption.add': 'T' })).toEqual({});
    expect(sanitizeOverrides({ 'edit.split': ['M'] })).toEqual({}); // M is still marker.add
    expect(sanitizeOverrides({ 'edit.split': ['X'] })).toEqual({ 'edit.split': ['X'] });
  });
});

describe('typingTarget', () => {
  it('asks the element for inputs, editable content and dialogs', () => {
    let asked = '';
    expect(typingTarget({ closest: (s) => { asked = s; return {}; } })).toBe(true);
    for (const part of ['input', 'textarea', 'select', 'contenteditable', 'dialog']) expect(asked).toContain(part);
    expect(typingTarget({ closest: () => null })).toBe(false);
    expect(typingTarget(null)).toBe(false);
  });
});

describe('palette search', () => {
  it('matches subsequences and ranks tighter matches first', () => {
    expect(fuzzyScore('zzz', '마커 추가')).toBeNull();
    expect(fuzzyScore('', 'x')).toBe(0);
    expect(searchActions(ACTIONS, '마커').slice(0, 5).every((a) => a.title.includes('마커'))).toBe(true);
    expect(searchActions(ACTIONS, '마커 삭제')[0]!.id).toBe('marker.delete');
    expect(searchActions(ACTIONS, '분할')[0]!.id).toBe('edit.split');
    expect(searchActions(ACTIONS, 'export')[0]!.id).toBe('app.export');
    expect(searchActions(ACTIONS, '')).toHaveLength(ACTIONS.length);
    expect(searchActions(ACTIONS, 'qqqq')).toEqual([]);
  });
});

describe('shuttle', () => {
  it('L climbs 1x 2x 4x, J climbs backwards, the opposite key restarts at 1x, K stops', () => {
    expect([0, 1, 2, 4].map((n) => nextShuttle(n, 'L'))).toEqual([1, 2, 4, 4]);
    expect([0, -1, -2, -4].map((n) => nextShuttle(n, 'J'))).toEqual([-1, -2, -4, -4]);
    expect(nextShuttle(4, 'J')).toBe(-1);
    expect(nextShuttle(-2, 'L')).toBe(1);
    expect(nextShuttle(4, 'K')).toBe(0);
  });
});

describe('commandHint', () => {
  it('gives one Korean line per error code and never leaks the English hint', () => {
    expect(commandHint({ code: 'too_close_to_edge' })).toContain('클립 경계');
    expect(commandHint({ code: 'something_new' })).toContain('something_new');
  });
});

describe('externalPickup', () => {
  const idle: ExternalState = { visible: true, saving: false, pending: false, held: false, localRevision: 3, remoteRevision: 4 };
  it('installs a newer revision only when the page is idle', () => {
    expect(externalPickup(idle)).toBe('install');
    expect(externalPickup({ ...idle, remoteRevision: 3 })).toBe('current');
    expect(externalPickup({ ...idle, remoteRevision: 2 })).toBe('current');
    expect(externalPickup({ ...idle, remoteRevision: null })).toBe('current');
  });
  it('waits while hidden, saving, holding unsaved edits, or under a proposal / import / agent run', () => {
    for (const k of ['saving', 'pending', 'held'] as const) expect(externalPickup({ ...idle, [k]: true })).toBe('wait');
    expect(externalPickup({ ...idle, visible: false })).toBe('wait');
    expect(externalPickup({ ...idle, localRevision: null })).toBe('wait');
  });
});
