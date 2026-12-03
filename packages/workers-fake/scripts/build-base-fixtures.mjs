// Writes the hand-authored W0b base fixtures under contracts/fixtures (C1 canonical JSON: sorted keys, 2-space
// indent, trailing newline): the 60 s recording manifest, order settings, C9 tool outputs, C3 fake worker
// responses and scripts and the fake YouTube world. Derived fixtures are built from these
// by scripts/build-role-fixtures.ts and packages/fake-server/scripts/build-world.ts.
//   pnpm --filter @studio/workers-fake fixtures:base
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TRANSCRIBE_DEFAULTS } from "@studio/contracts/transcribe-defaults";

const F = fileURLToPath(new URL("../../../contracts/fixtures/", import.meta.url));
const sortKeys = (v) => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v;
const put = (rel, v) => { const p = join(F, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(sortKeys(v), null, 2) + "\n"); };
const ZERO = "0".repeat(64);

// ---- recording manifest ----
put("recording-60s.json", {
  schema: "fixture-recording/1",
  path: "media/fixture-60s.mp4",
  sha256: "d792fe11b480294cb11034bbfcf8e6e49573ff24e345f861dbd2f6c0cd052ca3",
  bytes: 1762912,
  duration_ms: 60030,
  source: "Spike S2 (contracts/spikes/S2.md, contracts/spikes/S2/s2_cut_fixture.sh): 60 s cut at 05:40 of the owner's 2026-11-12 recording (video.mov, mic track), 1280x720 x264 crf 23, AAC mono 48 kHz. Git-ignored; recreate with S2_SRC_DIR=<owner recording folder> contracts/spikes/S2/s2_cut_fixture.sh and check the sha256.",
  companions: [{ path: "media/fixture-60s.wav", sha256: "ea547400fb64f917251aac9a611518f0b4621af8803613db3eb7bfb5a3126934", description: "16 kHz mono PCM decode of the mp4 (S2 energy analysis)" }],
});
put("order-settings.json", { loudness_target_lufs: -14, denoise_strength: "low", bgm: null });

// ---- C9 tool outputs (fixed results) ----
const segs = [
  [1200, 6400, "Today I want to show you how one recording becomes a finished video."],
  [7900, 13100, "Um, the first step cuts the long pauses and the filler words."],
  [14600, 21800, "Then the captions follow the edited timeline, so nothing drifts out of sync."],
  [23500, 29900, "Motion graphics land on the moments that need a visual change."],
  [31400, 37600, "The thumbnail and the title come from the same transcript."],
  [39300, 45700, "Before anything goes public, I approve the whole bundle myself."],
  [47200, 53400, "If something looks private, the studio asks me first."],
  [54900, 59600, "That is the whole loop, from recording to upload."],
];
const words = [];
segs.forEach(([s, e, text], chunk) => {
  const ws = text.split(" ");
  const step = Math.floor((e - s) / ws.length);
  ws.forEach((w, i) => words.push({ text: w, start_ms: s + i * step, end_ms: s + (i + 1) * step - 40, confidence: w === "Um," ? 0.41 : 0.93, chunk_index: chunk, flags: [] }));
});
const versions = TRANSCRIBE_DEFAULTS.versions;
put("tools/transcribe.out.json", { schema: "tool.transcribe.out/1", language: "en", versions, words, segments: segs.map(([s, e, text]) => ({ start_ms: s, end_ms: e, text, compression_ratio: 1.2 })), resplits: [] });
put("tools/probe.out.json", {
  schema: "tool.probe.out/1", sha256: "d792fe11b480294cb11034bbfcf8e6e49573ff24e345f861dbd2f6c0cd052ca3", duration_ms: 60030, container: "mov,mp4,m4a,3gp,3g2,mj2",
  video: { width: 1280, height: 720, fps: 30, codec: "h264" }, audio: { sample_rate: 48000, channels: 1, codec: "aac" },
});
const um = words.find((w) => w.text === "Um,");
const gaps = [[0, 1200], ...segs.slice(1).map((s, i) => [segs[i][1], s[0]])].filter(([a, b]) => b - a >= 700);
put("tools/detect-pauses.out.json", { schema: "tool.detect-pauses.out/1", silences: gaps.map(([a, b]) => ({ start_ms: a, end_ms: b })), fillers: [{ start_ms: um.start_ms, end_ms: um.end_ms, text: "um" }] });
put("tools/diarize.out.json", { schema: "tool.diarize.out/1", turns: [{ speaker: "S1", start_ms: 1200, end_ms: 59600 }] });
put("tools/loudness-measure.out.json", { schema: "tool.loudness-measure.out/1", integrated_lufs: -14, true_peak_dbtp: -1.6, lra: 6.2 });
put("tools/audio-process.out.json", { schema: "tool.audio-process.out/1", master: { path: "fixture.wav", sha256: ZERO }, integrated_lufs: -14, true_peak_dbtp: -1.6 });
put("tools/bgm-mix.out.json", { schema: "tool.bgm-mix.out/1", mixed: { path: "fixture.wav", sha256: ZERO } });
put("tools/render.out.json", { schema: "tool.render.out/1", video: { path: "fixture.mp4", sha256: ZERO }, duration_ms: 60030, width: 1280, height: 720, integrated_lufs: -14, frame_count: 1801 });
put("tools/extract-frames.out.json", { schema: "tool.extract-frames.out/1", frames: [{ at_ms: 0, file: { path: "fixture.jpg", sha256: ZERO } }] });
put("tools/caption-file.out.json", { schema: "tool.caption-file.out/1", file: { path: "fixture.srt", sha256: ZERO }, cue_count: 0 });

