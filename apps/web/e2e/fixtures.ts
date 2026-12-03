// Screen scenario data supplied to @studio/fake-server. Built from contracts/examples where available;
// the shared server validates every REST response and SSE event against the contracts.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ApprovalBundle,
  CardName,
  CardState,
  ChannelSuggestion,
  Confirmation,
  DraftGateView,
  HardBlocker,
  InsightChannel,
  MyVideoStats,
  RefVideo,
  Settings,
  Video,
} from "@studio/contracts";

export const contractsDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../../contracts");

export function example<T>(title: string, name = "valid"): T {
  return JSON.parse(readFileSync(join(contractsDir, "examples", title, `${name}.json`), "utf8")) as T;
}

/** A ULID-shaped id: `<prefix>_01JCZ` + n padded to 26 characters. */
export function eid(prefix: string, n: number): string {
  return `${prefix}_01JCZ${String(n).padStart(21, "0")}`;
}

export const hex = (c: string) => c.repeat(64);
export const blockerId = (c: string) => `hb_${hex(c)}`;

export const VIDEO_ID = "vid_01JCZ0000000000000000000AB";
export const T0 = "2026-11-14T01:00:00Z";

export const CARD_STATES: Record<CardName, CardState> = {
  preflight: "done",
  cut: "done",
  transcript: "done",
  audio: "done",
  captions: "done",
  motion: "done",
  thumbnail: "done",
  metadata: "done",
  assemble: "done",
  review: "done",
  render: "done",
  upload: "done",
  listing: "done",
  shorts: "done",
  publish: "blocked",
  wrapup: "blocked",
};

export function video(): Video {
  const v = example<Video>("Video");
  return { ...v, title: "편집 자동화 데모", status: "awaiting_approval" };
}

export function draftGate(): DraftGateView {
  return {
    state: "counting",
    started_at: T0,
    deadline_at: "2026-11-14T03:00:00Z",
    remaining_ms: 5_400_000,
    timeout_ms: 7_200_000,
    opened_at: null,
    opened_by: null,
  };
}

export function settings(): Settings {
  return example<Settings>("Settings");
}

/** The privacy blocker of the ApprovalBundle example, already decided "yes" with a note. */
export function approvalBundle(): ApprovalBundle {
  const b = example<ApprovalBundle>("ApprovalBundle");
  const view = b.blockers[0]!;
  view.decisions[0]!.note = "얼굴은 흐림 처리됨";
  b.checks.push({
    card: "review",
    machine: [{ id: "review.length", pass: true, severity: "major", detail: "57.5 s, within the 60 s target", evidence: null }],
    verdict: "pass",
  });
  b.thumbnails.push({ slot: "b", path: "cards/thumbnail/b.png", sha256: hex("2") });
  return b;
}

export const POLICY_BLOCKER: HardBlocker = {
  id: blockerId("d"),
  scope: "policy",
  rule: "policy.music_claim",
  target: { role: "yt.listing", sha256: hex("e") },
  detail: "Background track may be claimed by a rights holder.",
};

export const MACHINE_BLOCKER: HardBlocker = {
  id: blockerId("f"),
  scope: "machine_check",
  rule: "machine.loudness",
  target: { role: "video.final", sha256: hex("9") },
  detail: "Integrated loudness -17.2 LUFS is outside -14 ±1.",
};

export function confirmations(): Confirmation[] {
  return [
    {
      id: eid("conf", 1),
      video_id: VIDEO_ID,
      kind: "delete_reupload",
      status: "pending",
      order_id: eid("ord", 2),
      detail: { summary: "captions 재주문으로 긴 영상과 쇼츠 1개를 지우고 다시 올립니다.", long_video: true, shorts: ["abcdefghijk"] },
      created_at: T0,
      resolved_at: null,
    },
    {
      id: eid("conf", 2),
      video_id: VIDEO_ID,
      kind: "auto_dub_change",
      status: "pending",
      order_id: null,
      detail: { summary: "자동 더빙을 끕니다.", long_video: false, shorts: [] },
      created_at: T0,
      resolved_at: null,
    },
  ];
}

