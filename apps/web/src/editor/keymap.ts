/** Cutroom keyboard registry: every keyboard action, its default keys, and the pure helpers around them
 * (normalising a key press, display with platform glyphs, rebinding with conflict refusal, storage,
 * fuzzy matching for the command palette). No DOM state lives here; Studio supplies the `run` functions.
 *
 * A combo is a normalised string: modifiers in the fixed order Mod, Ctrl, Alt, Shift, then one key name,
 * joined by '+', e.g. "Mod+Shift+K", "Shift+/", "Left", "Space". Mod is ⌘ on macOS and Ctrl elsewhere.
 * The action table is modelled on Editroom's Shortcuts.swift (MIT); default keys follow Premiere first. */

export type KeyGroup = '재생' | '표시' | '도구' | '편집' | '보기' | '프로젝트';
export const KEY_GROUPS: readonly KeyGroup[] = ['재생', '표시', '도구', '편집', '보기', '프로젝트'];

export interface KeyAction {
  id: string;
  /** Korean, short verb/noun label. */
  title: string;
  group: KeyGroup;
  /** Default combos (may be empty: palette-only action). */
  keys: readonly string[];
}

const a = (id: string, title: string, group: KeyGroup, ...keys: string[]): KeyAction => ({ id, title, group, keys });
export const ACTIONS = [
  a('play.toggle', '재생 / 일시 정지', '재생', 'Space'),
  a('shuttle.back', '뒤로 셔틀', '재생', 'J'),
  a('shuttle.stop', '셔틀 정지', '재생', 'K'),
  a('shuttle.forward', '앞으로 셔틀', '재생', 'L'),
  a('step.back', '이전 프레임', '재생', 'Left'),
  a('step.forward', '다음 프레임', '재생', 'Right'),
  a('step.back10', '10프레임 뒤로', '재생', 'Shift+Left'),
  a('step.forward10', '10프레임 앞으로', '재생', 'Shift+Right'),
  a('edit.prev', '이전 편집점', '재생', 'Up'),
  a('edit.next', '다음 편집점', '재생', 'Down'),
  a('go.start', '처음으로', '재생', 'Home'),
  a('go.end', '끝으로', '재생', 'End'),
  a('range.play', '구간 재생', '재생', 'Shift+Space'),
  a('loop.toggle', '반복 재생', '재생', 'Mod+L'),
  a('mark.in', 'In 지정', '표시', 'I'),
  a('mark.out', 'Out 지정', '표시', 'O'),
  a('go.in', 'In으로 이동', '표시', 'Shift+I'),
  a('go.out', 'Out으로 이동', '표시', 'Shift+O'),
  a('mark.clear', 'In/Out 지우기', '표시', 'Alt+X', 'Shift+X'),
  a('marker.add', '마커 추가', '표시', 'M'),
  a('marker.next', '다음 마커', '표시', 'Shift+M'),
  a('marker.prev', '이전 마커', '표시', 'Mod+Shift+M'),
  a('marker.rename', '마커 이름 바꾸기', '표시'),
  a('marker.delete', '마커 삭제', '표시'),
  a('tool.select', '선택 도구', '도구', 'V', 'A'),
  a('tool.blade', '블레이드 도구', '도구', 'C', 'B'),
  a('tool.ripple', '리플 트림 도구', '도구', 'R'),
  a('tool.slip', '슬립 도구', '도구', 'Y'),
  a('snap.toggle', '스냅', '도구', 'S'),
  a('edit.split', '재생 헤드에서 분할', '편집', 'Mod+B'),
  a('trim.start', '앞쪽 리플 트림', '편집', 'Q'),
  a('trim.end', '뒤쪽 리플 트림', '편집', 'W'),
  a('edit.delete', '선택 항목 삭제', '편집', 'Delete', 'Backspace'),
  a('edit.ripple', '리플 삭제', '편집', 'Shift+Delete', 'Shift+Backspace'),
  a('clip.duplicate', '클립 복제', '편집', 'Mod+Shift+D'),
  a('clip.mute', '클립 음소거', '편집', 'Shift+E'),
  a('caption.add', '자막 추가', '편집', 'T'),
  a('edit.undo', '실행 취소', '편집', 'Mod+Z'),
  a('edit.redo', '다시 실행', '편집', 'Mod+Shift+Z', 'Mod+Y'),
  a('zoom.in', '타임라인 확대', '보기', '='),
  a('zoom.out', '타임라인 축소', '보기', '-'),
  a('zoom.fit', '전체 구간 맞춤', '보기', 'Shift+Z', '\\'),
  a('view.focus', '집중 보기', '보기'),
  a('prompt.focus', '프롬프트 입력', '프로젝트', 'Mod+K', '/'),
  a('app.palette', '명령 팔레트', '프로젝트', 'Mod+Shift+P'),
  a('app.settings', '설정', '프로젝트', 'Mod+,'),
  a('app.shortcuts', '단축키', '프로젝트', 'Shift+/'),
  a('app.find', '프로젝트 검색', '프로젝트', 'Mod+F'),
  a('app.history', '기록', '프로젝트'),
  a('app.import', '미디어 가져오기', '프로젝트', 'Mod+I'),
  a('app.export', '내보내기', '프로젝트', 'Mod+E'),
  a('app.projects', '프로젝트 열기', '프로젝트'),
] as const satisfies readonly KeyAction[];
export type ActionId = (typeof ACTIONS)[number]['id'];
export const actionById = (id: string): KeyAction | undefined => ACTIONS.find((x) => x.id === id);