// ---- C3 fake worker responses and scripts ----
const usage = (i, o) => ({ calls: 1, inputTokens: i, outputTokens: o, cachedInputTokens: 0, model: "fake" });
// Each response matches the output schema the real card sends (its *_WORK_SCHEMA). metadata, thumbnail, review and
// wrapup take the answers their card suites use (cards/<card>/fixtures, change 014 item 5).
const cardFixture = (card, name) => JSON.parse(readFileSync(new URL(`../../../cards/${card}/fixtures/${name}.json`, import.meta.url), "utf8"));
const work = {
  preflight: { summary: "The recording is 60 s with one clean mono mic track; nothing blocks editing.", issues: [] },
  cut: { summary: "Remove the long pauses and the opening filler word; keep every sentence.", decisions: [], extra_removals: [] },
  transcript: { summary: "Spelling and punctuation checked; cue count and timing unchanged.", corrections: [] },
  captions: {
    styles: [
      { preset: "cs_clean", label: "Clean white", rationale: "neutral, reads on any frame" },
      { preset: "cs_bold", label: "Bold yellow", rationale: "high contrast on a bright room" },
      { preset: "cs_middle", label: "Middle", rationale: "short punchy lines" },
    ],
    corrections: [],
  },
  motion: {
    segments: [
      { seg: 1, cue_id: "cue_4", placement: "top_right", reason: "names the feature being shown", candidates: [{ template: "keyword_pop", headline: "Motion graphics", subline: null, accent: "#2878E6" }, { template: "lower_third", headline: "Motion lands on visual changes", subline: "auto placed", accent: "#E65028" }] },
      { seg: 2, cue_id: "cue_3", placement: "lower_third", reason: "the sync promise", candidates: [{ template: "lower_third", headline: "Captions follow the edit", subline: "no drift", accent: "#1DB954" }, { template: "callout", headline: "Always in sync", subline: null, accent: "#FFB000" }] },
      { seg: 3, cue_id: "cue_6", placement: "top_left", reason: "the approval step", candidates: [{ template: "callout", headline: "You approve first", subline: "nothing goes public alone", accent: "#8E44AD" }, { template: "keyword_pop", headline: "Approve", subline: "the whole bundle", accent: "#FFFFFF" }] },
    ],
  },
  shorts: {
    shorts: [1, 2, 3].map((i) => ({ window_id: `sw_${i}`, start_ms: 0, end_ms: 0, title: `One recording, one loop (part ${i})`, description: `Clip ${i} of the studio loop.`, tags: ["agent studio", "editing"] })),
  },
};
for (const [card, output] of Object.entries(work)) put(`workers/responses/work-${card}.json`, { output, usage: usage(1800, 160) });
for (const [card, names] of Object.entries({ thumbnail: ["work-thumbnail"], review: ["work-review", "work-review-findings", "work-review-findings-fail", "work-review-findings-new", "work-review-media-fail"], wrapup: ["work-wrapup"] })) {
  for (const name of names) put(`workers/responses/${name}.json`, cardFixture(card, name));
}
// metadata localizes into the other channel language (ko for an en video, en for a ko video), so the fake answer
// carries both.
const metadataWork = cardFixture("metadata", "work-metadata");
metadataWork.output.localizations = [
  ...metadataWork.output.localizations.filter((l) => l.language !== "ko"),
  { language: "ko", description: "녹화 하나가 승인된 완성 영상으로 업로드되기까지의 과정.", titles: ["녹화 하나로 완성 영상까지", "에이전트에게 영상 편집을 맡겼다", "원본 촬영부터 업로드까지 한 번에"] },
];
put("workers/responses/work-metadata.json", metadataWork);
// IC1 scenarios C and D (change 014 item 6): C, one privacy.face finding on the proxy; D, one privacy.plate finding.
const reviewFinding = (rule, at_ms, detail) => ({ output: { summary: `One ${rule} finding in the proxy.`, rows: [], findings: [{ rule, role: "proxy", at_ms, detail }] }, usage: usage(1800, 160) });
put("workers/responses/work-review-face.json", reviewFinding("privacy.face", 41000, "A bystander's face is visible at 00:41."));
put("workers/responses/work-review-plate.json", reviewFinding("privacy.plate", 12000, "A licence plate is readable at 00:12."));
// Answers to a re-order whose note asks for an owner correction (pnpm ic1 AC7, AC10e, AC19; scripts/ic1.json
// when_prompt). Each differs from the card's plain answer so the re-ordered card's output changes and the cards
// downstream run again instead of stopping at the early cutoff (C5).
const clone = (v) => structuredClone(v);
const noted = {
  cut: { ...work.cut, summary: "The owner asked to keep the pause before the closing lines.", decisions: [{ id: "rm_4", remove: false, reason: "the owner keeps this pause: it sets up the closing lines" }] },
  transcript: { summary: "The owner asked for the name spelled Pooh.", corrections: [{ cue_id: "cue_6", text: "said Pooh", reason: "the owner's spelling of the name" }] },
  captions: { ...clone(work.captions), styles: [work.captions.styles[1], work.captions.styles[0], work.captions.styles[2]] },
  motion: { segments: work.motion.segments.map((sg, i) => (i === 0 ? { ...clone(sg), candidates: [{ ...sg.candidates[0], headline: "Motion where it matters" }, sg.candidates[1]] } : clone(sg))) },
  thumbnail: (() => { const t = clone(cardFixture("thumbnail", "work-thumbnail").output); t.candidates[0] = { ...t.candidates[0], at_ms: 5000, text: "One take, finished" }; return t; })(),
  metadata: { ...clone(metadataWork.output), description: `${metadataWork.output.description} The owner asked to name the approval step.`, titles: [metadataWork.output.titles[1], metadataWork.output.titles[0], metadataWork.output.titles[2]] },
  review: { ...clone(cardFixture("review", "work-review").output), summary: "Checked again after the owner's note: proxy, captions, thumbnails and metadata consistent; nothing private." },
  shorts: {
    shorts: [
      { window_id: "sw_1", start_ms: 0, end_ms: 0, title: "One recording, one loop (opening)", description: "The opening of the studio loop.", tags: ["agent studio", "editing"] },
      { window_id: null, start_ms: 20000, end_ms: 35000, title: "One recording, one loop (the owner's pick)", description: "The part the owner picked.", tags: ["agent studio", "editing"] },
    ],
  },
};
for (const [card, output] of Object.entries(noted)) put(`workers/responses/work-${card}-noted.json`, { output, usage: usage(1900, 170) });
const verifier = { adapter: "fake", model: "fake" };
put("workers/responses/verify-pass.json", { output: { schema: "verify-verdict/1", verdict: "pass", rows: [{ id: "verify.outputs", pass: true, severity: "major", detail: "outputs match the order", evidence: "checks.json#/rows/0" }, { id: "verify.style", pass: true, severity: "minor", detail: "style is consistent", evidence: null }], fix_list: [], hard_blockers: [], verifier }, usage: usage(2400, 120) });
put("workers/responses/verify-fail.json", { output: { schema: "verify-verdict/1", verdict: "fail", rows: [{ id: "verify.outputs", pass: false, severity: "major", detail: "the output misses part of the order (scripted failure)", evidence: "checks.json#/rows/0" }, { id: "verify.style", pass: true, severity: "minor", detail: "style is consistent", evidence: null }], fix_list: ["Redo the part of the order the verifier flagged (scripted failure)."], hard_blockers: [], verifier }, usage: usage(2400, 140) });
put("workers/responses/verify-mismatch.json", { output: { schema: "verify-verdict/1", verdict: "pass", rows: [{ id: "verify.outputs", pass: false, severity: "major", detail: "a failed major row with a pass verdict (verdictMatchesRows is false)", evidence: null }], fix_list: [], hard_blockers: [], verifier }, usage: usage(2400, 110) });
put("workers/responses/rate-limited.json", { output: null, usage: { calls: 1, inputTokens: 0, outputTokens: 0, model: "fake" }, rateLimit: { status: "rejected", resetsAt: 1794787200, window: "seven_day", usedPercent: 100 } });
const script = (name, description, cards) => put(`workers/scripts/${name}.json`, { schema: "fake-worker-script/1", description, defaults: { work: "work-{card}.json", verify: "verify-pass.json" }, cards });
script("default", "Every work call returns work-<card>.json and every verification passes.", {});
script("verify-fail-3", "cut verification fails on all 3 attempts (AC4: needs_owner); other cards pass.", { cut: { verify: ["verify-fail.json"] } });
script("verify-fail-then-pass", "captions verification fails once, then passes (attempt 2 is done).", { captions: { verify: ["verify-fail.json", "verify-pass.json"] } });
script("verify-mismatch", "metadata's first verdict says pass with a failed major row (verdictMatchesRows false), then a real pass.", { metadata: { verify: ["verify-mismatch.json", "verify-pass.json"] } });
script("ic1-video-c", "pnpm ic1 video C (AC27): review finds a bystander's face (privacy.face on the proxy).", { review: { work: ["work-review-face.json"] } });
script("ic1-video-d", "pnpm ic1 video D (AC27): review finds a readable licence plate (privacy).", { review: { work: ["work-review-plate.json"] } });
// Change 021 (owner decisions resume a needs_owner card) and `pnpm ic3 --resume`: review reports two blockers
// (privacy.face and policy.music_claim on the proxy) with a failing major media row on every attempt, so it ends
// needs_owner; the attempt that receives the owner's decisions (its prompt carries the "owner decisions" data block)
// reports the same two findings without that row, or, in the second script, with a new privacy.plate finding.
const decided = (work) => ({ review: { work: ["work-review-findings-fail.json"], when_prompt: [{ contains: "<<<DATA owner decisions", work }] } });
script("review-decision", "Review fails 3 times with two blockers and a major media row (needs_owner); the attempt with the owner's decisions reports the same two findings and passes.", decided("work-review-findings.json"));
script("review-decision-new-finding", "Review fails 3 times with two blockers and a major media row (needs_owner); the attempt with the owner's decisions reports the same two findings plus a new privacy.plate finding.", decided("work-review-findings-new.json"));
script("rate-limited-once", "cut's first work call is rate limited (rateLimit.status rejected, change 001 shape), the next one succeeds.", { cut: { work: ["rate-limited.json", "work-cut.json"] } });

