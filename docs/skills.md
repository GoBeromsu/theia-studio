# Skills

A **skill** is a named recipe: a fixed sequence of calls to the registered editing tools (`docs/cutroom-tools.md`), run by the
server and recorded step by step. A skill has no processing of its own. Everything it does is a tool call that you could make
yourself through REST, MCP or `pnpm theia call`, in the same order, with the same result.

Rules every skill follows:

- **Only tool calls.** `skills.ts` calls `ctx.call(step, args)`, which goes through `toolset.call` (schema check, `ToolError`).
- **A new draft, always.** An editing skill starts with `create_draft` and edits that draft. The project you started it on is
  never written (tests compare its file byte for byte). Read-only skills (`review`, `audio-check`) make no draft.
- **Local and deterministic.** No skill calls a model, uploads anything, renders, or touches publishing. Captions use the
  local speech recogniser already wired into the editor and are skipped, with the reason, when no model is on this Mac.
- **A failed step stops the run** as `failed`, and the draft and the finished steps are kept. A skipped step says why.
- **One run per project at a time.** The last 50 runs are kept in memory (they do not survive a server restart; drafts do).

## The skills

| id | slash | steps (tools, in order) | makes |
|-|-|-|-|
| `auto-edit` | `/자동편집` `/auto` | `create_draft` → `analyze_audio_quality` → `plan_silence_cut` → `apply_commands` → `plan_captions` → `apply_commands` → `get_project` → `apply_commands` (loudness -14 LUFS, limiter -1 dB, only when unset) → `plan_glossary_graphics` (`refine_faces`) → `apply_commands` → `plan_graphic_placement` (skipped without a face detector) → `apply_commands` → `review_edit` | a draft |
| `silence` | `/무음` `/silence` | `create_draft` → `plan_silence_cut` → `apply_commands` | a draft |
| `captions` | `/자막` `/captions` | `create_draft` → `plan_captions` → `apply_commands` | a draft |
| `loudness` | `/음량` `/loudness` | `create_draft` → `get_project` → `apply_commands` (sets -14 LUFS and -1 dB unless already exactly that) | a draft |
| `glossary` | `/용어` `/glossary` | `create_draft` → `plan_glossary_graphics` → `apply_commands` | a draft |
| `motion` | `/모션` `/motion` | `create_draft` → `plan_graphic_placement` → `apply_commands` (`set_graphic`) → `review_edit` | a draft |
| `review` | `/검수` `/review` | `review_edit` | nothing (read-only) |
| `shorts` | `/쇼츠` `/shorts` | `recommend_shorts` → (`create_short` only with `pick`) | recommendations shown in the Shorts tab; one draft only when `pick` is given |
| `thumbnails` | `/썸네일` `/thumbnails` | `recommend_thumbnails` | three typed recommendations shown in the Thumbnails tab (never uploaded) |
| `audio-check` | `/소리점검` `/audio` | `analyze_audio_quality` → `compare_audio` (source vs the previous export, when one exists) | nothing (read-only) |
| `arrange` | `/배치` `/arrange` | `list_media` → `create_draft` → `place_clips` → `apply_commands` | a draft with the media on V1 (appended), V2..V4 (full frame, no ripple) or A2/A3, in the given order; args `items`, `asset_ids`+`track`, or `order` text "A then B on V2 over C" |

Arguments (all optional): `auto-edit` and `silence` take `min_silence_ms` (default 850) and `padding_ms` (default 120);
`auto-edit` and `captions` take `language` (`ko` | `en`); `shorts` takes `count` (1..3); `thumbnails` takes `title` and `count`.

## Running one

```
pnpm theia skills                               # list
pnpm theia skill auto-edit <project_id>         # prints each step as it finishes; Ctrl-C cancels
pnpm theia skill silence <project_id> '{"padding_ms":200}'
```

HTTP (header `x-studio-client: web` or `agent`; the agent identity is refused with `agents_disconnected` when the owner
switched inbound connections off). Errors are `{ error: { code, path, hint, message } }`.

