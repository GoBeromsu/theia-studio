# Thumbnail quality (candidates route and `thumbnail_candidates` tool)

Files: `thumbnail.ts` (maker, sampling, scoring, picking), `thumbnail-face.ts` (Apple Vision face finder), `thumbnail-compose.ts` (pure geometry).
Publishing to YouTube stays in `thumbnail-publish.ts` and is untouched. Everything here is local, offline and free.

## How a candidate is made
1. Sample the edited timeline once a second (never within 300 ms of a cut) and score each frame without a model: sharpness, exposure, colour, a skin-colour proxy (unchanged, see the header of `thumbnail.ts`).
2. The best 10 x count frames get a face check. `thumbnail-face.ts` compiles a 60-line Swift tool once with the system `swiftc` into `<root>/thumbnail-tools/` and calls Vision `VNDetectFaceLandmarksRequest`: face box, yaw, eye outlines. It reads the frame upright first; with no confident face it also tries the picture turned 90/180/270 degrees and maps the box back to the original pixels. No `swiftc` (not macOS) or a failed build means "face unknown": the frame is then composed so that nothing can be covered.
3. A frame with exactly one confident face (score 0.6+, no second face above 45 % of its area, box inside the picture) is lifted: score = 0.7 x plain + 30 x face part. The face part rewards confidence, a face 28-70 % of the frame high, open eyes (eye outline height/width at least 0.3; blinking frames keep 20 %), and a box that does not touch the side edges.
4. Head to protect = Vision's box plus hair above (0.4 of the face height), the ears (0.15 of the width each side, up to 0.6 more on the side a turned head shows its ear, from yaw) and the chin plus 0.1. Placement never uses a "faces sit on the left" rule: each concept measures the free width.
5. Three concepts, each picked from the best frame that really carries it, at least 20 s apart: `scene` (head on one side, title on the other over a scrim that fades out before the head), `split` (close crop of the head in one half, title on a flat dark panel in the other), `band` (head above a flat title band; strip of the frame, or full frame with the band over the chest). A centred, large face (the usual selfie vlog frame) usually cannot carry `scene`; it declines instead of covering the face. When fewer than three face-aware concepts fit, the rest keep the whole frame visible: `band`/`panel`/`top` (frame scaled into the picture area, title on its own band or panel).
6. Guards: the title must reach 72 px (10 px per em on a 143 px phone card), stay inside its zone, clear the head by 12 px and stay out of the bottom-right duration-stamp corner (`checkPlan`). A plan that fails any of them is skipped; `makeThumbnail` refuses to draw one.

## Public sources read (2026-12-03, GitHub pages and API; no code installed or run)
| Repo | Kind | Stars | Licence | Last push | Used |
|---|---|---|---|---|---|
| [sergebulaev/youtube-skills](https://github.com/sergebulaev/youtube-skills) `references/thumbnail-principles.md`, `skills/yt-thumbnail-brief` | dedicated thumbnail brief skill inside a YouTube pack | 111 | MIT | 2026-12-02 | one focal point, face close crop, opposite-side text, 3-4 heavy words, 120 px test, 2-3 concepts that differ in one big thing |
| [AgriciDaniel/claude-youtube](https://github.com/AgriciDaniel/claude-youtube) `references/thumbnail-ctr-guide.md`, `sub-skills/thumbnail.md` | YouTube skill pack with thumbnail guide | 931 | MIT | 2026-04-10 | 1280x720 minimum, 2 MB, 30-40 % negative space, 5 words max, mobile-first, never repeat the title in the thumbnail |
| [oil-oil/oil-cover](https://github.com/oil-oil/oil-cover) `references/cover-rules.md` | dedicated cover skill for video frames (uses an image model, not copied) | 334 | NOASSERTION | 2026-11-25 | the "one-glance subject" idea, huge two-line title with a fixed grid, check the phone-size result; its generative and portrait compositing parts were NOT used |
| [Jakeschincariol/youtube-agent-skill](https://github.com/Jakeschincariol/youtube-agent-skill) | popular multi-skill pack (`/yt-package` lints title + thumbnail text as a pair) | 8,527 (API, 2026-12-03; created and last pushed 2026-09-16, so the count is unusual for its age and was not treated as quality evidence) | MIT | 2026-09-16 | title/thumbnail should not say the same thing twice (copy rule only) |
| [remotion-dev/remotion](https://github.com/remotion-dev/remotion) | popular video-as-code toolkit (not a thumbnail skill) | not measured (page fetched, count not read) | company licence for some uses | n/a | nothing copied; its licence and Node/Chromium stack do not fit this offline FFmpeg path |

Star counts were read from the GitHub search API on 2026-12-03 (unauthenticated, rate limited afterwards, so the Remotion count and the Jake tree listing were not obtained). Stars say popularity, not thumbnail quality; the dedicated skills above are small, and the 8.5k pack has no thumbnail renderer in the part that was read. Face detection, geometry, margins and the picker are written here; no external code or prompt text was copied. Principles from these sources are restated in our own words, and their CTR percentages were not used as design inputs (they are vendor claims).

## Not done / limits
- Vision's box covers the face only; hair and ears come from the margins above. A hat or a raised hand beside the head is not protected (a hand next to the face stays on the picture).
- Eye openness and "emotion" are a landmark ratio, not an expression model. The pick can still be a plain face.
- Concept choice for a big centred face is limited by geometry: split and band are common, scene needs a smaller face.
- Face detection results are not cached; a 24-minute project spends about 40 s per candidates call.

### Real-face checks without shipping a portrait

Synthetic layout and no-face tests run normally. On a Mac with Vision and `swiftc`, set `CUTROOM_TEST_FACE_IMAGE` to an **absolute local path** to a test image you have permission to use (one upright, clearly visible close-up face). The rotation and end-to-end face tests read it without sending it anywhere; without it those two tests are intentionally skipped. Do not commit a source frame.
