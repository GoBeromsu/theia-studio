---
version: alpha
name: Theia · Agent Studio
description: Shared interface contract for the editing workbench and the operations console.
colors:
  primary: "{colors.dark.fg}"
  dark:
    canvas: "#111214"
    sidebar: "#101113"
    panel: "#191a1c"
    field: "#141517"
    raised: "#222326"
    hover: "#28292c"
    selected: "#323338"
    border: "#2d2e31"
    border-strong: "#45464b"
    fg: "#eeeeef"
    muted: "#b2b2b8"
    subtle: "#9c9ca2"
    focus: "#aaa9f6"
    link: "#b0b0ef"
    primary-hover: "#d3d3d7"
    success: "#78c697"
    warning: "#dfa16e"
    danger: "#ed8b82"
    time: "#ec4a5c"
    time-hi: "#f47684"
  grey:
    canvas: "#1c1c1c"
    sidebar: "#202021"
    panel: "#252527"
    field: "#202022"
    raised: "#2d2d30"
    hover: "#323235"
    selected: "#3b3b40"
    border: "#37373b"
    border-strong: "#515157"
    fg: "#f2f2f0"
    muted: "#bcbcbc"
    subtle: "#a6a6a8"
    focus: "#b9b8ff"
    link: "#c2c1f8"
    primary-hover: "#d9d9d8"
    success: "#8bcfa4"
    warning: "#e7aa7e"
    danger: "#f3948d"
    time: "#f26a77"
    time-hi: "#f8949d"
  light:
    canvas: "#fafafa"
    sidebar: "#f4f4f5"
    panel: "#ffffff"
    field: "#fcfcfc"
    raised: "#f3f3f5"
    hover: "#ededf0"
    selected: "#e4e4e9"
    border: "#dedee2"
    border-strong: "#b8b8c0"
    fg: "#242428"
    muted: "#52525a"
    subtle: "#626269"
    focus: "#5656a8"
    link: "#4d4b96"
    primary-hover: "#44444b"
    success: "#266842"
    warning: "#855122"
    danger: "#a63936"
    time: "#b22d43"
    time-hi: "#a12439"
typography:
  meta: {fontSize: 11px}
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Pretendard', 'Apple SD Gothic Neo', 'Segoe UI', sans-serif"
    fontSize: 12px
    fontWeight: 400
  title: {fontSize: 13px, fontWeight: 600}
  heading: {fontSize: 14px, fontWeight: 600}
  page: {fontSize: 18px, fontWeight: 600}
rounded:
  sm: 3px
  md: 5px
  lg: 8px
spacing:
  half: 2px
  one: 4px
  one-half: 6px
  two: 8px
  two-half: 10px
  three: 12px
  three-half: 14px
  four: 16px
  five: 20px
  six: 24px
  eight: 32px
  control: 26px
  head: 30px
  row: 32px
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.dark.canvas}"
    rounded: "{rounded.md}"
    height: "{spacing.control}"
    padding: "{spacing.two-half}"
    typography: "{typography.body}"
  navigation-current:
    backgroundColor: "{colors.dark.selected}"
    textColor: "{colors.dark.fg}"
    rounded: "{rounded.md}"
    height: "{spacing.row}"
  metadata:
    textColor: "{colors.dark.subtle}"
    backgroundColor: "{colors.dark.panel}"
    typography: "{typography.meta}"
---

## Overview

In the workbench, the picture and playhead come first. In Operations, the current job and its next decision come first. The sidebar should help you find that work, then recede. This borrows [Linear’s approach to hierarchy](https://linear.app/now/behind-the-latest-design-refresh), not its brand palette. The public landing page and exported media are separate designs.

## Colors

Use a role, not a swatch. **Hover** previews an action; **selected** persists when the pointer leaves; **focus** is a keyboard outline that can coexist with selection. Use a high-contrast neutral fill for the primary action. The playhead and In/Out range use Theia crimson (`time`); a focused tab is not a playhead. Status words must still make sense without their dots.

Dark and Grey are explicit editor choices, independent of the OS, including popovers. Operations follows the OS in Dark or Light. The public API is `--ui-*`. The editor’s `--c-*` and shadcn names and the console’s older names are adapters. `primary` and `selected-fg` use `fg`, `primary-fg` uses `canvas`. Assign text and background as a pair, including hover.

## Typography

Use the native Korean-capable UI stack. Meta is for short labels, body for editor controls, title for dense headings or console body, page for the one screen title. Set time and meter readouts in tabular numerals. Never substitute the UI font for a user’s caption or export font.

## Layout

Compose with the spacing scale. Use the compact control height within toolbars; use the row height in navigation. Size the invisible drag target independently of its visible hairline. Timeline pixels-per-second, playback position, video aspect ratios and user-resized panes are **geometry**, not spacing tokens.

## Elevation & Depth

Use one recessed navigation rail, opaque work surfaces and single hairlines. Separate adjacent regions once. Avoid a wash of decorative colour behind routine controls or a second card around each item. Reserve elevation for an overlay that actually floats.

## Shapes

Small radius for clips and chips, medium for controls and selected navigation, large for a dialog or panel. Do not round the video frame as a decorative card.

### Motion

Routine chrome transitions are brief (up to 120 ms). Keep a visible keyboard indicator with reduced motion; never animate the playhead to imply a different timestamp.

## Components

Use the editor UI kit for new actions, fields and disclosure. Pin a control’s role in its component rather than overriding its colour at the call site. The editor’s lane, waveform, meter and preview colours live with the editor in `apps/web/src/editor/tokens.css`; rendered caption/graphic colours belong to the media model. Neither is a substitute for navigation colour.

## Do's and Don'ts

Edit these tokens, run `pnpm design:sync`, then `pnpm lint:design`. The first command emits `apps/web/src/design-system.css`; the second does not modify files. It checks this document, the checked-in CSS, contrast pairs, shared-token references, Tailwind usage and editor styles. Check the actual selected, focused, disabled and overlay states in both products as well: a passing linter does not prove visual consistency. Run `pnpm design:audit --all` for a read-only, file-and-line list of remaining literal spacing, radius and type values. Each reviewed exception carries its reason in [pixel-exceptions.json](docs/design-system/pixel-exceptions.json). CI rejects a new literal or a stale exception. See [audit and scope](docs/design-system/audit.md).