// ---- fake YouTube state ----
const cid = (tag) => { const id = `UC${tag}`.padEnd(24, "0"); if (id.length !== 24) throw new Error(tag); return id; };
const ch = { mine: cid("w0bOwner"), alpha: cid("w0bRefAlpha"), beta: cid("w0bRefBeta"), gamma: cid("w0bFeatGamma"), delta: cid("w0bFeatDelta"), eps: cid("w0bSearchEps") };
const channels = [
  [ch.mine, "W0b Studio Owner", "@w0b-owner", 1200],
  [ch.alpha, "Alpha Edits", "@alpha-edits", 250000],
  [ch.beta, "Beta Tutorials", "@beta-tutorials", 48000],
  [ch.gamma, "Gamma Motion", "@gamma-motion", 91000],
  [ch.delta, "Delta Captions", "@delta-captions", 15000],
  [ch.eps, "Epsilon Studio", "@epsilon-studio", 33000],
].map(([id, title, handle, subscriberCount]) => ({ id, title, handle, uploadsPlaylistId: `UU${id.slice(2)}`, subscriberCount }));
const vids = [];
const vid = (channelId, id, title, publishedAt, viewCount, durationMs, privacyStatus = "public") => vids.push({ id, channelId, title, description: `${title} (fixture)`, tags: [], publishedAt, privacyStatus, durationMs, thumbnailUrl: `https://fake.youtube.local/thumb/${id}/default.jpg`, viewCount, localizations: {} });
vid(ch.alpha, "alphaVid001", "I edited 100 videos with AI: what broke", "2026-11-10T09:00:00Z", 480000, 742000);
vid(ch.alpha, "alphaVid002", "Jump cuts that do not feel like jump cuts", "2026-11-03T09:00:00Z", 61000, 615000);
vid(ch.alpha, "alphaVid003", "Captions people actually read", "2026-10-20T09:00:00Z", 55000, 530000);
vid(ch.alpha, "alphaShort1", "One caption trick #shorts", "2026-10-18T09:00:00Z", 900000, 38000);
vid(ch.alpha, "alphaVid004", "My whole editing workflow", "2026-09-01T09:00:00Z", 1200000, 1210000);
vid(ch.alpha, "alphaShort2", "Cut this, not that #shorts", "2026-08-15T09:00:00Z", 40000, 41000);
vid(ch.beta, "betaVid0001", "Beginner video editing in 10 minutes", "2026-11-12T09:00:00Z", 9000, 600000);
vid(ch.beta, "betaVid0002", "How I pick thumbnails", "2026-10-30T09:00:00Z", 150000, 480000);
vid(ch.beta, "betaVid0003", "Sound that does not hurt", "2026-10-01T09:00:00Z", 12000, 520000);
vid(ch.beta, "betaShort01", "Loudness in 30 seconds #shorts", "2026-09-20T09:00:00Z", 75000, 30000);
vid(ch.beta, "betaVid0004", "Titles that get clicked", "2026-07-11T09:00:00Z", 20000, 455000);
vid(ch.gamma, "gammaVid001", "Motion graphics for talking heads", "2026-11-01T09:00:00Z", 88000, 700000);
vid(ch.gamma, "gammaVid002", "Lower thirds that look good", "2026-09-12T09:00:00Z", 23000, 520000);
vid(ch.delta, "deltaVid001", "Subtitle styles compared", "2026-10-22T09:00:00Z", 14000, 610000);
vid(ch.delta, "deltaVid002", "Auto captions vs. manual", "2026-08-02T09:00:00Z", 6000, 590000);
vid(ch.eps, "epsVid00001", "A studio that edits for you", "2026-11-05T09:00:00Z", 31000, 650000);
vid(ch.eps, "epsVid00002", "Automating YouTube uploads safely", "2026-09-28T09:00:00Z", 17000, 720000);
vid(ch.mine, "mineVid0001", "Building a YouTube agent studio, part 1", "2026-10-25T09:00:00Z", 3400, 615000);
vid(ch.mine, "mineVid0002", "Why my videos lose viewers at 30 seconds", "2026-10-11T09:00:00Z", 1900, 540000);
vid(ch.mine, "mineVid0003", "Editing with agents: first try", "2026-09-27T09:00:00Z", 5200, 690000);
vid(ch.mine, "mineShort01", "60 seconds of agent editing #shorts", "2026-09-30T09:00:00Z", 8100, 58000);
const playlists = {};
for (const c of channels) playlists[c.uploadsPlaylistId] = vids.filter((v) => v.channelId === c.id).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)).map((v) => ({ videoId: v.id, publishedAt: v.publishedAt }));
const mine = vids.filter((v) => v.channelId === ch.mine);
const days = (start, n) => Array.from({ length: n }, (_, i) => new Date(Date.parse(start) + i * 86400000).toISOString().slice(0, 10));
const analytics = mine.map((v, k) => {
  const impressions = [42000, 31000, 60000, 640][k];
  const ctr = [0.081, 0.061, 0.087, 0.09][k];
  const avp = [41.5, 28.2, 44.1, 71][k];
  const drop = [0.62, 0.38, 0.66, 0.8][k];
  const start = v.publishedAt.slice(0, 10);
  return {
    videoId: v.id,
    totals: { views: v.viewCount, impressions, impressionsClickThroughRate: ctr, averageViewPercentage: avp },
    daily: days(start, 7).map((day, i) => ({ day, metrics: { views: Math.round((v.viewCount * (7 - i)) / 28), impressions: Math.round((impressions * (7 - i)) / 28) } })),
    retention: Array.from({ length: 11 }, (_, i) => ({ ratio: i / 10, audienceWatchRatio: Number((i === 0 ? 1 : drop * (1 - i * 0.05)).toFixed(3)) })),
  };
});
put("youtube/state.json", {
  schema: "fake-youtube-state/1",
  description: "W0b fake YouTube world: the owner's channel (4 videos with Analytics), two reference channels (Alpha, Beta) with shorts and outliers, two channels featured by them (channelSections, discovery basis featured) and one found only by search.list (basis search). All ids are fake.",
  mine: ch.mine,
  channels,
  videos: vids,
  playlists,
  captions: Object.fromEntries(mine.map((v) => [v.id, [{ id: `cap_${v.id}_ko`, language: "ko", name: "한국어" }]])),
  comments: {
    mineVid0001: [
      { id: "cm_mine_1", authorChannelId: ch.mine, text: "Part 2 is coming: what should the studio do next?", publishedAt: "2026-10-25T10:00:00Z" },
      { id: "cm_view_1", authorChannelId: ch.beta, text: "Great idea, following along.", publishedAt: "2026-10-26T10:00:00Z" },
    ],
  },
  sections: {
    [ch.alpha]: [{ id: "sec_alpha_1", type: "multiplechannels", channelIds: [ch.gamma, ch.delta] }],
    [ch.beta]: [{ id: "sec_beta_1", type: "multiplechannels", channelIds: [ch.delta] }, { id: "sec_beta_2", type: "singleplaylist", channelIds: [] }],
    [ch.mine]: [],
  },
  search: { "video editing workflow": [ch.eps, ch.gamma], "youtube automation": [ch.eps] },
  analytics,
});
console.log(`wrote base fixtures to ${F}`);