// ---------------------------------------------------------------------------------------------
// Key press -> combo
export const isMac = (platform?: string): boolean =>
  /mac|iphone|ipad/i.test(platform ?? (typeof navigator === 'undefined' ? '' : navigator.platform || navigator.userAgent));

const NAMED: Record<string, string> = {
  ' ': 'Space', Spacebar: 'Space', ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down',
  Home: 'Home', End: 'End', Delete: 'Delete', Backspace: 'Backspace', PageUp: 'PageUp', PageDown: 'PageDown',
  Enter: 'Enter', Tab: 'Tab', Escape: 'Escape',
};
const CODES: Record<string, string> = {
  Slash: '/', Backslash: '\\', Equal: '=', Minus: '-', Comma: ',', Period: '.', Semicolon: ';', Quote: "'",
  BracketLeft: '[', BracketRight: ']', Backquote: '`', Space: 'Space',
};
/** A shifted symbol names its unshifted key, so "?" is always Shift+/ whatever the event says about Shift. */
const SHIFTED: Record<string, string> = { '?': '/', '+': '=', _: '-', '|': '\\', '<': ',', '>': '.', ':': ';', '"': "'", '{': '[', '}': ']', '~': '`' };
const PLAIN = new Set(Object.values(CODES));

export type KeyLike = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>;
/** The combo a key press makes, or null for a bare modifier / unknown key. Letters fall back to the
 * physical key, so shortcuts keep working on a Korean layout and with ⌥ on macOS. */
export function comboFromEvent(e: KeyLike, mac = isMac()): string | null {
  let key: string | undefined;
  let shift = e.shiftKey;
  const k = e.key;
  if (NAMED[k]) key = NAMED[k];
  else if (/^F\d{1,2}$/.test(k)) key = k;
  else if (/^[a-z]$/i.test(k)) key = k.toUpperCase();
  else if (/^\d$/.test(k)) key = k;
  else if (SHIFTED[k]) { key = SHIFTED[k]; shift = true; }
  else if (PLAIN.has(k)) key = k;
  else if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
  else if (CODES[e.code]) key = CODES[e.code];
  if (!key) return null;
  const mod = mac ? e.metaKey : e.ctrlKey;
  const ctrl = mac && e.ctrlKey;
  if (!mac && e.metaKey) return null; // the Windows / Super key belongs to the OS
  return [mod && 'Mod', ctrl && 'Ctrl', e.altKey && 'Alt', shift && 'Shift', key].filter(Boolean).join('+');
}

