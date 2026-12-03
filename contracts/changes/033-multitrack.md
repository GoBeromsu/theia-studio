# 033 · Multi-track timeline (V2..V4, A2/A3, track switches)

- Requested by: Theia multi-track (owner: "several videos should go in and be handled")
- Contract(s): `contracts/editor.ts`, `contracts/editor-commands.ts`
- Affected workstreams: RENDER-AV (overlay lanes, track switches), UI-TIMELINE (track headers), AGENTS (place_clips, list_tracks)

## What changed

All additions are optional and omitted at their default, so every existing project validates, loads and renders exactly as before (`renderedProject(p) === p` when `tracks` is absent).

| Property | Shape | Absent means |
|---|---|---|
| `overlays[].lane` | `2 \| 3 \| 4` (V2, V3, V4; a higher track draws on top) | (required, as before) |
| `overlays[].fit` | `'contain' \| 'cover'`: full frame, centred; x/y/scale ignored | the free x/y/scale box (picture-in-picture) |
| `music[].lane` | `2 \| 3` (A2, A3); clips may overlap across tracks, never within one | A2 |
| `tracks` | `{ [V1..V4]: { hidden?, locked? }, [A1..A3]: { muted?, solo?, locked? } }`, only `true` stored | all visible, unlocked, unmuted |

The model keeps the name `overlays` for upper-track video clips. V1 stays the magnetic storyline (ripple); upper tracks and A2/A3 sit at fixed sequence time and never ripple. The sequence length is still the length of V1; anything on an upper track past it is clipped as before.

## Commands

- `add_overlay.lane` and `set_overlay.lane` accept 4. `add_overlay.fit` (contain|cover) places the clip full frame (x 0.5, y 0.5, scale 1 stored; giving x/y/scale with fit is `conflicting_fields`). `set_overlay.fit` takes contain|cover|none; a box field without fit turns full frame off.
- `add_music.lane` / `set_music.lane` (2|3).
- New `split_overlay {overlay_id, at_ms}` (tail id `<id>_c<sourceMs>`), `duplicate_overlay {overlay_id, start_ms?, lane?}` (id `<id>_d<index>`, default right after on the same track), `set_track {track, hidden?, locked?, muted?, solo?}` (patch; hidden only for V tracks, muted/solo only for A tracks).
- New error code `track_locked`: any command that would change a clip on a locked track (V1: the cut/colour/framing ops; A1: set_audio, set_audio_fx; V2..V4 and A2/A3: the overlay and music ops, including moving INTO a locked track) fails; `set_track` itself is never refused.

## Render rule (`renderedProject`)

Hidden video tracks (picture and their own sound) and muted audio tracks are left out; a muted A1 mutes every V1 clip's own sound; a hidden V1 is drawn black under the upper tracks. Solo is preview-only and ignored by the export.
