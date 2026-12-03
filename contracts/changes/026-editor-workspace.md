# 026 · Local editor-first workspace

The default route is an editable sequence, not an order dashboard. Existing operations routes, engine roles, fake-server contracts and IC entrypoints remain available. The editor uses an additive `/editor/*` HTTP namespace behind the same loopback + write-header guard, not a substitution for any engine card or approval endpoint.

- W0a: `contracts/editor.ts` defines version 1 projects, original-media milliseconds, source-local captions, asset metadata and render-job states. The root `scripts/studio-dev.mjs` launcher belongs with root package scripts. `pnpm dev` uses an independent data directory and does not recover or start legacy jobs.
- WS1: editor media/import, revisioned projects, proposals, snapshot renders, safe publishing route, local demo and server tests. WS5a: private-only writer with a per-render journal, shared quota and private readback. Direct YouTube writes remain confined to publishing. Only a separately confirmed POST may send a completed export.
- WS6a: web editor and dedicated actual-backend browser suite in `apps/web/editor-e2e/`, `apps/web/playwright.editor.config.ts`. Add those two test-only paths to the existing Playwright import exception. `apps/web/src/` still cannot import Playwright.

First-party client: `apps/web/src/editor/Studio.tsx`. See `docs/cutroom-design.md`, `apps/server/src/editor/media.md`, `assist.md`, and `publishing.md` for flows, limits and exact safety boundaries.
