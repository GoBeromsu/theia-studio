# 016 ws6b-picker-screen-gaps

- Requested by: WS6b
- Contract(s): C7 fake server (`packages/fake-server/src/server.ts`, W0b), web e2e and unit wiring (`apps/web/playwright.config.ts`, `apps/web/package.json`, `apps/web/src/App.tsx`, WS6a / W0a), root `vitest.config.ts` (W0a)
- Affected workstreams: W0b, WS6a, W0a, WS6b
- Provisional contract settled: none

## Reason

The WS6b screens (`apps/web/features/{captions-picker,motion-picker,cut-timeline,evidence}/`) pass their screen e2e
on `packages/fake-server` (12 Playwright tests) and their unit tests (14 vitest tests), but only with three workarounds
in WS6b's own folders. Evidence: the commands in the WS6b DONE commit.

1. **The fake media route does not serve role files.** `GET /videos/:id/files/*` answers every non-image path with
   `packages/fake-server/fixtures/video.mp4` and every image with `thumbnail.png`, and answers 404 for a candidate
   `preview_path` because only card outputs and the approval bundle are "known". So `cards/cut/edl-base.json` (cut
   timeline, AC25), `cards/motion/edl-overlays.json` (segment time and reason, AC23),
   `cards/captions/previews/cs_*.json` (caption-style previews, AC22) and `cards/motion/compositions/seg*-*.png`
   (motion previews) cannot be read from the fake. The real engine route (change 010) serves the actual files.
   Workaround: `apps/web/features/evidence/e2e/support.ts` `serveRoleFiles` answers `*.json` and `*.png` file requests
   with `page.route` from `contracts/fixtures/roles/`, the stub run the fake world was built from (same sha256s).
2. **The fake does not move cards for selection and owner-edit orders.** `POST /cards/:id/reorder` sets the card to
   `ready` and emits `card.state`, but `PUT /videos/:id/selections` and `POST /videos/:id/owner-edits` only record
   the order. AC22 and AC25 ask the board to show assemble (selection) or cut (owner edit) re-running. Workaround:
   the specs emit the engine's `card.state` events through `POST /__fake/emit` (`engineRuns` in `support.ts`) and
   then check the board and the screens' card strip. IC2 repeats the specs on the real engine.
3. **The web e2e and unit wiring does not include feature folders.** `apps/web/playwright.config.ts` has
   `testDir: "e2e"` and starts the shared fake with WS6a's scenario, which empties `candidates`, `edit_targets` and
   `selections`. `apps/web/package.json` has no `test` script, and the root `vitest.config.ts` reads only
   `contracts/tests` and `tools/ownership/test`, so `pnpm --filter @studio/web test` does not exist and root
   `pnpm test` does not run the web unit tests. Workarounds: `apps/web/features/evidence/e2e/playwright.config.ts`
   (own fake server on `contracts/fixtures/server/world.json`, own ports) and
   `apps/web/features/evidence/vitest.config.ts`.
4. **Nav labels.** `apps/web/src/App.tsx` `NAV_LABEL` has no Korean label for the WS6b screens, so the nav shows
   the folder names.

## Proposed change

1. W0b: the fake media route serves `contracts/fixtures/roles/<path>` (with its content type and `Range`) for every
   card output path and every candidate `preview_path` of the world, falling back to the sample MP4/PNG only for
   paths the roles fixture does not have.
2. W0b: after `PUT /videos/:id/selections` that returns an order, and after `POST /videos/:id/owner-edits`, the fake
   sets and emits `card.state` (`-> ready`) for the first card of `rerunSet` from `contracts/src/dag.ts`
   (`{kind: "selection", slot}` -> assemble or listing; `{kind: "reorder", card: "cut"}` -> cut), the same way it
   already handles `POST /cards/:id/reorder`.
3. WS6a: add a second Playwright project (or config) that runs `features/*/e2e/*.spec.ts` against a fake server
   started on the default world (`startFakeServer()` without `world`), and a `test` script in `apps/web/package.json`
   that runs `vitest run --config features/evidence/vitest.config.ts` (or a web-level config including
   `features/**/*.test.ts`). W0a: optionally add `apps/web/features/**/*.test.ts` to the root `vitest.config.ts` so
   root `pnpm test` covers them.
4. WS6a: `NAV_LABEL` entries `captions-picker: "자막 스타일"`, `motion-picker: "모션 그래픽"`, `cut-timeline: "컷 타임라인"`,
   `evidence: "근거"`.

## Compatibility

- After items 1 and 2, WS6b deletes `serveRoleFiles` and `engineRuns` from `support.ts` and the specs read the fake
  directly; no assertion changes.
- After item 3, WS6b deletes its own Playwright and vitest configs, `ports.ts` and `start-fake-server.ts`.
- No route, schema or table changes. Nothing breaks for current callers.
- Note for the orchestrator: the WS6b brief says `POST /videos/:id/selections`; `contracts/routes.json` (C7) has
  `PUT /videos/:id/selections`, and the screens use PUT as the contract says. No change is requested for this.

## Status

Accepted. Applied in `3e2d4db` (items 1-4: fake media route over `contracts/fixtures/roles` with content types and `Range`, fake board events after selections and owner edits, the `features` Playwright project, `NAV_LABEL` entries). `7c7aebe`: with the real captions card the style previews are rendered frames (`cards/captions/previews/<id>/frame/*.jpg`), so the captions picker e2e checks three distinct decodable images, and the fake server serves a `STUDIO_TOOLS=fixture` placeholder image as a PNG coloured by its content.

- Notified through `docs/IC1.md`: W0b, WS6a, W0a, WS6b.
