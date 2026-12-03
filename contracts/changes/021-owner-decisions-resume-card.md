# 021 owner-decisions-resume-card

- Requested by: IC3 resume (brief `docs/briefs/ic3-resume.md`, steps 1 and 2)
- Contract(s): C5 state machine (`contracts/state-machine.json`, `schemas/state-machine.schema.json`: transition `needs_owner -> ready`, trigger `owner_decided`, attempt effect `last`); C3 card runner (`contracts/src/card-runner.ts`: `CardContext.decisions`, `OwnerDecision`); C8 review rows (`cards/review/run.ts`)
- Affected workstreams: WS2 (engine), WS4c (review card), WS6 (blockers page: no change, the note is already stored), W0b (fake worker scripts `review-decision`, `review-decision-new-finding`), IC3 runner (`pnpm ic3 --resume`)
- Provisional contract settled: none

## Reason

Real IC3 run 3 reached review in 18 minutes, then review raised 7 hard blockers on every attempt and went to `needs_owner`. Nothing left `needs_owner` except a re-order: a decision through `POST /blockers/:id/decision` was stored and kicked the engine, but no rule moved the card, and the card runner never saw the decisions. Answering every question did not continue the video, and a new `pnpm ic3` ordered a new video and lost the answers.

## Proposed change

1. New transition `needs_owner -> ready`, trigger `owner_decided`, attempt effect `last`. Guard: the card's latest finished attempt reported at least one hard blocker and none of scope `machine_check`; the latest decision on every one of them (matched on blocker id and target sha256, as `openBlockers` does) is `yes`; and at least one of those decisions is newer than the start of the card's newest attempt (that attempt did not receive it, so a card is resumed once per round of answers, never in a loop). A `no` keeps the card in `needs_owner`; the note is stored with the decision and shown with the blocker. If the card's order had ended, it is reopened (`orders.status = 'active'`) for that attempt; `updateVideoStatus` closes it again.
2. Attempt effect `last` (schema enum): the counter is set to `max_attempts - 1`, so the attempt after the decisions is the last one the cap of 3 allows (it is numbered 3 again) and its failure goes straight back to `needs_owner` with that attempt's blockers. The cap is unchanged.
3. `CardContext.decisions: OwnerDecision[]` (`{ card, blocker, decision, note, created_at }`): the latest decision on each hard blocker of the video, oldest first. Every card receives it; review uses it.
4. Review: a finding whose blocker id (card, scope, rule, target sha256: `blockerId` in `cards/review/run.ts`) has a latest decision `yes` is accepted. It is still reported in `hard_blockers` (the engine sees the decided yes, so it does not hold upload, listing or shorts) and its rule row turns into a passing minor row "accepted by the owner: yes[, note: ...]" instead of the pending major row, and the verdict is recomputed. The worker prompt carries the decisions in a fenced data block `owner decisions`. A finding with a new id (a new rule, or another target) still blocks.

## Compatibility

Cards that never reach `needs_owner` with hard blockers are unchanged. A card in `needs_owner` with all its blockers already answered yes before this change resumes on the next engine tick (decisions newer than its last attempt). `needs_owner` caused by machine checks, quality rows only, the call cap or the rate-limit cap still leaves only through a re-order. Decisions only resume a card whose blockers are why it stopped: if its attempts also failed quality rows (run 3: review's media and text passes), the extra attempt can fail on them again. No shim.

## Status

Applied with this change: `packages/engine/src/{blockers,engine,state-machine}.ts`, `cards/review/run.ts`, the fake worker scripts and fixtures (`packages/workers-fake/scripts/build-base-fixtures.mjs`), tests in `contracts/tests/state-machine.test.ts`, `packages/engine/test/transitions.test.ts`, `cards/review/run.test.ts`, `apps/server/test/review-decisions*.test.ts`, `apps/server/test/ic3-resume.test.ts`; the runner flag in `apps/server/ic3/{run,resume}.ts`, described in `docs/IC3.md`.
