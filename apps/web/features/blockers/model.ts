// Blocker view model shared by the board, the approval screen and the blockers screen (C6 owner decisions).
import type { BlockerView, CardName, HardBlockerScope, OpenBlocker, RoleRef, SseEvent } from "@studio/contracts";

export type BlockerStatus = "pending" | "yes" | "no" | "machine_check";

export interface LiveBlocker {
  id: string;
  card: CardName;
  scope: HardBlockerScope;
  rule: string | null;
  target: RoleRef;
  detail: string;
  status: BlockerStatus;
  /** The owner's note on a "no" decision (change 021: the card stays needs_owner and shows why). */
  note?: string;
}

export function fromOpenBlocker(card: CardName, open: OpenBlocker): LiveBlocker {
  const { blocker } = open;
  return { id: blocker.id, card, scope: blocker.scope, rule: blocker.rule, target: blocker.target, detail: blocker.detail, status: open.status, ...(open.note !== undefined ? { note: open.note } : {}) };
}

export function fromBlockerView(view: BlockerView): LiveBlocker {
  const { blocker } = view;
  return { id: blocker.id, card: view.card, scope: blocker.scope, rule: blocker.rule, target: blocker.target, detail: blocker.detail, status: view.status };
}

/** A blocker is open while it is pending, decided "no", or a machine_check (C4 rule, C6 table). */
export function isOpen(b: Pick<LiveBlocker, "status">): boolean {
  return b.status !== "yes";
}

/** Apply one SSE event of `videoId` to a blocker list (blocker.created adds or re-opens, blocker.decided updates). */
export function applyBlockerEvent(list: readonly LiveBlocker[], videoId: string, event: SseEvent): readonly LiveBlocker[] {
  if (event.video_id !== videoId) return list;
  if (event.type === "blocker.created") {
    const created: LiveBlocker = {
      id: event.blocker_id,
      card: event.card,
      scope: event.scope,
      rule: list.find((b) => b.id === event.blocker_id)?.rule ?? null,
      target: event.target,
      detail: event.detail,
      status: event.scope === "machine_check" ? "machine_check" : "pending",
    };
    return [...list.filter((b) => b.id !== event.blocker_id), created];
  }
  if (event.type === "blocker.decided") {
    return list.map((b) => (b.id === event.blocker_id && b.target.sha256 === event.target.sha256 ? { ...b, status: event.decision, note: event.note } : b));
  }
  return list;
}

export const SCOPE_LABEL: Record<HardBlockerScope, string> = {
  privacy: "개인정보",
  credential: "인증 정보",
  policy: "정책",
  machine_check: "기계 검사",
};

export const STATUS_LABEL: Record<BlockerStatus, string> = {
  pending: "결정 대기",
  yes: "진행",
  no: "진행 안 함",
  machine_check: "기계 검사 실패",
};
