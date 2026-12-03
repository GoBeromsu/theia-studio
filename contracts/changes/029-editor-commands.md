# 029 · Editor commands, clip audio, markers and loudness

- Requested by: Cutroom tool set (wave 1)
- Contract(s): `contracts/editor.ts`, new `contracts/editor-audio.ts`, `contracts/editor-edit.ts`, `contracts/editor-range.ts`, `contracts/editor-commands.ts`
- Affected workstreams: Cutroom web editor, server render/tools/agents

## What changed

Saved project JSON gains four optional properties. A reader that ignores them still sees a valid version-1 project.

| Property | Shape | Absent means |
|---|---|---|
| `clips[].audio` | `{ gainDb?, muted?, fadeInMs?, fadeOutMs? }`: gain -60..12 dB in 0.5 steps; fades are integer ms from the clip's own edges, each at most min(10000, clip length), together at most the clip length; no other keys | untouched audio |
| `markers` | up to 200 of `{ id, clipId, atMs, label }`: `atMs` is original media time with `clip.inMs <= atMs < clip.outMs`; label is 0..80 characters on one line | no markers |
| `loudness` | `{ targetLufs: -14 \| -16 \| -23 }` | no normalisation at export |

Writers omit a property at its default: `withAudio` drops an all-default `audio`, `withMarkers` drops an empty list, `set_sequence` with `loudness_lufs: null` drops `loudness`. An existing key keeps its position, so an unchanged project serialises to the same bytes.

`contracts/editor-audio.ts` holds the audio maths for both the preview and the export: `gainLinear`, `fadeGainAt`, `clipGainAt`, and `audioFilters`, which emits `volume=<n>dB` and linear `afade` filters at exact 48 kHz sample positions (`volume=0` for a muted clip). `clipPiece` is the single rule for what a piece of a clip inherits: framing, gain and mute go to every piece, the fade-in stays with the piece that owns the original start, the fade-out with the piece that owns the original end, and surviving fades are clamped to the new length.

`contracts/editor-edit.ts` now holds the pure edit functions that lived in `apps/web/src/editor/model.ts` (`clipStart`, `splitAt`, `trimClip`, `removeClip`, `moveClip`, `captionBounds`) plus `duplicateClip` and `withMarkers`. `contracts/editor-range.ts` holds what was `apps/web/src/editor/rangeCut.ts`. The two web files re-export them under the same names. `splitAt` takes an id source; the web wrapper passes random ids as before.

Markers follow their footage like captions: a split or range cut moves a marker to the piece that still contains its source time, and a trim, range cut or clip deletion drops a marker whose time was removed. The server's `keepRanges` and `applyDirectorPlan` apply the same rules, and `idsFor` avoids marker ids.

`contracts/editor-commands.ts` is the one edit vocabulary: 18 commands in five domains (cut, audio, caption, motion, project). `COMMANDS` gives each a Korean title, an agent-facing description, a strict JSON Schema and an example. `applyCommands(project, commands, ctx)` validates and applies a batch of up to 200 commands, all or nothing, without mutating its input. The same input gives the same output, ids included: a split tail is `<id>_c<sourceMs>`, a duplicate `<id>_d<index>`, a new item `<kind>_n<index>`, with `_2`, `_3`... on collision. A bad command returns one `{ index, op, code, path, hint }`; `COMMAND_ERROR_CODES` lists the 30 codes. Nothing is clamped or rounded.

## Compatibility

- Version stays 1. Projects saved before this change validate unchanged, and `applyCommands(project, [], ctx)` returns them byte-identically.
- `validateEditorProjectShape` rejects malformed `audio`, `markers` or `loudness`; it did not look at these keys before.
- Existing export names and behaviour of `model.ts` and `rangeCut.ts` are unchanged for projects without the new properties; the existing web tests pass unmodified.
- The director's change report gains a marker line only when the project has markers.
- No generated files, schemas, routes or ownership rules change.

## Tests

`contracts/tests/editor-audio.test.ts`, `editor-markers.test.ts`, `editor-commands.test.ts`; `apps/server/test/editor-markers-audio-carry.test.ts`.
