// Plain Korean names and one-line descriptions of the 16 cards and 2 gates, shared by the kanban and the detail panel.

import type { DagNode } from "@studio/contracts";

export type CardInfo = { name: string; what: string; stage: string; screen?: string };

export const CARD_INFO: Record<DagNode, CardInfo> = {
  preflight: { name: "원본 확인", stage: "준비", what: "원본 영상이 열리는지, 길이·해상도·소리가 정상인지 확인합니다." },
  cut: { name: "컷 편집", stage: "준비", what: "말이 없거나 틀린 구간을 잘라 편집 타임라인을 만듭니다.", screen: "cut-timeline" },
  audio: { name: "오디오", stage: "준비", what: "음량을 맞추고 잡음을 줄이고, 배경 음악을 깝니다.", screen: "audio" },
  transcript: { name: "받아쓰기", stage: "준비", what: "편집된 말을 글로 받아 적습니다. 자막과 제목의 바탕이 됩니다." },
  captions: { name: "자막", stage: "편집", what: "받아쓰기로 자막을 만들고 화면에 올릴 위치를 정합니다.", screen: "captions-picker" },
  motion: { name: "모션", stage: "편집", what: "강조 문구나 그래픽 같은 움직이는 요소를 고릅니다.", screen: "motion-picker" },
  thumbnail: { name: "썸네일", stage: "편집", what: "썸네일 후보를 만듭니다." },
  metadata: { name: "제목·설명", stage: "편집", what: "제목, 설명, 챕터, 태그를 씁니다." },
  assemble: { name: "합치기", stage: "편집", what: "컷·오디오·자막·모션을 한 편집본으로 합칩니다." },
  review: { name: "검토", stage: "편집", what: "편집본에서 사실 오류, 개인 정보, 빠진 출처 같은 문제를 찾습니다." },
  draft: { name: "초안 확정", stage: "초안", what: "초안을 보고 확정하면 렌더링이 시작됩니다. 정한 시간 안에 확정하지 않으면 저절로 열립니다.", screen: "draft" },
  render: { name: "렌더링", stage: "초안", what: "확정한 초안으로 최종 영상 파일을 만듭니다." },
  upload: { name: "비공개 업로드", stage: "초안", what: "영상을 YouTube에 비공개로 올립니다. 공개되지 않습니다." },
  listing: { name: "목록 정보", stage: "초안", what: "올린 영상에 제목·설명·썸네일·자막을 붙입니다." },
  shorts: { name: "쇼츠", stage: "초안", what: "본 영상에서 쇼츠로 쓸 짧은 구간을 뽑습니다." },
  approval: { name: "공개 승인", stage: "공개", what: "직접 승인해야 공개 단계로 넘어갑니다. 승인 전에는 아무것도 공개되지 않습니다.", screen: "approval" },
  publish: { name: "공개", stage: "공개", what: "승인 뒤에 영상을 공개로 바꿉니다." },
  wrapup: { name: "마무리", stage: "공개", what: "이번 영상 작업을 기록하고 정리합니다." },
};

export const MAX_ATTEMPTS = 3;

/** "2번째 시도" style text; empty before the first try. */
export function attemptText(attempt: number): string {
  return attempt > 0 ? `${attempt}번째 시도` : "";
}

export function ago(iso: string | undefined): string {
  if (!iso) return "";
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return "방금";
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  return `${Math.floor(s / 86400)}일 전`;
}