| route | answer |
|-|-|
| `GET /editor/skills` | `{ skills: [{ id, slash: string[], title: {ko,en}, description: {ko,en}, local: true, read_only, steps: string[], args: JSON schema }] }` |
| `POST /editor/skills/runs` `{ skill, project_id, args? }` | `202 { id }`. `404 unknown_skill`, `404 unknown_project`, `400 invalid_arguments`, `409 skill_busy` (`run_id` of the running run). `skill` may be an id or a slash name. |
| `GET /editor/skills/runs/:id` | the run (below). `404 unknown_run` |
| `DELETE /editor/skills/runs/:id` | cancels: the running tool is aborted when it supports a signal (FFmpeg measurements, silence analysis, auto-editor), otherwise the run stops before the next step. Returns the run. |
| `GET /editor/skills/runs/latest?projectId=` | `{ run }` or `{ run: null }`; matches the source project id or the run's draft id |

```
run = { id, skill, project_id, status: running | ready | failed | cancelled, started_at, ended_at | null,
        steps: [{ n, tool, title: {ko,en}, args_summary, status: pending | running | done | skipped | failed,
                  summary: {ko,en} | null, error?: {code,hint}, ms | null }],
        draft_id?, result: { summary: {ko,en}, review?: {errors,warnings,notes}, ... } | null }
```

`result` is `null` while the run is running. Skills add their own keys to it: `shorts` (`shorts: [{project_id,title,...}]`),
`thumbnails` (`thumbnails: [{thumbnail_id,image_url,...}]`), `audio-check` (`quality`, `comparison`), `review` (`findings`).

As tools (MCP, `pnpm theia call`): `list_skills`, `run_skill {skill, project_id, args?, wait?}`, `skill_status {run_id}`.

## The tools behind them (added with skills)

- `analyze_audio_quality {project_id | asset_id, from_ms?, to_ms?}`: FFmpeg only. Integrated loudness, true peak, share of
  clipped samples, noise floor and speech level (10th / 90th percentile of 50 ms RMS), energy share above 6 kHz, stereo
  side/mid ratio, and `findings` in plain language, each with the measured value and the threshold.
- `compare_audio {a, b, offset_ms?, window_ms?}`: per-window difference (b minus a) of level and of energy above 6 kHz, with
  median / p95 / max and `flags`, for example "b has up to +10.5 dB more energy above 6 kHz than a: likely distortion".
- `enhance_audio {asset_id, wet?}`: local mlx-audio DeepFilterNet through `scripts/theia-audio.py`. Makes a NEW media item
  (picture copied, source untouched), compares it with the source and refuses to register it (`enhance_rejected`, numbers
  included) when energy above 6 kHz rose by more than 1 dB in any window. `audio_runtime_missing` with the install command
  when the runtime is not installed. No skill calls it: listen first, then use the new item yourself.
- `plan_silence_cut {project_id, min_silence_ms?, padding_ms?}`: cuts come from measured audio silence, never from
  transcript timing. Padding is kept on both sides. When captions carry measured word times, a cut that would overlap a word
  is shortened or dropped and listed in `protected_words`. Returns `ranges` (start_ms, end_ms, reason) and `commands`.
- `plan_captions {project_id, language?}`: the local speech recogniser behind the editor's auto captions; `asr_unavailable`
  with what to install when no model is present.
- `plan_cuts_external {project_id, engine: "auto-editor", margin_ms?}`: optional; only when the `auto-editor` CLI is already
  installed (`engine_missing` otherwise). Its keep ranges become `ripple_delete` commands, with the same word check.

Plans with more than 200 commands return the rest in `more_batches`; apply them in order with the revision each call returns.

## Adding a skill

1. If the work needs something no tool does yet, **add the tool first** (a module that returns `EditorTool[]`, registered
   in `tools.ts`, with a strict input schema, `readOnly` / `destructive`, JSON results and `ToolError` failures) and test it.
2. Append an entry to `SKILLS` in `apps/server/src/editor/skills.ts`: `id`, `slash`, `title` and `description` in Korean
   and English, `readOnly`, `steps` (the tool and title of every step, in order: this is what the UI shows before the run
   starts), an `args` schema, and `run(ctx)`.
3. In `run`, call the steps by index: `ctx.call(n, args, summarize)` runs step `n`; `ctx.attempt(n, args, ['code'])` turns
   the listed error codes into a skipped step; `ctx.skip(n, why)` skips one; `ctx.draft(id)` records the draft. Use the
   helpers there (`makeDraft`, `apply`) so every edit goes through `create_draft` and `apply_commands`.
4. Add the skill id to the catalogue test in `apps/server/test/editor-skills.test.ts`, and a run test if it has new logic.

A skill must not import FFmpeg helpers, the project store or anything else that does work: if `run` needs more than
`ctx`, the missing piece is a tool.