/** Combos the browser or OS keeps for itself, plus keys with a fixed meaning in the editor. */
const RESERVED = new Set([
  'Mod+W', 'Mod+T', 'Mod+N', 'Mod+Q', 'Mod+R', 'Mod+Shift+W', 'Mod+Shift+T', 'Mod+Shift+N', 'Mod+Shift+R',
  'Mod+Tab', 'Mod+Shift+Tab', 'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Alt+F4', 'Mod+H', 'Mod+M',
  'F5', 'F11', 'F12', 'Mod+F5', 'Escape', 'Tab', 'Shift+Tab', 'Enter',
]);
export const isReserved = (combo: string): boolean => RESERVED.has(combo);
/** Combos that type a character: these must never fire while a text field has focus. */
export const typesText = (combo: string): boolean => !/^(Mod|Ctrl)\+/.test(combo);

const GLYPH: Record<string, string> = { Left: '←', Right: '→', Up: '↑', Down: '↓' };
/** Display with platform glyphs: "⇧⌘K" on macOS, "Ctrl+Shift+K" elsewhere. Shift+/ reads as "?". */
export function displayCombo(combo: string, mac = isMac()): string {
  const parts = combo.split('+');
  let key = parts.pop() ?? '';
  let mods = parts;
  if (key === '/' && mods.includes('Shift')) { key = '?'; mods = mods.filter((m) => m !== 'Shift'); }
  key = GLYPH[key] ?? (key === 'Backspace' ? '⌫' : key === 'Delete' ? (mac ? '⌦' : 'Del') : key);
  if (mac) return mods.map((m) => ({ Mod: '⌘', Ctrl: '⌃', Alt: '⌥', Shift: '⇧' })[m] ?? m).sort((x, y) => '⌃⌥⇧⌘'.indexOf(x) - '⌃⌥⇧⌘'.indexOf(y)).join('') + key;
  return [...mods.map((m) => (m === 'Mod' ? 'Ctrl' : m)), key].join('+');
}

// ---------------------------------------------------------------------------------------------
// Bindings: defaults + per-action overrides
/** Only actions whose keys differ from the default are stored. */
export type KeyOverrides = Readonly<Record<string, readonly string[]>>;
export type Keymap = Readonly<Record<string, readonly string[]>>;
export const KEYMAP_STORAGE_KEY = 'studio.editor.keymap';
export const KEYMAP_VERSION = 1;

const validCombo = (c: unknown): c is string => typeof c === 'string' && c.length > 0 && c.length <= 40 && !isReserved(c);
/** Drop anything unknown, reserved or colliding so a hand-edited or old store can never break the editor. */
export function sanitizeOverrides(raw: unknown): KeyOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  const taken = new Map<string, string>();
  for (const act of ACTIONS) {
    const v = (raw as Record<string, unknown>)[act.id];
    if (Array.isArray(v) && v.length <= 4 && v.every(validCombo) && new Set(v).size === v.length) out[act.id] = [...v];
  }
  for (const act of ACTIONS) {
    const keys = out[act.id] ?? act.keys;
    const clash = keys.find((c) => taken.has(c));
    if (clash) return {}; // an inconsistent store falls back to the defaults as a whole
    for (const c of keys) taken.set(c, act.id);
  }
  return out;
}
export function resolveKeymap(overrides: KeyOverrides = {}): Keymap {
  return Object.fromEntries(ACTIONS.map((x) => [x.id, overrides[x.id] ?? x.keys]));
}
export function actionForCombo(combo: string, map: Keymap): string | null {
  for (const act of ACTIONS) if (map[act.id]?.includes(combo)) return act.id;
  return null;
}
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const storage = (): Store | null => {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
};
export function loadOverrides(store: Store | null = storage()): KeyOverrides {
  try {
    const d = JSON.parse(store?.getItem(KEYMAP_STORAGE_KEY) || 'null') as { v?: unknown; keys?: unknown } | null;
    return d && d.v === KEYMAP_VERSION ? sanitizeOverrides(d.keys) : {};
  } catch { return {}; }
}
export function saveOverrides(overrides: KeyOverrides, store: Store | null = storage()): void {
  try {
    if (!Object.keys(overrides).length) store?.removeItem(KEYMAP_STORAGE_KEY);
    else store?.setItem(KEYMAP_STORAGE_KEY, JSON.stringify({ v: KEYMAP_VERSION, keys: overrides }));
  } catch { /* shortcuts still work for this session */ }
}

