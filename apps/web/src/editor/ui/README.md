# Cutroom UI kit

shadcn/ui component sources (Radix primitives, Tailwind v4, cva) themed by `../tokens.css`. One import path:

```tsx
import { Button, IconButton, Tip, Dialog, DialogContent, Select, toast } from './ui/index.ts'; // from apps/web/src/editor
```

## Setup (once, in the editor root)

```tsx
<div className="ed-app">
  <UIProvider keymap={keymap}>…</UIProvider>   {/* keymap = resolveKeymap(overrides) from Studio */}
</div>
```

`UIProvider` gives shared tooltip timing, the live keymap for shortcut chips, and the toast viewport. Overlays render into a
layer inside `.ed-app` (`portal.ts`), so they follow the theme. Do not pass `container` yourself.

## Components

| Component | Use it for | Not for |
| --- | --- | --- |
| `Button` (`primary` `secondary` `ghost` `danger`; `sm`) | An action named by 1-2 words. `primary` once per view. | Icon-only actions |
| `IconButton` | Icon-only action or toggle (`pressed`). Tooltip and `aria-label` come from `label`. | Anything that needs a visible word |
| `Tip` | Tooltip on any other control that has a shortcut or an unclear icon | Explaining how a feature works |
| `Segmented` | 2-5 exclusive options that stay visible (tools, roles, view mode) | Navigation between panels (`Tabs`), long lists (`Select`) |
| `Tabs` `TabsList` `TabsTrigger` `TabsContent` | Panels of one region | Choosing a value |
| `Select` | One of a list. Values are non-empty strings (`'off'`, not `''`). | 2-5 short options (`Segmented`) |
| `Slider` | A number on a range. Preview in `onValueChange`, write the edit in `onValueCommit` (one undo step). `resetTo` = double-click reset. | Exact entry (pair it with an `Input`) |
| `Switch` | A setting that applies at once | Consent, multi-select (`Checkbox`) |
| `Checkbox` | Consent, multi-select | Instant settings |
| `Input` `Textarea` `Field` | Text entry. `Field label` puts the 11px label above; `hint` is a value/unit on the label line. | Help text |
| `Dialog` `DialogTrigger` `DialogContent title` `DialogSection name` `DialogBody` `DialogFooter` `DialogClose` | Modal tasks. Esc, focus trap, focus restore, `role="dialog"`, `aria-modal`. Mark the first field with `data-autofocus` if it is not the first control. | Menus, pickers |
| `Popover` `PopoverTrigger` `PopoverContent` | Small pickers and quick overrides next to their trigger | Tasks that need a confirm button row |
| `DropdownMenu…` / `ContextMenu…` | Action lists. Items take `icon`, `action` (shows the key), `danger`. | Form fields |
| `Command…` `CommandDialog` | The palette. `shouldFilter={false}` to keep `keymap.searchActions` ranking. | |
| `toast(message, { action })`, `toast.error` | One-line result of something that already happened | Errors the user must act on in place |
| `ScrollArea` `Separator` `Kbd` `Skeleton` `EmptyState` | Scroll regions, toolbar group dividers, key chips, loading blocks, empty views | |

`cn(...)` merges class names (last wins). `ICON` is `{ size: 16, strokeWidth: 1.75 }` for a lucide icon outside a kit control;
inside `Button`, `IconButton`, menu items and segments the size and stroke are already set.

## Rules

1. Icon or 1-2 word label. No helper paragraph, no subtitle, no sentence placeholder. Guidance is a tooltip.
2. Every icon-only control is an `IconButton` (or a `Segmented` option with `name`): it gets its tooltip and accessible name from `label`.
3. Shortcuts are never typed by hand. Pass `action="edit.split"` (a `keymap.ts` action id); the chip follows rebinding. `keys="Esc"` only for keys outside the registry.
4. Tooltip copy: a short noun or verb phrase (`분할`, `리플 삭제`), no full stop, no "…합니다". At most about 24 characters. The label says what the control does, not how.
5. Icons: `lucide-react` only, one per control, the same icon for the same action everywhere.
6. Density is fixed: controls 26px (`h-(--h-ctl)`), text 12px (`text-sm`), labels 11px (`text-xs`), titles 13px (`text-base`). Do not add sizes.
7. Interaction states are roles: `bg-hover` for pointer hover, `bg-selected text-selected-fg` for the current choice, and `outline-ring` for keyboard focus. `text-time` is the timeline position, not a selection colour. Colours are tokens: `bg-panel bg-field bg-raise bg-raise-2 border-line border-line-2 text-fg text-fg-2 text-fg-3 text-time text-danger text-ok text-warn`, lane colours `bg-video-bg …`, and the shadcn names (`bg-background text-foreground bg-primary text-muted-foreground border-border ring-ring …`). `bg-red-500`, hex and `shadow-*` do not exist here.
8. Keep `data-testid` and accessible names that the e2e specs use when you swap markup. Kit controls forward every prop (`data-testid`, `aria-*`, `ref`).

## Do / don't

| Do | Don't |
| --- | --- |
| `<IconButton label="분할" action="edit.split"><Scissors /></IconButton>` | `<button title="분할 (⌘K)"><Scissors size={14} /></button>` |
| `<Button><Upload />가져오기</Button>` when the word is needed | An icon plus a label plus a tooltip repeating the label |
| `<EmptyState icon={<Film />} title="미디어 없음" action={…} />` | A paragraph explaining what the panel is for |
| `onValueCommit` for the edit, `onValueChange` for the preview | Writing an undo step on every drag tick |
| Utilities for layout in new markup (`flex gap-2 px-2.5`) | A new CSS file for a one-off layout; raw colours; `!important` |
| `toast('외부 편집을 불러왔습니다')` | A persistent banner for a transient result |

## How the styling works

- `../tailwind.css`: no preflight, no default palette. Utilities are emitted as `.ed-app:not(#\#) .flex`, so they exist only inside the editor (the legacy pages are untouched) and beat both the legacy element rules and the editor's class rules. An inline style still wins.
- Tailwind scans `src/editor/**/*.{ts,tsx}`. A class name that is also a utility (`hidden`, `grid`, `block`, `table`…) will be styled by Tailwind inside `.ed-app`; do not use those words as your own class names.
- Kit elements carry `data-ui="<name>"`; a reset keyed on it removes the legacy `button`/`input`/`label` styles. A raw `<button>` or `<label>` you write yourself still gets the legacy look; use the kit component.
- Keys pressed inside a menu, select list or popover do not reach the editor's window shortcuts. An open tooltip never swallows Esc.

## Tests and demo

- `kit.test.tsx` (jsdom): tooltip keys and timing, Segmented keyboard, Dialog focus trap and Esc, Select, Slider commit, demo page smoke. A DOM test starts with `// @vitest-environment jsdom` and `import './test-dom.ts'`.
- Demo page (dev server only): `/src/editor/ui/demo/index.html?theme=dark|grey&open=dialog|menu|select|popover|palette`.
- Screenshots of both themes: `node apps/web/src/editor/ui/demo/screenshot.mjs [outDir] [baseUrl]`.
