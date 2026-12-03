# 020 captions-reading-floor

- Requested by: captions minimum display time (brief `docs/briefs/captions-min-duration.md`, step 4)
- Contract(s): C1 `defaults_taken` / C4 `owner_defaults` keys of the captions card (`DefaultKey`, `schemas/common.schema.json`); C8 machine-check rows of the captions card (`cards/captions/run.ts`)
- Affected workstreams: WS4b (captions card), WS6b (captions picker shows the card's checks), W0b (role fixtures of the captions card)
- Provisional contract settled: none

## Reason

The second real IC3 run passed cut and stopped at the captions card: all 3 attempts failed the verifier's `captions.readability` row (major), for example 12 characters shown for 470 ms and 14 characters for 310 ms. Cue timing is computed in code (`editedPieces`), the worker returns only text corrections and style labels, so no retry could change it. On that recording 61 of 150 cues were under max(1000 ms, characters x 60 ms).

## Proposed change

1. Two new `DefaultKey` values taken by the captions card through `takeDefault`, each with a reason in `defaults_taken`:
   - `captions.min_cue_ms` (integer 0-10000, default 1000): the shortest time any cue stays on screen.
   - `captions.ms_per_char` (integer 0-10000, default 60): time per character (spaces count).
   A cue's reading floor is `max(captions.min_cue_ms, characters x captions.ms_per_char)`; a 23-character Korean cue gets 1380 ms.
2. `edl.captions` cues hold their floor where the edited timeline has room. In this order: the cue extends into the silence after it, starts earlier into the silence before it, borrows from a touching neighbour whose own floor still holds, and last joins the neighbour it touches (previous first). The joined text is split again at `captions.max_chars` and the pieces share the time so each holds its floor. No word is dropped. A cue with no room keeps its text and is listed by the check below.
3. New machine-check row `captions.readability` (major): passes when every cue holds its floor; a fail lists the first 5 short cues (id, characters, duration, floor), then a count. The verifier sees the floor numbers in `defaults_taken` and in this row.

`DefaultKey` is a pattern (`^[a-z_]+(\.[a-z0-9_*]+)+$`), so no schema changes and `pnpm gen` leaves `contracts/gen/` unchanged.

## Compatibility

The earlier step that joined pieces under 200 ms into the previous caption without re-splitting is removed: `holdFloor` handles those pieces and keeps them inside `captions.max_chars`. Before, a short piece with no touching neighbour was dropped; now it is kept. `edl-captions.json` changes for the same inputs, so the captions card and the cards after it run again once. An owner default on either key is taken when it is an integer in range. There is no shim.

## Status

Applied with this change: `cards/captions/run.ts` (floor, `holdFloor`, row `captions.readability`), unit tests in `cards/captions/run.test.ts`, the result on the real run in `docs/briefs/captions-min-duration.result.md`.
