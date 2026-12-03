// listing (C11, WS5b; no worker call). Applies the meta.title and thumbnail.pick selections and, through
// ctx.publishing only (C8), writes title, description, tags (never the sx- marker, C5), localizations, the primary
// thumbnail and the caption tracks while the upload is private. Writes yt-listing/1 (change 006): the
// bundle-digest-input the approval covers (incl. studio_plan), final_video and the A/B/C thumbnails, A being the
// selected one; publish sends B/C to Studio test and compare. Machine checks read every field back from YouTube.
import { join } from "node:path";
import type { CardRunner, LanguageTag, Listing, Sha256, StudioPlanFile, YtListingFile, YtVideoIdFile } from "@studio/contracts";
import { sha256Hex } from "@studio/contracts/canonical";
import { readFile } from "node:fs/promises";
import { CardRun, machineChecks, outputJson, publishingOf, row } from "../upload/kit.ts";

export type { YtListingFile } from "@studio/contracts";

interface CandidatesFile {
  slots: { slot: string; candidates: { candidate_id: string; label: string; preview: { path: string; sha256: Sha256 } }[] }[];
  payload: unknown;
}

interface MetaPayload {
  description: string;
  tags: string[];
  default_title: string;
}

interface CaptionTracks {
  tracks: { language: LanguageTag; name: string; file: { path: string; sha256: Sha256 } }[];
}

const SLOTS = ["a", "b", "c"] as const;