export function referenceChannels(): InsightChannel[] {
  return [
    {
      id: eid("ch", 1),
      youtube_channel_id: "UCaaaaaaaaaaaaaaaaaaaaaa",
      title: "편집 연구소",
      handle: "@editlab",
      source: "owner",
      registered_at: T0,
      last_collected_at: T0,
      video_count: 2,
    },
  ];
}

export function refVideos(channelId: string, n: number): RefVideo[] {
  return Array.from({ length: n }, (_, i) => ({
    id: eid("ref", 100 * Number(channelId.slice(-3)) + i + 1),
    channel_id: channelId,
    youtube_video_id: `vid${String(i).padStart(8, "0")}`,
    title: `레퍼런스 영상 ${i + 1}`,
    published_at: "2026-10-01T00:00:00Z",
    thumbnail_url: "https://i.ytimg.com/vi/x/hqdefault.jpg",
    views: 10_000 * (i + 1),
    age_bucket: "d30_90",
    score: 1 + i * 2.5,
    is_short: false,
    snapshot_at: T0,
  }));
}

export function suggestions(): ChannelSuggestion[] {
  const base = example<ChannelSuggestion>("ChannelSuggestion");
  return [
    { ...base, id: eid("sug", 1), title: "자동화 채널", youtube_channel_id: "UCbbbbbbbbbbbbbbbbbbbbbb", basis: "featured", basis_ref: eid("ch", 1), rank_score: 0.82 },
    { ...base, id: eid("sug", 2), title: "편집 팁 채널", youtube_channel_id: "UCcccccccccccccccccccccc", basis: "search", basis_ref: "영상 편집 자동화", rank_score: 0.64 },
    { ...base, id: eid("sug", 3), title: "이미 등록한 채널", youtube_channel_id: "UCaaaaaaaaaaaaaaaaaaaaaa", basis: "search", basis_ref: "영상 편집 자동화", rank_score: 0.9, registered: true },
  ];
}

export function myVideos(): MyVideoStats[] {
  return [
    {
      video_id: VIDEO_ID,
      youtube_video_id: "myvid000001",
      title: "첫 자동 편집 영상",
      published_at: "2026-10-20T00:00:00Z",
      impressions: 12_000,
      ctr: 0.032,
      ctr_source: "api",
      diagnosis_status: "diagnosed",
      diagnosis_stage: "ctr",
      views: 380,
      retention_30s: 0.61,
      collected_at: T0,
      findings: [
        {
          id: eid("diag", 1),
          youtube_video_id: "myvid000001",
          stage: "ctr",
          slot: "thumbnail.style",
          value: "large_text",
          evidence: { metric: "ctr", value: 0.032, baseline: 0.05 },
          created_at: T0,
        },
      ],
    },
    {
      video_id: null,
      youtube_video_id: "myvid000002",
      title: "새로 올린 영상",
      published_at: "2026-11-10T00:00:00Z",
      impressions: 640,
      ctr: 0.071,
      ctr_source: "api",
      diagnosis_status: "insufficient_data",
      diagnosis_stage: null,
      views: 45,
      retention_30s: 0.48,
      collected_at: T0,
      findings: [],
    },
    {
      video_id: null,
      youtube_video_id: "myvid000003",
      title: "노출 수 없는 영상",
      published_at: "2026-09-01T00:00:00Z",
      impressions: null,
      ctr: null,
      ctr_source: null,
      diagnosis_status: "manual_input",
      diagnosis_stage: null,
      views: 2_100,
      retention_30s: 0.42,
      collected_at: T0,
      findings: [
        {
          id: eid("diag", 2),
          youtube_video_id: "myvid000003",
          stage: "retention_30s",
          slot: "cut.cold_open",
          value: true,
          evidence: { metric: "retention_30s", value: 0.42, baseline: 0.5 },
          created_at: T0,
        },
      ],
    },
  ];
}
