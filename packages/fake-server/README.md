# @studio/fake-server (W0b)

This is the C7 fake server for the web app e2e tests (WS6a, WS6b). It answers every route in `contracts/routes.json`
and the SSE stream `GET /events` from the public contract fixtures. Output files and candidate previews are
generated once per process by the stub pipeline, using fixed tool results, worker replies and a fake YouTube
state. It does not read a recording, access an account or require a separate fixture-generation step.
Its generated files and worker scratch directories live in a fresh temporary directory, removed before serving.

```sh
pnpm --filter @studio/fake-server start             # prints a free-port URL (override with PORT / HOST / --port)
```

```ts
import { startFakeServer } from "@studio/fake-server";
const fake = await startFakeServer();               // random port; fake.url
await fake.replay("blocker-created", 0);            // or POST /__fake/replay/blocker-created?speed=0
await fake.close();
```

## Behaviour

- **Validation.** Request bodies are checked against the route's request schema; a failure answers 400 with an
  `ApiError`. Every response body is checked against its response schema. A response that fails its schema is a
  fake-server bug, so it answers 500 and is recorded in `fake.schemaFailures`.
- **Media.** `GET /videos/:id/files/*` streams small synthetic PNG/MP4 fixtures for known output paths, with
  byte-range support (206 / 416). It never opens a requested path on the host filesystem.
  `fixtures/video.mp4` is one second of black H.264 video; `fixtures/thumbnail.png` is a blue rectangle, both
  generated with FFmpeg's `color` lavfi source at 160×90. They contain no audio or personal data.
- **Errors.** The documented errors in routes.json answer 404, 409 or 400 with an `ApiError`. An unknown path
  answers 404, and a known path with the wrong method answers 405.
- **State.** Changes are kept in memory and the clock advances 1 s per change. These calls emit their C7 events
  right after the response:
  - reorder: `card.state`
  - draft-gate: `gate.state` and `draft.timer`
  - approval: `gate.state`
  - confirmations: `confirmation.resolved`
  - blocker decision: `blocker.decided`, plus `gate.state` when the approval gate opens
  - channel registration and discover: `insight.job` running, then done
- **Fake-only rules.**
  - `POST /videos` answers 404 when the basename of `source_path` starts with `missing`.
  - An owner edit may target the `rm_<n>` and `seg_<n>` ids of the fixture `edl.base`.
  - `POST /insight/channels` accepts a channel URL, an `@handle` or a `UC…` id that exists in the fake YouTube
    world.
- **CORS.** CORS is permissive (`*`) and `OPTIONS` answers 204. The app has no login, so the server reads no auth
  header.

## SSE

`GET /events?video_id=<id>` streams events with `id: <seq>`, `event: <type>` and `data: <SseEvent JSON>`. `seq` is
monotonic across the whole server. A reconnect sends `Last-Event-ID` (or `?last_event_id=`), and the server replays
the log after that id. With `video_id` set, only that video's events are sent; insight events carry `video_id: null`
and are sent only to unfiltered streams. Every event is validated against `SseEvent` before it is sent.

Events also update the state. A replayed `blocker.created` adds an open blocker to the board and the approval
bundle, so its decision buttons work. `machine_check` blockers lock approval and refuse a decision with 409.
`card.state` and `gate.state` move the card or gate, `confirmation.created` adds a pending confirmation, and
`draft.timer` updates `remaining_ms`.

## Control routes (tests only)

| Route | Effect |
| --- | --- |
| `POST /__fake/reset` | restore the initial world (or supplied `world` scenario), clear event/request logs, close streams |
| `POST /__fake/replay/:name?speed=1` | replay `contracts/fixtures/server/sse/<name>.json` (`speed=0` means no delays); answers `{events}` |
| `POST /__fake/emit` | emit one event or an array (without `seq`); invalid events answer 400 |
| `GET /__fake/events` | the event log |
| `GET /__fake/scripts` | script names |
| `GET /__fake/requests` | write requests as `{method, path, body}` rows |

## World (`contracts/fixtures/server/world.json`)

The world is built by `pnpm --filter @studio/fake-server fixtures:world` from one stub pipeline run, so card
outputs, candidates and the approval bundle carry real fixture sha256s.
The generator exclusively owns `/tmp/studio-fixture-run` while running, shared with `fixtures:roles`; do not run
both generators concurrently. The fixed root keeps hashes of absolute-path-bearing EDL files reproducible.

| Video | State |
| --- | --- |
| `vid_01JW0B00000000000000000000` | awaiting approval; locked by a pending privacy blocker and a pending credential blocker; approval opens after both are decided "yes" |
| `vid_01JW0B00000000000000000001` | at the draft gate (counting); review done, render blocked; no bundle (`GET …/approval` answers 409) |
| `vid_01JW0B00000000000000000002` | awaiting approval; locked by a `machine_check` blocker |

Insight data: Alpha and Beta are registered, with scored outliers. There are three discovery suggestions: two
featured and one from search. The owner's four videos have CTR and retention data and diagnosis findings. One of
them has 640 impressions, which is the "insufficient data" case.

SSE scripts:

| Script | Contents |
| --- | --- |
| `blocker-created` | AC27: a policy blocker the owner can decide, plus a `machine_check` blocker |
| `card-progress` | the render card runs on V2, with a log line, usage and a budget alarm |
| `draft-timer` | the V2 timer ticks, is held and is released |
| `confirmation` | a new auto-dub confirmation is created and the delete_reupload confirmation is declined |
| `publish` | approval, then publish actions |
| `insight-job` | a channel collection job |
| `all-events` | one event of each of the 12 types |