export type RebindResult =
  | { ok: true; overrides: KeyOverrides }
  | { ok: false; reason: 'conflict'; holder: KeyAction; message: string }
  | { ok: false; reason: 'reserved' | 'unknown'; message: string };
const same = (x: readonly string[], y: readonly string[]) => x.length === y.length && x.every((c, i) => c === y[i]);
/** Replace key `slot` of an action (or append when slot is past the end). A combo another action
 * holds is refused and names the holder; nothing is ever stolen silently. */
export function rebind(overrides: KeyOverrides, id: string, slot: number, combo: string, mac = isMac()): RebindResult {
  const act = actionById(id);
  if (!act) return { ok: false, reason: 'unknown', message: '알 수 없는 동작입니다.' };
  if (isReserved(combo)) return { ok: false, reason: 'reserved', message: `${displayCombo(combo, mac)}은(는) 브라우저가 쓰는 키라 지정할 수 없습니다.` };
  const map = resolveKeymap(overrides);
  const holder = actionForCombo(combo, map);
  const keys = [...(map[id] ?? [])];
  if (holder === id && keys[slot] === combo) return { ok: true, overrides };
  if (holder) {
    const h = actionById(holder)!;
    return { ok: false, reason: 'conflict', holder: h, message: `${displayCombo(combo, mac)}은(는) 「${h.title}」에서 사용 중입니다.` };
  }
  if (slot >= 0 && slot < keys.length) keys[slot] = combo;
  else keys.push(combo);
  const next: Record<string, readonly string[]> = { ...overrides };
  if (same(keys, act.keys)) delete next[id];
  else next[id] = keys;
  return { ok: true, overrides: next };
}
/** Back to the default keys of one action. Refused when a default is now held by another action. */
export function resetAction(overrides: KeyOverrides, id: string, mac = isMac()): RebindResult {
  const act = actionById(id);
  if (!act) return { ok: false, reason: 'unknown', message: '알 수 없는 동작입니다.' };
  const { [id]: _drop, ...rest } = overrides;
  const map = resolveKeymap(rest);
  for (const c of act.keys) {
    const holder = ACTIONS.find((x) => x.id !== id && map[x.id]?.includes(c));
    if (holder) return { ok: false, reason: 'conflict', holder, message: `${displayCombo(c, mac)}은(는) 「${holder.title}」에서 사용 중입니다.` };
  }
  return { ok: true, overrides: rest };
}
export const isCustom = (overrides: KeyOverrides, id: string): boolean => id in overrides;

// ---------------------------------------------------------------------------------------------
// Where a key press may act
/** True when the event target is a place where the user types or a dialog owns the keys. */
export function typingTarget(el: { closest?: (s: string) => unknown } | null | undefined): boolean {
  return !!el?.closest?.('input,textarea,select,[contenteditable=""],[contenteditable="true"],[role="dialog"],dialog,[role="textbox"],[role="combobox"],[role="listbox"],[data-ed-portal]');
}

