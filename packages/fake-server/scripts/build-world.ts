// Regenerates the fake server's fixtures from one stub pipeline run (@studio/workers-fake/pipeline) and the fake
// YouTube world (contracts/fixtures/youtube/state.json):
//   contracts/fixtures/server/world.json   fake-server-world/1, the initial REST state
//   contracts/fixtures/server/sse/*.json   fake-sse-script/1, scripted SSE sequences for e2e tests
// Run: pnpm --filter @studio/fake-server fixtures:world. The server itself reads only these files, contracts/
// schemas, contracts/routes.json and contracts/cards.json.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cardManifest, cardSpec } from "@studio/contracts";
import type {
  ApprovalBundle,
  BlockerView,
  BundleDigestInput,
  CardBoard,
  CardName,
  CardState,
  CardView,
  ChannelSuggestion,
  CheckRow,
  Confirmation,
  DiagnosisFinding,
  EntityId,
  Folder,
  HardBlocker,
  HardBlockerScope,
  InsightChannel,
  InsightJob,
  MyVideoStats,
  Order,
  OwnerEdit,
  Pattern,
  RefVideo,
  Role,
  Selection,
  Settings,
  StyleSuggestion,
  TopicSuggestion,
  Video,
  VideoId,
  YouTubeChannelId,
  YtListingFile,
} from "@studio/contracts";
import { bundleDigest, canonicalJson, hardBlockerId } from "@studio/contracts/canonical";
import { FIXTURE_DATA_DIR, runPipeline } from "@studio/workers-fake/pipeline";
import type { FakeYouTubeState } from "@studio/youtube/fake";
import { SERVER_FIXTURES, openBlocker, type FakeServerWorld, type SseScript, type SseScriptStep } from "../src/world.ts";

