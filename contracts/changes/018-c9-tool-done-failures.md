# 018 c9-tool-done-failures

- Requested by: transcribe-repetition fix (brief `docs/briefs/transcribe-repetition.md`, step 3)
- Contract(s): C9 `schemas/tool-done.schema.json` (`ToolDone`)
- Affected workstreams: WS3 (`tools/media` CLI), WS4b (`tools/motion` CLI), W0b (`packages/workers-fake` fixture tools), WS4a (`cards/preflight/ws4a-kit.ts`)
- Provisional contract settled: none

## Reason

The first real IC3 run stopped at the cut card with the row `transcribe (transcribe) exited 2: its own check failed`. The owner could not see which check failed. The tool prints its failed check lines to stderr, but the engine's tool caller (`packages/engine/src/media-tools.ts`) returns only the exit code and the output for exit 2, and a run reused from its `.done` marker has no stderr at all. The marker is the one place both paths share.

## Proposed change

`tool-done/1` gains a required `failures: string[]`: the tool's failed machine-check lines in the order it found them, empty for exit 0 and at least one line for exit 2. The tool still prints them to stderr.

- `tools/media` CLI writes `result.failures` into the marker.
- `tools/motion` CLI writes its render failures into the marker (`MotionDone.failures`).
- `packages/workers-fake` fixture tools write the failures of the fixture result; the exit code follows from them.
- `cards/preflight/ws4a-kit.ts` reads the marker after an exit 2 and puts the lines in the row detail: the first 5, then `and N more`. `measureLoudness` does the same. Path scrubbing of reports (IC3 runner) is unchanged.

The engine already keeps unknown marker fields when it adds `inputs` (`{ ...done, inputs }`), so `packages/engine` is unchanged.

## Compatibility

A marker without `failures` no longer validates. Markers are per-run files in the data dir; old ones are written again when their tool runs again. No shim.

## Status

Applied with this change: schema, `pnpm gen`, the three writers above and the kit. `pnpm gen && pnpm test` and `pnpm -r build` exit 0.