// ---------------------------------------------------------------------------------------------
// Command palette matching
/** Subsequence match, case-insensitive, spaces ignored. Higher is better; null = no match.
 * Contiguous runs and a match at the start of the text or of a word score higher. */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.toLowerCase().replace(/\s+/g, '');
  if (!q) return 0;
  const t = text.toLowerCase();
  let score = 0, from = 0, run = 0;
  for (const ch of q) {
    const at = t.indexOf(ch, from);
    if (at < 0) return null;
    run = at === from && from > 0 ? run + 1 : 0;
    score += 10 + run * 6 - Math.min(8, at - from) + (at === 0 || t[at - 1] === ' ' ? 8 : 0);
    from = at + 1;
  }
  return score - Math.min(10, t.length / 8);
}
export function searchActions<T extends { title: string; group: string; id: string }>(items: readonly T[], query: string): T[] {
  if (!query.trim()) return [...items];
  return items
    .map((item, i) => ({ item, i, s: Math.max(fuzzyScore(query, item.title) ?? -Infinity, (fuzzyScore(query, `${item.group} ${item.title}`) ?? -Infinity) - 4, (fuzzyScore(query, item.id) ?? -Infinity) - 8) }))
    .filter((x) => x.s > -Infinity)
    .sort((x, y) => y.s - x.s || x.i - y.i)
    .map((x) => x.item);
}

// ---------------------------------------------------------------------------------------------
// Shuttle (J / K / L)
export const SHUTTLE_RATES = [1, 2, 4] as const;
/** -4, -2, -1, 0 (stopped), 1, 2, 4. L raises forward speed, J raises backward speed, pressing the
 * opposite key first returns to 1x in that direction, K stops. */
export function nextShuttle(current: number, key: 'J' | 'K' | 'L'): number {
  if (key === 'K') return 0;
  const dir = key === 'L' ? 1 : -1;
  if (Math.sign(current) !== dir) return dir;
  const i = SHUTTLE_RATES.indexOf(Math.abs(current) as 1 | 2 | 4);
  return dir * SHUTTLE_RATES[Math.min(SHUTTLE_RATES.length - 1, i + 1)]!;
}

// ---------------------------------------------------------------------------------------------
// Command errors -> one Korean line for the toast (the contract's hints are written for agents, in English)
const HINTS: Record<string, string> = {
  too_close_to_edge: '클립 경계에서 한 프레임 이상 떨어진 위치를 골라 주세요.',
  nothing_to_trim: '재생 헤드가 클립 경계에 있어 잘라낼 부분이 없습니다.',
  outside_timeline: '재생 헤드가 타임라인 밖에 있습니다.',
  whole_timeline: '전체 시퀀스는 지울 수 없습니다.',
  invalid_range: '끝이 시작보다 뒤여야 합니다.',
  too_short: '한 프레임보다 짧게 만들 수 없습니다.',
  crosses_clips: '구간이 한 클립 안에 있어야 합니다.',
  overlap: '같은 시간에 다른 항목이 있습니다.',
  invalid_fades: '페이드 길이의 합이 클립 길이를 넘습니다.',
  outside_source: '원본 미디어 길이를 넘습니다.',
  limit: '프로젝트 한도에 도달했습니다.',
  invalid_text: '쓸 수 없는 문자가 있거나 너무 깁니다.',
  out_of_range: '값이 허용 범위를 벗어났습니다.',
  unknown_clip: '대상 클립을 찾을 수 없습니다.',
  unknown_caption: '대상 자막을 찾을 수 없습니다.',
  unknown_marker: '대상 마커를 찾을 수 없습니다.',
  unknown_asset: '원본 미디어를 찾을 수 없습니다.',
  invalid_result: '프로젝트 한도를 넘어 적용할 수 없습니다.',
  track_locked: '잠긴 트랙입니다. 트랙 머리의 자물쇠를 풀고 다시 하세요.',
};
export function commandHint(error: { code: string }): string {
  return HINTS[error.code] ?? `편집을 적용할 수 없습니다 (${error.code}).`;
}

// ---------------------------------------------------------------------------------------------
// Runner pieces
export type Runner = () => void;
/** One 30 fps frame, rounded up: "at the playhead" for markers means within this distance. */
export const FRAME_MS = 34;
/** Holding these keys repeats them; every other action runs once per key press. */
export const REPEATABLE: ReadonlySet<string> = new Set([
  'step.back', 'step.forward', 'step.back10', 'step.forward10', 'edit.prev', 'edit.next', 'zoom.in', 'zoom.out',
]);