const runner: CardRunner = {
  async run(ctx) {
    const s = new CardRun(ctx);
    const publishing = publishingOf(ctx);
    const { youtube_video_id: id, final_video } = await s.inputJson<YtVideoIdFile>("yt.video_id");
    const { plan } = await s.inputJson<StudioPlanFile>("meta.studio_plan");
    const meta = await s.inputJson<CandidatesFile>("meta.candidates");
    const payload = meta.payload as MetaPayload;
    const localizations = (await s.inputJson<{ localizations: Listing["localizations"] }>("meta.localizations")).localizations;
    const thumbs = await s.inputJson<CandidatesFile>("thumb.candidates");
    const tracks = await s.inputJson<CaptionTracks>("captions.tracks");

    const titleSlot = meta.slots.find((x) => x.slot === "meta.title") ?? meta.slots[0];
    if (!titleSlot) throw new Error("listing: meta.candidates has no meta.title slot");
    const titleSel = ctx.selections.find((sel) => sel.slot === "meta.title");
    if (titleSel && titleSel.value === null) throw new Error("listing: meta.title cannot be excluded");
    // No selection: the owner default (an earlier approved video's pick, AC26) when it names a candidate here.
    const isTitle = (id: unknown) => typeof id === "string" && titleSlot.candidates.some((c) => c.candidate_id === id);
    const titleId = titleSel?.value ?? (isTitle(ctx.ownerDefaults["meta.title"]?.value) ? s.takeDefault("meta.title", payload.default_title, "") : payload.default_title);
    if (!titleSel && !isTitle(ctx.ownerDefaults["meta.title"]?.value)) s.defaults.push({ key: "meta.title", value: titleId, reason: "no meta.title selection; metadata default title" });
    const title = titleSlot.candidates.find((c) => c.candidate_id === titleId);
    if (!title) throw new Error(`listing: meta.title ${titleId} is not a candidate`);

    const thumbSlot = thumbs.slots.find((x) => x.slot === "thumbnail.pick") ?? thumbs.slots[0];
    if (!thumbSlot || thumbSlot.candidates.length === 0) throw new Error("listing: thumb.candidates has no thumbnail candidate");
    const thumbSel = ctx.selections.find((sel) => sel.slot === "thumbnail.pick");
    if (thumbSel && thumbSel.value === null) throw new Error("listing: thumbnail.pick cannot be excluded; the approval bundle requires a primary thumbnail");
    const isThumb = (id: unknown) => typeof id === "string" && thumbSlot.candidates.some((c) => c.candidate_id === id);
    const thumbId = thumbSel ? thumbSel.value : isThumb(ctx.ownerDefaults["thumbnail.pick"]?.value) ? s.takeDefault("thumbnail.pick", thumbSlot.candidates[0]!.candidate_id, "") : thumbSlot.candidates[0]!.candidate_id;
    if (!thumbSel && !isThumb(ctx.ownerDefaults["thumbnail.pick"]?.value)) s.defaults.push({ key: "thumbnail.pick", value: thumbId, reason: "no thumbnail.pick selection; first candidate" });
    const thumb = thumbSlot.candidates.find((c) => c.candidate_id === thumbId);
    if (!thumb) throw new Error(`listing: thumbnail.pick ${String(thumbId)} is not a candidate`);
    for (const c of thumbSlot.candidates) {
      const got = sha256Hex(await readFile(join(ctx.dataDir, c.preview.path)));
      if (got !== c.preview.sha256) throw new Error(`listing: thumbnail ${c.candidate_id} at ${c.preview.path} does not match its sha256`);
    }

    const listing: Listing = { title: title.label, description: payload.description, tags: payload.tags.filter((t) => !t.startsWith("sx-")), localizations };
    await publishing.write.updateListing(id, listing);
    await publishing.write.setThumbnail(id, join(ctx.dataDir, thumb.preview.path));
    for (const track of tracks.tracks) await publishing.write.upsertCaptionTrack(id, { language: track.language, name: track.name, file: join(ctx.dataDir, track.file.path) });

    const ordered = [thumb, ...thumbSlot.candidates.filter((c) => c !== thumb)].slice(0, SLOTS.length);
    const slotted = ordered.map((candidate, i) => ({ slot: SLOTS[i]!, path: candidate.preview.path, sha256: candidate.preview.sha256 }));
    const file: YtListingFile = {
      schema: "yt-listing/1",
      youtube_video_id: id,
      final_video,
      thumbnails: [slotted[0]!, ...slotted.slice(1)],
      digest_input: {
        schema: "bundle-digest-input/1",
        video_id: ctx.videoId,
        final_video_sha256: final_video.sha256,
        title: listing.title,
        description: listing.description,
        tags: listing.tags,
        thumbnails: { a: slotted[0]!.sha256, b: slotted[1]?.sha256 ?? null, c: slotted[2]?.sha256 ?? null },
        translated_thumbnails: [],
        localizations: Object.entries(localizations).map(([language, value]) => ({ language, ...value })),
        caption_tracks: tracks.tracks.map((t) => ({ language: t.language, name: t.name, sha256: t.file.sha256 })),
        // change 006: the shorts card adds its files to the bundle; listing leaves the list empty.
        shorts: [],
        studio_plan: plan,
      },
    };
    await s.emitJson("yt.listing", "yt-listing.json", file);
    return s.finish();
  },
  async machineChecks(ctx, out) {
    return machineChecks(ctx, out, async () => {
      const file = await outputJson<YtListingFile>(ctx, out, "yt.listing");
      const d = file.digest_input;
      const read = publishingOf(ctx).read;
      const [video] = await read.getVideos([file.youtube_video_id]);
      const captions = await read.listCaptionTracks(file.youtube_video_id);
      const locs = video?.localizations ?? {};
      // YouTube reads tags back sorted, so compare them without order.
      const sorted = (tags: string[] | undefined) => (tags ? [...tags].sort() : null);
      const sameTags = JSON.stringify(sorted(video?.tags.filter((t) => !t.startsWith("sx-")))) === JSON.stringify(sorted(d.tags));
      return [
        row("listing.exists", video?.id === file.youtube_video_id, "blocker", video ? `readback found ${video.id} (${video.privacyStatus})` : `${file.youtube_video_id} not found`, "yt-listing#/youtube_video_id"),
        row("listing.title", video?.title === d.title, "blocker", `readback title "${video?.title ?? ""}"`, "yt-listing#/digest_input/title"),
        row("listing.description", video?.description === d.description, "major", "readback description equals digest_input.description", "yt-listing#/digest_input/description"),
        row("listing.tags", sameTags, "major", `readback tags ${JSON.stringify(video?.tags ?? [])} (marker excluded)`, "yt-listing#/digest_input/tags"),
        row("listing.no_marker_in_listing", !d.tags.some((t) => t.startsWith("sx-")), "major", "the sx- marker tag is not part of the listing tags", "yt-listing#/digest_input/tags"),
        row(
          "listing.localizations",
          d.localizations.every((l) => locs[l.language]?.title === l.title && locs[l.language]?.description === l.description),
          "major",
          `${Object.keys(locs).length} localizations read back for ${d.localizations.map((l) => l.language).join(", ") || "none"}`,
          "yt-listing#/digest_input/localizations",
        ),
        row("listing.captions", d.caption_tracks.every((t) => captions.some((c) => c.language === t.language)), "major", `${captions.length} caption tracks on YouTube`, "yt-listing#/digest_input/caption_tracks"),
        row("listing.thumbnail", file.thumbnails[0]?.sha256 === d.thumbnails.a, "blocker", "thumbnail A is the selected primary thumbnail", "yt-listing#/thumbnails/0"),
      ];
    });
  },
};

export default runner;