const T0 = Date.parse("2026-11-14T09:00:00Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString().replace(".000Z", "Z");
const eid = (prefix: string, n: number): EntityId => `${prefix}_01JW0B${String(n).padStart(20, "0")}`;
const vid = (n: number): VideoId => `vid_01JW0B${String(n).padStart(20, "0")}`;

const V1 = vid(0); // awaiting approval, locked by two pending owner-decision blockers
const V2 = vid(1); // awaiting the draft gate (counting)
const V3 = vid(2); // awaiting approval, locked by a machine_check blocker

/** Builds world.json and the SSE scripts from a fresh stub pipeline run (deterministic). */
export async function buildWorldFixtures(): Promise<{ world: FakeServerWorld; scripts: Record<string, SseScript> }> {
  const dataDir = FIXTURE_DATA_DIR;
  try { mkdirSync(dataDir); }
  catch (error) { throw new Error(`Cannot exclusively create fixture root ${dataDir}; another fixture generator may be running`, { cause: error }); }
  let world: FakeServerWorld;
  const scripts: Record<string, SseScript> = {};
  try {
    const { outputs, checks } = await runPipeline(dataDir);
    const out = (card: CardName) => outputs[card]!;
    const roleRef = (role: Role) => {
      for (const o of Object.values(outputs)) for (const f of o!.outputs) if (f.role === role) return { ...f };
      throw new Error(`no role ${role}`);
    };
    const roleJson = <T>(role: Role): T => JSON.parse(readFileSync(join(dataDir, roleRef(role).path), "utf8")) as T;

    const settings: Settings = {
      draft_gate_timeout_ms: 7_200_000,
      concurrency_per_video: 3,
      rate_limit_wait_cap_ms: 21_600_000,
      budget: { order_alarm_calls: 30, order_cap_calls: 60, video_alarm_calls: 100 },
      shorts_count: 3,
      work_adapter: "fake",
      verify_adapter: "fake",
      data_root: "~/StudioData",
      default_order_settings: { loudness_target_lufs: -14, denoise_strength: "low", bgm: null },
      discover_daily_quota_units: 1000,
      transcribe_language: "ko",
      insight: { outlier: { sample_size: 60, bucket_bounds_days: [7, 30, 90, 365], min_bucket_size: 5, threshold: 3, shorts_max_duration_ms: 180000 }, diagnosis: { min_impressions: 1000, wait_hours: 72 }, discover: { queries_per_run: 3, enrich_max: 10 } },
      diagnosis_baselines: { ctr: 0.05, retention_30s: 0.5 },
      wrapup_note_path: null,
    };

    // ---- videos, orders, boards ----
    const ORDER = { [V1]: eid("ord", 1), [V2]: eid("ord", 2), [V3]: eid("ord", 3) } as Record<VideoId, EntityId>;
    const cards = cardManifest.cards.map((c) => c.name);
    const callsOf = (done: (c: CardName) => boolean) => cards.filter(done).reduce((n, c) => n + cardSpec(c).work_calls + (cardSpec(c).verification.llm ? 1 : 0), 0);
    const v2Done = (c: CardName) => cards.indexOf(c) <= cards.indexOf("review");
    const v13Done = (c: CardName) => c !== "publish" && c !== "wrapup";

    const blocker = (card: CardName, scope: HardBlockerScope, rule: string, role: Role, detail: string): HardBlocker => {
      const sha = roleRef(role).sha256;
      return { id: hardBlockerId(card, scope, rule, sha), scope, rule, target: { role, sha256: sha }, detail };
    };
    const blockers: FakeServerWorld["blockers"] = [
      { video_id: V1, view: { blocker: blocker("review", "privacy", "privacy.face", "proxy", "A bystander's face is visible at 00:41."), card: "review", status: "pending", decisions: [] } },
      { video_id: V1, view: { blocker: blocker("transcript", "credential", "credential.api_key", "transcript.final", "An API key is read out at 00:12."), card: "transcript", status: "pending", decisions: [] } },
      { video_id: V3, view: { blocker: blocker("render", "machine_check", "machine.loudness", "video.final", "Final loudness is -11.8 LUFS, outside -14 +/- 1."), card: "render", status: "machine_check", decisions: [] } },
    ];

    let cardN = 0;
    const board = (videoId: VideoId, done: (c: CardName) => boolean, next: CardName | null): CardBoard => {
      const views: CardView[] = cards.map((card) => {
        const state: CardState = done(card) ? "done" : card === next ? "ready" : "blocked";
        return {
          id: eid("card", ++cardN),
          video_id: videoId,
          card,
          state,
          attempt: state === "done" ? 1 : 0,
          order_id: ORDER[videoId]!,
          outputs: state === "done" ? out(card).outputs.map((o) => ({ ...o })) : [],
          open_blockers: blockers.filter((b) => b.video_id === videoId && b.view.card === card).map((b) => openBlocker(b.view)),
          usage: { calls: state === "done" ? cardSpec(card).work_calls + (cardSpec(card).verification.llm ? 1 : 0) : 0, wait_ms: 0 },
          updated_at: at(state === "done" ? 10 + cards.indexOf(card) : 0),
        };
      });
      return { cards: views, gates: [] };
    };
    const draftOpen = { state: "open" as const, started_at: at(30), deadline_at: at(150), remaining_ms: null, timeout_ms: settings.draft_gate_timeout_ms, opened_at: at(40), opened_by: "owner" as const };
    const videos: Video[] = ([
      { id: V1, title: "One recording to a finished video", status: "awaiting_approval", source: { path: "media/fixture-60s.mp4", sha256: "d792fe11b480294cb11034bbfcf8e6e49573ff24e345f861dbd2f6c0cd052ca3" }, created_at: at(0), current_order_id: ORDER[V1]!, draft_gate: draftOpen, approval_gate: "locked", calls: { order: callsOf(v13Done), video: callsOf(v13Done) } },
      { id: V2, title: null, status: "awaiting_draft", source: { path: "media/fixture-60s.mp4", sha256: "d792fe11b480294cb11034bbfcf8e6e49573ff24e345f861dbd2f6c0cd052ca3" }, created_at: at(5), current_order_id: ORDER[V2]!, draft_gate: { state: "counting", started_at: at(35), deadline_at: at(155), remaining_ms: settings.draft_gate_timeout_ms, timeout_ms: settings.draft_gate_timeout_ms, opened_at: null, opened_by: null }, approval_gate: "waiting", calls: { order: callsOf(v2Done), video: callsOf(v2Done) } },
      { id: V3, title: "One recording to a finished video (loud master)", status: "awaiting_approval", source: { path: "media/fixture-60s.mp4", sha256: "d792fe11b480294cb11034bbfcf8e6e49573ff24e345f861dbd2f6c0cd052ca3" }, created_at: at(8), current_order_id: ORDER[V3]!, draft_gate: draftOpen, approval_gate: "locked", calls: { order: callsOf(v13Done), video: callsOf(v13Done) } },
    ] satisfies Omit<Video, "transcribe_language">[]).map((v) => ({ ...v, transcribe_language: settings.transcribe_language }));
    const boards: Record<VideoId, CardBoard> = { [V1]: board(V1, v13Done, null), [V2]: board(V2, v2Done, null), [V3]: board(V3, v13Done, null) };
    const orders: Order[] = videos.map((v) => ({ id: v.current_order_id, video_id: v.id, kind: "initial", card: null, note: null, segments: null, status: "active", calls: v.calls.order, created_at: v.created_at }));

    // ---- candidates and selections ----
    interface CandidatesFile {
      card: CardName;
      slots: { slot: string; candidates: { candidate_id: string; label: string; preview: { path: string; sha256: string } }[] }[];
    }
    const files = (["captions.candidates", "motion.candidates", "thumb.candidates", "meta.candidates"] as Role[]).map((r) => roleJson<CandidatesFile>(r));
    const initialSelections: Selection[] = [
      { slot: "captions.style", value: "cs_clean" },
      { slot: "motion.seg.1", value: "mc_1_g0a" },
      { slot: "motion.seg.2", value: "mc_2_g0b" },
      { slot: "motion.seg.3", value: null },
      { slot: "thumbnail.pick", value: "th_a" },
      { slot: "meta.title", value: "title_1" },
    ];
    let candN = 0;
    const candidatesFor = (videoId: VideoId, sel: Selection[]): FakeServerWorld["candidates"] =>
      files.flatMap((f) =>
        f.slots.flatMap((s) =>
          s.candidates.map((c) => ({
            id: eid("cand", ++candN),
            card: f.card,
            slot: s.slot,
            candidate_id: c.candidate_id,
            label: c.label,
            preview_path: c.preview.path,
            sha256: c.preview.sha256,
            selected: sel.some((x) => x.slot === s.slot && x.value === c.candidate_id),
          })),
        ),
      ).map((c): FakeServerWorld["candidates"][number] => ({ ...c, video_id: videoId }));
    const selections: Record<VideoId, Selection[]> = { [V1]: initialSelections, [V2]: initialSelections.filter((s) => s.slot === "captions.style" || s.slot.startsWith("motion.")), [V3]: initialSelections };
    const candidates = videos.flatMap((v) => candidatesFor(v.id, selections[v.id]!));

    // ---- approval bundles ----
    const listing = roleJson<YtListingFile>("yt.listing");
    const thumbs = files[2]!.slots[0]!.candidates;
    const shortsMeta = roleJson<{ shorts: { window_id: string; title: string; description: string; tags: string[] }[] }>("shorts.meta");
    const shortsIds = roleJson<{ shorts: { window_id: string; file_sha256: string; youtube_video_id: string }[] }>("yt.shorts_ids");
    const pinned = roleJson<{ text: string }>("meta.pinned_comment").text;
    const finalVideo = roleRef("video.final");
    const finalRender = JSON.parse(readFileSync(join(dataDir, "cards/render/final-render.json"), "utf8")) as { duration_ms: number };
    const checkSummaries = cards.filter(v13Done).map((card) => ({ card, machine: (checks[card] ?? []) as CheckRow[], verdict: cardSpec(card).verification.llm ? ("pass" as const) : null }));
    const bundleFor = (videoId: VideoId): ApprovalBundle => {
      const digestInput: BundleDigestInput = {
        schema: "bundle-digest-input/1",
        video_id: videoId,
        final_video_sha256: finalVideo.sha256,
        title: listing.digest_input.title,
        description: listing.digest_input.description,
        tags: listing.digest_input.tags,
        thumbnails: { a: thumbs[0]!.preview.sha256, b: thumbs[1]?.preview.sha256 ?? null, c: thumbs[2]?.preview.sha256 ?? null },
        translated_thumbnails: [],
        localizations: listing.digest_input.localizations,
        caption_tracks: listing.digest_input.caption_tracks,
        shorts: shortsIds.shorts.map((s) => {
          const m = shortsMeta.shorts.find((x) => x.window_id === s.window_id)!;
          return { file_sha256: s.file_sha256, title: m.title, description: m.description, tags: m.tags };
        }),
        studio_plan: { end_screen: [{ kind: "subscribe", target: null }], pinned_comment: pinned, related_video: "mineVid0001" },
      };
      return {
        schema: "approval-bundle/1",
        video_id: videoId,
        gate: "locked",
        digest: bundleDigest(digestInput),
        digest_input: digestInput,
        final_video: { path: finalVideo.path, sha256: finalVideo.sha256, duration_ms: finalRender.duration_ms },
        title: listing.digest_input.title,
        description: listing.digest_input.description,
        tags: listing.digest_input.tags,
        thumbnails: (["a", "b", "c"] as const).flatMap((slot, i) => (thumbs[i] ? [{ slot, path: thumbs[i].preview.path, sha256: thumbs[i].preview.sha256 }] : [])),
        pinned_comment: pinned,
        checks: checkSummaries,
        blockers: blockers.filter((b) => b.video_id === videoId).map((b) => b.view as BlockerView),
        approval: null,
      };
    };
    const bundles: Record<VideoId, ApprovalBundle> = { [V1]: bundleFor(V1), [V3]: bundleFor(V3) };

    const confirmations: Confirmation[] = [
      {
        id: eid("conf", 1),
        video_id: V1,
        kind: "delete_reupload",
        status: "pending",
        order_id: null,
        detail: { summary: "The final video changed after upload: delete the private upload and its 3 shorts and upload again.", long_video: true, shorts: shortsIds.shorts.map((s) => s.youtube_video_id) },
        created_at: at(60),
        resolved_at: null,
      },
    ];
    const edl = roleJson<{ removed: { id: string }[]; segments: { id: string }[] }>("edl.base");
    const ownerEdits: OwnerEdit[] = [{ id: eid("oe", 1), video_id: V2, kind: "restore", target_id: "rm_2", note: "keep this pause, it is a beat", order_id: ORDER[V2]!, created_at: at(20) }];

    // ---- insight ----
    const yt = JSON.parse(readFileSync(new URL("../../../contracts/fixtures/youtube/state.json", import.meta.url), "utf8")) as FakeYouTubeState;
    const SNAP = at(-60);
    const NOW_MS = T0;
    const ageBucket = (published: string) => {
      const days = (NOW_MS - Date.parse(published)) / 86_400_000;
      return days <= 7 ? "d0_7" : days <= 30 ? "d8_30" : days <= 90 ? "d31_90" : "d90_plus";
    };
    let refN = 0;
    let chN = 0;
    const catalog: FakeServerWorld["insight"]["catalog"] = {};
    for (const c of yt.channels.filter((x) => x.id !== yt.mine)) {
      const channelId = eid("ch", ++chN);
      const vids = yt.videos.filter((v) => v.channelId === c.id);
      const longViews = vids.filter((v) => v.durationMs > 60_000).map((v) => v.viewCount).sort((a, b) => a - b);
      const median = longViews.length ? longViews[Math.floor(longViews.length / 2)]! : 1;
      const ref_videos: RefVideo[] = vids.map((v) => ({
        id: eid("ref", ++refN),
        channel_id: channelId,
        youtube_video_id: v.id,
        title: v.title,
        published_at: v.publishedAt,
        thumbnail_url: v.thumbnailUrl,
        views: v.viewCount,
        age_bucket: ageBucket(v.publishedAt),
        score: Math.round((v.viewCount / median) * 1000) / 1000,
        is_short: v.durationMs <= 60_000,
        snapshot_at: SNAP,
      }));
      ref_videos.sort((a, b) => b.score - a.score);
      catalog[c.id] = {
        channel: { id: channelId, youtube_channel_id: c.id, title: c.title, handle: c.handle, source: "owner", registered_at: SNAP, last_collected_at: SNAP, video_count: vids.length },
        ref_videos,
      };
    }
    const ALPHA = yt.channels.find((c) => c.handle === "@alpha-edits")!.id;
    const BETA = yt.channels.find((c) => c.handle === "@beta-tutorials")!.id;
    const registered: YouTubeChannelId[] = [ALPHA, BETA];
    const channels: InsightChannel[] = registered.map((id) => catalog[id]!.channel);
    const jobs: InsightJob[] = registered.map((id, i) => ({ id: eid("job", i + 1), kind: "collect_channel", status: "done", progress: 1, created_at: at(-62), finished_at: SNAP, error: null }));
    const alphaRefs = catalog[ALPHA]!.ref_videos;
    const betaRefs = catalog[BETA]!.ref_videos;
    const evidence = (video: RefVideo, metric: Pattern["evidence"][number]["metric"] = "outlier_score", value = video.score): Pattern["evidence"] => [{ youtube_video_id: video.youtube_video_id, url: `https://www.youtube.com/watch?v=${video.youtube_video_id}`, role: "outlier", metric, value }];
    const ctr = { available: false, note: "Reference video CTR is unavailable; these suggestions use outlier scores." };
    const patterns: Pattern[] = [
      { id: eid("pat", 1), kind: "title", summary: "Outlier titles promise a concrete result with a number (\"100 videos\", \"10 minutes\").", evidence_video_ids: [alphaRefs[0]!.id, betaRefs[0]!.id], evidence: [...evidence(alphaRefs[0]!), ...evidence(betaRefs[0]!)] },
      { id: eid("pat", 3), kind: "hook", summary: "The first 5 seconds show the finished result before explaining how.", evidence_video_ids: [alphaRefs[0]!.id, alphaRefs[2]!.id], evidence: [...evidence(alphaRefs[0]!, "hook_length_s", 5), ...evidence(alphaRefs[2]!, "hook_length_s", 5)] },
    ];
    let findN = 0;
    const mine = yt.videos.filter((v) => v.channelId === yt.mine);
    const myVideos: MyVideoStats[] = mine.map((v) => {
      const a = yt.analytics.find((x) => x.videoId === v.id)!;
      const ratio30 = Math.min(1, 30_000 / v.durationMs);
      const point = a.retention.reduce((best, p) => (Math.abs(p.ratio - ratio30) < Math.abs(best.ratio - ratio30) ? p : best));
      const impressions = a.totals.impressions ?? null;
      const ctr = a.totals.impressionsClickThroughRate ?? null;
      const findings: DiagnosisFinding[] = [];
      if (impressions !== null && impressions >= 1000) {
        if (ctr !== null && ctr < 0.07) findings.push({ id: eid("find", ++findN), youtube_video_id: v.id, stage: "ctr", slot: "thumbnail.text_length", value: 3, evidence: { metric: "impressionsClickThroughRate", value: ctr, baseline: 0.08 }, created_at: SNAP });
        else if (point.audienceWatchRatio < 0.6) findings.push({ id: eid("find", ++findN), youtube_video_id: v.id, stage: "retention_30s", slot: "cut.cold_open", value: true, evidence: { metric: "audienceWatchRatio@30s", value: point.audienceWatchRatio, baseline: 0.65 }, created_at: SNAP });
        else findings.push({ id: eid("find", ++findN), youtube_video_id: v.id, stage: "topic", slot: "topic.focus", value: "workflow", evidence: { metric: "averageViewPercentage", value: a.totals.averageViewPercentage ?? 0, baseline: 40 }, created_at: SNAP });
      }
      return {
        video_id: v.id === "mineVid0001" ? V1 : null,
        youtube_video_id: v.id,
        title: v.title,
        published_at: v.publishedAt,
        impressions,
        ctr,
        ctr_source: ctr === null ? null : "api",
        diagnosis_status: impressions === null ? "manual_input" : impressions < settings.insight.diagnosis.min_impressions ? "insufficient_data" : "diagnosed",
        diagnosis_stage: findings[0]?.stage ?? null,
        views: v.viewCount,
        retention_30s: point.audienceWatchRatio,
        collected_at: SNAP,
        findings,
      };
    });
    const topicSuggestions: TopicSuggestion[] = [
      { id: eid("top", 1), topic: "What broke when agents edited 10 of my videos", rationale: "Failure-story titles are Alpha's top outliers; your workflow videos keep viewers past 30 s.", evidence_video_ids: [alphaRefs[0]!.id], evidence: evidence(alphaRefs[0]!), ctr, created_at: SNAP },
      { id: eid("top", 2), topic: "Captions people actually read: my 3 styles tested", rationale: "Caption videos score above median on both reference channels.", evidence_video_ids: [alphaRefs[2]!.id, betaRefs[1]!.id], evidence: [...evidence(alphaRefs[2]!), ...evidence(betaRefs[1]!)], ctr, created_at: SNAP },
    ];
    const styleSuggestions: StyleSuggestion[] = [
      { id: eid("sty", 1), kind: "speech_rate", value: 165, rationale: "Words per minute on the top reference videos.", evidence_video_ids: [alphaRefs[0]!.id], evidence: evidence(alphaRefs[0]!, "speech_rate_wpm", 165), created_at: SNAP },
      { id: eid("sty", 2), kind: "hook_length", value: 6000, rationale: "Outliers state the payoff within 6 s.", evidence_video_ids: [alphaRefs[0]!.id, alphaRefs[2]!.id], evidence: [...evidence(alphaRefs[0]!, "hook_length_s", 6), ...evidence(alphaRefs[2]!, "hook_length_s", 6)], created_at: SNAP },
      { id: eid("sty", 3), kind: "caption_density", value: 2.4, rationale: "Words per caption second on Beta's best video.", evidence_video_ids: [betaRefs[0]!.id], evidence: evidence(betaRefs[0]!, "caption_density", 2.4), created_at: SNAP },
    ];
    let sugN = 0;
    const channelSuggestions: ChannelSuggestion[] = [];
    for (const [owner, sections] of Object.entries(yt.sections)) {
      for (const s of sections) for (const id of s.channelIds) if (!registered.includes(id) && !channelSuggestions.some((x) => x.youtube_channel_id === id)) channelSuggestions.push({ id: eid("sug", ++sugN), youtube_channel_id: id, title: catalog[id]!.channel.title, basis: "featured", basis_ref: `${catalog[owner]?.channel.title ?? owner} / ${s.id}`, rank_score: 0, registered: false, created_at: SNAP });
    }
    for (const [q, ids] of Object.entries(yt.search)) for (const id of ids) if (!registered.includes(id) && !channelSuggestions.some((x) => x.youtube_channel_id === id)) channelSuggestions.push({ id: eid("sug", ++sugN), youtube_channel_id: id, title: catalog[id]!.channel.title, basis: "search", basis_ref: q, rank_score: 0, registered: false, created_at: SNAP });
    channelSuggestions.forEach((s, i) => (s.rank_score = Math.round((1 - i * 0.15) * 1000) / 1000));
    const folders: Folder[] = [{ id: eid("fold", 1), name: "Hooks I like", items: [{ kind: "ref_video", ref_id: alphaRefs[0]!.id }, { kind: "my_video", ref_id: "mineVid0003" }], created_at: SNAP }];

    world = {
      schema: "fake-server-world/1",
      description: "Initial state of packages/fake-server (packages/fake-server/scripts/build-world.ts). V1 waits for approval with two owner-decision blockers (privacy, credential); V2 waits at the draft gate (counting); V3 waits for approval, locked by a machine_check blocker. Insight: Alpha and Beta registered, three discovery suggestions.",
      now: at(90),
      settings,
      videos,
      orders,
      boards,
      selections,
      candidates,
      owner_edits: ownerEdits,
      edit_targets: Object.fromEntries(videos.map((v) => [v.id, [...edl.removed.map((r) => r.id), ...edl.segments.map((s) => s.id)]])),
      bundles,
      blockers,
      confirmations,
      insight: { channels, catalog, jobs, patterns: { generated_at: SNAP, patterns }, my_videos: myVideos, topic_suggestions: topicSuggestions, style_suggestions: styleSuggestions, channel_suggestions: channelSuggestions, folders, discover: { used_today: 0, units: { search: 100, seed: 1 } } },
    };

    // ---- SSE scripts ----
    const step = (delay_ms: number, event: SseScriptStep["event"], rule?: string): SseScriptStep => (rule ? { delay_ms, event, rule } : { delay_ms, event });
    const h = <V extends VideoId | null>(video_id: V, minutes: number) => ({ video_id, at: at(minutes) });
    const policy = blocker("audio", "policy", "policy.music_claim", "audio.master", "Background music may be claimed by a rights holder.");
    const mc = blocker("review", "machine_check", "machine.caption_overlap", "proxy", "Captions overlap the lower third at 00:21.");
    scripts["blocker-created"] = {
      schema: "fake-sse-script/1",
      description: "AC27: V1 gets a policy blocker (owner decides yes/no) and a machine_check blocker (no buttons, locks approval).",
      steps: [
        step(0, { type: "blocker.created", ...h(V1, 91), blocker_id: policy.id, card: "audio", scope: "policy", target: policy.target, detail: policy.detail }, policy.rule),
        step(200, { type: "blocker.created", ...h(V1, 92), blocker_id: mc.id, card: "review", scope: "machine_check", target: mc.target, detail: mc.detail }, mc.rule),
      ],
    };
    const v2Cards = boards[V2]!.cards;
    const renderId = v2Cards.find((c) => c.card === "render")!;
    scripts["card-progress"] = {
      schema: "fake-sse-script/1",
      description: "V2 after the draft gate opens: render runs, logs, verifies and finishes; usage and a budget alarm follow.",
      steps: [
        step(0, { type: "gate.state", ...h(V2, 91), gate: "draft", state: "open" }),
        step(100, { type: "card.state", ...h(V2, 91), card: "render", from: "blocked", to: "ready", attempt: 0 }),
        step(100, { type: "card.state", ...h(V2, 92), card: "render", from: "ready", to: "running", attempt: 1 }),
        step(100, { type: "card.log", ...h(V2, 92), card: "render", attempt: 1, level: "info", message: `rendering ${renderId.card} at 1280x720` }),
        step(100, { type: "card.state", ...h(V2, 93), card: "render", from: "running", to: "verifying", attempt: 1 }),
        step(100, { type: "attempt.usage", ...h(V2, 93), card: "render", attempt: 1, order_id: ORDER[V2]!, calls: 0, wait_ms: 0, order_calls: videos[1]!.calls.order, video_calls: videos[1]!.calls.video }),
        step(100, { type: "card.state", ...h(V2, 94), card: "render", from: "verifying", to: "done", attempt: 1 }),
        step(100, { type: "budget.alarm", ...h(V2, 94), order_id: ORDER[V2]!, calls: 30, threshold: 30 }),
      ],
    };
    scripts["draft-timer"] = {
      schema: "fake-sse-script/1",
      description: "V2 draft gate ticks down, is held by the owner and released again.",
      steps: [
        step(0, { type: "draft.timer", ...h(V2, 91), started_at: at(35), remaining_ms: 3_840_000, paused: false }),
        step(200, { type: "draft.timer", ...h(V2, 92), started_at: at(35), remaining_ms: 3_780_000, paused: false }),
        step(200, { type: "gate.state", ...h(V2, 92), gate: "draft", state: "held" }),
        step(0, { type: "draft.timer", ...h(V2, 92), started_at: at(35), remaining_ms: 3_780_000, paused: true }),
        step(200, { type: "gate.state", ...h(V2, 93), gate: "draft", state: "counting" }),
        step(0, { type: "draft.timer", ...h(V2, 93), started_at: at(35), remaining_ms: 3_720_000, paused: false }),
      ],
    };
    scripts["confirmation"] = {
      schema: "fake-sse-script/1",
      description: "V3 asks to change auto-dub (a new pending confirmation), then the existing V1 delete_reupload confirmation is declined elsewhere.",
      steps: [
        step(0, { type: "confirmation.created", ...h(V3, 91), confirmation_id: eid("conf", 2), kind: "auto_dub_change" }),
        step(200, { type: "confirmation.resolved", ...h(V1, 92), confirmation_id: eid("conf", 1), kind: "delete_reupload", result: "declined" }),
      ],
    };
    scripts["publish"] = {
      schema: "fake-sse-script/1",
      description: "V1 after approval: the publish card sets privacy public and pins the comment through Studio.",
      steps: [
        step(0, { type: "gate.state", ...h(V1, 91), gate: "approval", state: "approved" }),
        step(100, { type: "card.state", ...h(V1, 91), card: "publish", from: "blocked", to: "running", attempt: 1 }),
        step(100, { type: "publish.action", ...h(V1, 92), action_id: eid("act", 1), kind: "set_privacy", status: "pending" }),
        step(100, { type: "publish.action", ...h(V1, 92), action_id: eid("act", 1), kind: "set_privacy", status: "done" }),
        step(100, { type: "publish.action", ...h(V1, 93), action_id: eid("act", 2), kind: "studio_pin_comment", status: "done" }),
        step(100, { type: "card.state", ...h(V1, 94), card: "publish", from: "running", to: "done", attempt: 1 }),
      ],
    };
    scripts["insight-job"] = {
      schema: "fake-sse-script/1",
      description: "A channel collection job runs to completion (insight events carry video_id null).",
      steps: [
        step(0, { type: "insight.job", ...h(null, 91), job_id: eid("job", 1), kind: "collect_channel", status: "queued" }),
        step(100, { type: "insight.job", ...h(null, 91), job_id: eid("job", 1), kind: "collect_channel", status: "running", progress: 0.5 }),
        step(100, { type: "insight.job", ...h(null, 92), job_id: eid("job", 1), kind: "collect_channel", status: "done", progress: 1 }),
      ],
    };
    const all: SseScriptStep[] = [];
    const seen = new Set<string>();
    for (const s of Object.values(scripts)) for (const st of s.steps) if (!seen.has(st.event.type)) (seen.add(st.event.type), all.push({ ...st, delay_ms: 0 }));
    all.push(step(0, { type: "blocker.decided", ...h(V1, 95), blocker_id: blockers[0]!.view.blocker.id, scope: "privacy", target: blockers[0]!.view.blocker.target, decision: "yes", note: "The bystander agreed to appear." }));
    scripts["all-events"] = { schema: "fake-sse-script/1", description: "One event of each of the 12 C7 SSE types, no delays.", steps: all };
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
}
return { world: world!, scripts };
}

if (import.meta.main) {
  const { world, scripts } = await buildWorldFixtures();
  rmSync(join(SERVER_FIXTURES, "sse"), { recursive: true, force: true });
  mkdirSync(join(SERVER_FIXTURES, "sse"), { recursive: true });
  writeFileSync(join(SERVER_FIXTURES, "world.json"), canonicalJson(world));
  for (const [name, s] of Object.entries(scripts)) writeFileSync(join(SERVER_FIXTURES, "sse", `${name}.json`), canonicalJson(s));
  console.log(`wrote world.json and ${Object.keys(scripts).length} SSE scripts to ${SERVER_FIXTURES}`);
}
