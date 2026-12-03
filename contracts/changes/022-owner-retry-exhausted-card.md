# 022 owner-retry-exhausted-card

- Requested by: owner, from the board (the upload card of IC3 run 3 waits in `needs_owner` with no question to answer)
- Contract(s): C5 state machine (`contracts/state-machine.json`: transition `needs_owner -> ready`, trigger `owner_retry`, attempt effect `last`); C7 routes (`contracts/routes.json`: `POST /cards/:id/retry`); C6 engine API (`schemas/api/engine.schema.json`: optional `CardView.failed_checks`)
- Affected workstreams: WS2 (engine), WS1 (engine routes), WS6 (board: popup on a card that waits for the owner)
- Provisional contract settled: none

## Reason

A card whose three attempts failed machine checks goes to `needs_owner` with no hard blocker. Change 021 resumes a card only through answered blockers, and a card that does not accept re-orders (upload) then has no exit: the board says "결정 필요" but offers nothing to decide. Run 3's upload is there: the video exists and is private, only the marker tag row failed.

## Proposed change

1. New transition `needs_owner -> ready`, trigger `owner_retry`, attempt effect `last` (the next attempt is the last one the cap of 3 allows; its failure goes straight back to `needs_owner`). Guard: the owner asked for it and the card has no open blocker (those are answered through `POST /blockers/:id/decision`). If the card's order had ended, it is reopened like `owner_decided` does.
2. `POST /cards/:id/retry` (no body, owner activity) returns the card's `CardView`. Errors: 404 card not found; 409 `card_not_needs_owner`; 409 `card_has_open_blockers`; 409 `card_order_discarded` (a card on a discarded order is re-ordered instead, as `owner_decided` never revives it either); 409 `order_budget_exhausted` (the order already used `order_cap_calls`, and `owner_retry` keeps that count, so the attempt could not run).
3. `CardView.failed_checks` (optional): for a card in `needs_owner` only, the failing rows (`id`, `severity`, `detail`) of the latest attempt with a verdict on the card's current order, so the board can say what failed.
4. Board: clicking a card that waits for the owner with no open blocker opens a popup with the failed checks and "한 번 더 시도", "자세히 보기", "닫기".

## Compatibility

Additive: a new trigger, a new route and an optional field. Cards are moved only by the owner's request. Upload is safe to retry: a prior `yt.video_id` with the same sha256 and an existing video is kept and only read back again (no insert, no delete, never public). No shim.

## Status

Applied with this change: `packages/engine/src/{engine,state-machine}.ts`, `packages/engine/routes/index.ts`, `apps/web/features/board/`, tests in `packages/engine/test/` and `apps/web` e2e.
