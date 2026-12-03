# contracts/fixtures (W0b)

These are fixed inputs for the card suites, the fakes and the fake server. All JSON files are in C1 canonical form
(sorted keys).

| Path | Contents | Built by |
| --- | --- | --- |
| `recording-60s.json` | Manifest of the 60 s recording (`fixture-recording/1`: path under the git-ignored `media/`, sha256, bytes, duration, how to recreate it with spike S2). The media file itself is not committed. | base |
| `order-settings.json` | C2 `OrderSettings` used by the card tests | base |
| `tools/<name>.out.json` | Fixed C9 tool results for `STUDIO_TOOLS=fixture`. The transcript is synthetic: 8 sentences, one filler. | base |
| `workers/responses/*.json` | C3 `WorkerRunResult` answers: work per card in its work schema (plus noted re-order answers and review findings), verify pass/fail/mismatch, rate-limited (change 001 shape; `rate-limited-default-wait.json` is hand-written) | base |
| `workers/scripts/*.json` | `fake-worker-script/1` call sequences for the fake adapter (`ic1.json` is hand-written) | base |
| `youtube/state.json` | `fake-youtube-state/1`: the owner's channel with Analytics, the reference channels Alpha and Beta, channels featured by them (channelSections) and one found only by search | base |
| `roles/` | Every role of one pipeline run of the 16 cards (`roles/index.json`: role to path and sha256). The card tests stage their inputs from it. | roles |
| `server/world.json`, `server/sse/*.json` | Fake server state and scripted SSE sequences | world |

Builders (see `packages/workers-fake/README.md`):

- base: `pnpm --filter @studio/workers-fake fixtures:base`
- roles: `pnpm --filter @studio/workers-fake fixtures:roles`
- world: `pnpm --filter @studio/fake-server fixtures:world`

All ids are fake. Nothing here comes from or goes to a real YouTube account.
