# 032 · Caption typography: word-pop, frost, word timing, font chain, table measurer

- Requested by: Cutroom stage 4, owner TYPE (WAVE 2 addendum: the owner's caption taste)
- Contract(s): `contracts/editor-captions.ts`
- Affected workstreams: TYPE (exporter + CaptionLayer), UI-SHELL4 (new-project default, font picker), UI-INSPECT4 (preset list), SHORTS3 (templates may use the new presets), STORE (preset seeds pick them up)

## What changed

All additions; nothing stored changes shape. `EditorCaptionStyle` and its validator are untouched.

- Two presets appended to `CAPTION_PRESETS` (now ten): `word-pop` (reference B: bold white 5.2 %, black outline 5 px at 1080, no box, original over translation at the same size, crimson box behind the word being said) and `frost` (reference A: small medium-weight text in a left-anchored rounded translucent box). `CAPTION_NEW_PROJECT_PRESET = 'word-pop'` is what a NEW project should start with; `CAPTION_HIGHLIGHT = '#b3243f'`.
- `ResolvedCaptionStyle` gained preset-level fields: `highlight`, `tracking` (em), `lineHeight`, `padX`, `padY`, `radius` (em), `secondScale`, `portraitScale`, `align`. `weight` may be 600. The first eight presets carry the old constants (0, 1.25, 0.4, 0.2, 0.15, 0.75, 1, centre), so their layouts are identical; `editor-caption-words.test.ts` pins that.
- `layoutCaption` reads those fields: the font size and the stroke are multiplied by `portraitScale` on portrait frames, a line is `tracking * px` wider per character, `align: 'left'` starts the block at the left edge of the safe area.
- A preset's soft limit may be up to 60 characters (`word-pop`: one long line); a style override stays 12..42.
- Word highlight: `estimateWordTimes(text, startMs, endMs)` (proportional to character counts, at least `WORD_MIN_MS` = 120 ms per word when the span allows, whole ms, contiguous), `captionWords(layout, measure)` (box per word of the first language: x padding round(0.14 em), height round(1.16 em) centred on the line, radius round(0.1 em)), `captionWordTimes(words, startMs, endMs)`, `captionTextWidth`, `captionBaseline(line, { ascent, descent })`. Word times are an estimate: UI copy must say 추정.
- Fonts: `CaptionFontInfo { id, familyId, family, weight }`, `fontChain(fonts, fontId, weight)` (exact file id, else the family's nearest weight, then `CAPTION_FALLBACK_FAMILIES` = pretendard, ibm-plex-sans-kr), `CaptionFontMetrics { unitsPerEm, ascent, descent, advances }`, `tableWidth(text, chain, px)` (summed advances, per-character fallback through the chain; a character no font has counts 1 em when wide, else 0.6 em), `fontRuns`, `fontIndexFor`. A style's `font` may be a family id (`inter`) or a file id (`inter-700`, an uploaded font's id); `'default'` is Pretendard.

## Compatibility

- Version stays 1. Stored projects are unaffected: no stored field changed, and `validCaptionStyle` accepts the two new preset ids only in addition to the old ones.
- Where new projects start: the web's `emptyProject()` (apps/web/src/editor/model.ts: first run and 새로 만들기) stores `captionStyle: { preset: 'word-pop' }`. The packaged 예제 (`sampleProject`) and every saved project without `captionStyle` keep the legacy look; nothing rewrites them. Server-made shorts take their template's preset.
- A project that stores `{ preset: 'word-pop' }` or `'frost'` cannot be opened by a build older than this change (unknown preset id is rejected by its validator).
- `CAPTION_PRESET_IDS` has ten entries: code that pinned eight must be updated (`contracts/tests/editor-captions.test.ts` was).

## Tests

`contracts/tests/editor-caption-words.test.ts` (11): word timing table, minimum and invariants over 400 random inputs; the two presets' numbers; frozen numbers of an old preset; word boxes; font chain; table measurer and runs.

## Status

Applied.
