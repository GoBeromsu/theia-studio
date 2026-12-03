# 006 bundle-source

- Requested by: WS5a
- Contract(s): C6 (`schemas/bundle-digest-input.schema.json`, `schemas/api/publishing.schema.json` ApprovalBundle), C1/C11 role file formats (`cards.json` roles `yt.listing`, `meta.candidates`, `meta.localizations`, `meta.pinned_comment`, `thumb.candidates`, `captions.tracks`, `shorts.files`, `shorts.meta`, `video.final`), C7 routes plugin options (C13 `RoutesPlugin` deps)
- Affected workstreams: WS5a, WS5b, WS4b, WS4c, WS1
- Provisional contract settled: none

## Reason

WS5a must compute the C6 bundle digest and serve the ApprovalBundle (`GET /videos/:id/approval`, AC29), but the contracts do not say where the bundle-digest-input/1 fields come from:

- Title, description, tags, localizations, thumbnails A/B/C, translated thumbnails, caption tracks, shorts files and shorts metadata live in role files written by metadata, thumbnail, captions, shorts and listing (wave 2). Only the card-output/1 envelope (path + sha256 per role) is fixed; the content of those role files is not, so WS5a cannot parse them.
- `studio_plan` (end screen, pinned comment, related video) has no producing role at all: `meta.pinned_comment` covers the comment text only, and no card outputs an end screen plan or a related video.
- `final_video.duration_ms` in the ApprovalBundle needs a probe of `video.final`; no role carries it.

WS5a therefore takes the bundle content through an injected interface (`packages/publishing/src/bundle.ts`):

```ts
interface BundleContent {
  digestInput: BundleDigestInput;          // bundle-digest-input/1
  finalVideo: ApprovalBundleFinalVideo;    // path, sha256, duration_ms
  thumbnails: ApprovalBundleThumbnailsItem[];
}
interface BundleSource { content(videoId: VideoId): Promise<BundleContent | null> } // null: no final video yet (409)
```

Everything else in the bundle (gate state, per-card machine checks and verdicts, blockers with their decision history, approval validity) WS5a reads from the C4 tables and the machine-checks/1 files itself.

A second gap of the same kind: `apps/server/src/plugins.ts` passes one `deps` object to all three routes modules, but C13 does not say what it holds. WS5a reads `deps.publishing` (the `createPublishing` result); WS1 and WS7a presumably need their own keys.

## Proposed change

1. Make the `listing` card's `yt.listing` role file carry the full bundle-digest-input/1 object (listing is the card that applies `meta.title` and `thumbnail.pick` and already depends on every metadata role), plus the final video duration and the thumbnail file paths, as a new schema `yt-listing/1`:
   `{ schema: "yt-listing/1", digest_input: BundleDigestInput, final_video: ApprovalBundleFinalVideo, thumbnails: ApprovalBundleThumbnailsItem[] }`.
   The shorts entries of `digest_input.shorts` come from `shorts.meta` + `shorts.files`; since listing does not receive those roles, either add `shorts.meta`/`shorts.files` to listing's C11 inputs or let WS5a merge them from the shorts card's role file (then fix `shorts-meta/1` too).
2. Add a producing role for `studio_plan` (end screen elements, related video) — the natural owner is `metadata` (`meta.studio_plan`) or `listing`.
3. With 1 and 2 fixed, WS5a replaces the injected `BundleSource` by a reader of those role files; until then WS1 wires a `BundleSource` (tests use a fixture source).
4. C13: name the `deps` keys: `{ publishing: Publishing }` for `@studio/publishing/routes`, and whatever WS1/WS7a need for theirs.

## Compatibility

- WS4c (metadata), WS4b (shorts), WS5b (listing) write the new role formats in wave 2.
- WS1 passes `{ publishing }` in the plugin deps and supplies a `BundleSource` until step 3.
- WS5a: `createPublishing({ bundleSource })` loses the option once the role readers exist.

## Status

Accepted. Applied in `7c492c7`: `yt-listing/1` with `digest_input`, `final_video` (`ApprovalBundleFinalVideo`) and `thumbnails` (`ApprovalBundleThumbnail`, the generated type renamed from `ApprovalBundleThumbnailsItem`); `meta.studio_plan` (`studio-plan/1`, metadata to listing); `shorts-files/1` and `shorts-meta/1`; C13 `ServerDeps` keys.

- WS5a merges the shorts entries from the shorts role files by `window_id` (`cbf16ca`), so listing's C11 inputs are unchanged.
- Notified: WS5a, WS1, W0b, WS4c, WS5b.
