# Theia Studio 0.10.0: interface audit

The editor (`/`, `/editor`) and the operations console share a design system, not a single theme setting. The editor follows its own Dark/Grey choice, including portalled menus; the console follows the system Dark/Light setting. This audit covers application chrome, not the landing page or the look of exported footage.

## What changed

- In 0.9, a selected editor tab, a focused control and the time indicator could all use the playhead's crimson. Selected controls now have a neutral fill, keyboard focus has a separate 2px outline, and time keeps its original color. The foreground/background pair carries the main action, rather than a one-off pill shape.
- Opaque navigation replaces layered gradients in the console. Regular buttons and ordinary single-line inputs share a 26px height. An order field no longer pushes the page wider than a 390px viewport. Insight charts scale to the available width without changing their SVG data coordinates.
- Media black, burn-in captions, track ink, waveform geometry, calibrated meter marks and timeline positions are not navigation colors or spacing. The package does not change project or export formats.

## Reproduce the review

1. Change shared roles in [DESIGN.md](../../DESIGN.md). Run `pnpm design:sync` to regenerate [the stylesheet](../../apps/web/src/design-system.css).
2. Run `pnpm lint:design`. It checks the Google model, its generated CSS and actual consumers, 96 contrast pairs, plain CSS in both surfaces and official [shadcn](https://github.com/shadcn-ui/lint) usage in TS/TSX. Plain CSS is checked separately because it is outside the shadcn plugin's coverage. The build and CI run the design gate.
3. Run `pnpm design:audit --all` or `--json` to inspect literal pixel declarations for gap, padding, font size and corner radius. On the public 0.9 baseline the inventory found **506**; the 0.10 source has **85**. The [exact exceptions](pixel-exceptions.json) name a selector, property, value, occurrence count and reason. A new literal or stale exception fails CI. This narrow inventory is not a count of visual bugs and does not include every CSS property.
4. The browser specs use a simulation, not a real channel: `pnpm test:editor:e2e` for the workbench and `pnpm --filter @studio/web test:e2e` for the console. Test artifacts live outside the build directory, under `apps/web/test-results/`. Static contrast checks complement real keyboard, theme, mobile and monitor-image checks; they are not a whole-product accessibility certification.

The hierarchy is informed by [Linear's design refresh](https://linear.app/now/behind-the-latest-design-refresh), not a copy of its palette.
