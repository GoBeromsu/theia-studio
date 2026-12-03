# 005 c9-render-source

- Requested by: WS3
- Contract(s): C9 `contracts/schemas/tools/render.in.schema.json` (C2 `edl-resolved.schema.json` for context)
- Affected workstreams: WS3, WS4a, W0b
- Provisional contract settled: none

## Reason

`render` cannot find the video it has to cut.

- `edl-resolved/1` gives `segments[]` and `cold_open` as source times (`src_in_ms`, `src_out_ms`) on the original recording.
- It gives the audio as a file (`audio.master`, a `FileRef`) and overlay assets as files.
- It never gives the source recording's path. `fragments` holds only sha256 values.
- `render.in/1` has `out_dir`, `edl_resolved`, `mode` and `output`, with `additionalProperties: false`.

So neither file names the video frames that `assemble` (proxy) and `render` (final) must encode. Plan C2 says `render` reads only `edl-resolved`, and the recording is the external role `source.recording` (C11). WS4a's `assemble` and `render` cards receive that role, so the card knows the path. The tool input just has no field for it.

## Proposed change

Add one required field to `render.in.schema.json`:

```json
"source": {
  "type": "string",
  "minLength": 1,
  "description": "source.recording: absolute path or path relative to the tool's working directory."
}
```

- `required` becomes `["schema", "out_dir", "edl_resolved", "source", "mode", "output"]`.
- `schema` stays `tool.render.in/1`, because nothing has shipped against it yet.
- `edl-resolved/1` is unchanged. The source's identity is already pinned through `fragments.edl_base`, and `edl-base/1` holds `source.sha256`.

## Compatibility

There are no shims.

- **WS3:** `tools/media` already validates `render` input against the contract schema plus exactly this field, and only while the contract lacks it (`tools/media/src/studio_media/schemas.py`, `_PENDING_PATCHES`). After W0a applies 005, WS3 deletes that patch.
- **WS4a:** `assemble` and `render` pass the `source.recording` path as `source`.
- **W0b:** fixture `render` inputs gain `source`.

## Status

Accepted. Applied in `7c492c7` (`render.in` requires `source`), cards pass the absolute recording path in `e96930e`, and render's stale docstring was fixed there too.

- Orchestrator decision: tools get absolute blob paths.
- Notified: WS3, WS4a, W0b.
