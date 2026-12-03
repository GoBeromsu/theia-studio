import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import type { CardName, CardState, GateName } from "@studio/contracts";
import { BlockerDecision } from "../blockers/BlockerDecision.tsx";
import type { LiveBlocker } from "../blockers/model.ts";
import { CARD_INFO, attemptText } from "./cardInfo.ts";

export type CardNodeData = { card: CardName; state: CardState | null; attempt: number; blockers: readonly LiveBlocker[] };
export type GateNodeData = { gate: GateName; state: string | null };
export type CardFlowNode = Node<CardNodeData, "card">;
export type GateFlowNode = Node<GateNodeData, "gate">;

export const STATE_LABEL: Record<CardState, string> = {
  blocked: "대기",
  ready: "준비",
  running: "실행 중",
  verifying: "검증 중",
  done: "완료",
  failed: "실패",
  needs_owner: "소유자 필요",
  rate_limited: "사용량 대기",
  stale: "다시 돌 예정",
  held: "멈춤",
};

export const GATE_LABEL: Record<GateName, string> = { draft: "초안 확정", approval: "승인 관문" };

// Handles exist only so edges can attach; they are never connectable (no edge editing, AC2).
function Handles() {
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} isConnectableStart={false} isConnectableEnd={false} style={{ opacity: 0 }} />
      <Handle type="source" position={Position.Right} isConnectable={false} isConnectableStart={false} isConnectableEnd={false} style={{ opacity: 0 }} />
    </>
  );
}

export function CardNode({ data }: NodeProps<CardFlowNode>) {
  return (
    <div className="card-node" data-testid="card-node" data-card={data.card} data-state={data.state ?? ""}>
      <Handles />
      <div className="card-node-head">
        <strong>{CARD_INFO[data.card].name}</strong>
        {data.attempt > 1 && <span className="muted">{attemptText(data.attempt)}</span>}
      </div>
      <span className={`state state-${data.state ?? "none"}`} data-testid="card-state">
        {data.state ? STATE_LABEL[data.state] : "-"}
      </span>
      {data.blockers.length > 0 && (
        // Deciding here must not also open the detail panel (a node click).
        <div className="nodrag" onClick={(e) => e.stopPropagation()}>
          {data.blockers.map((b) => (
            <BlockerDecision key={b.id} blocker={b} compact />
          ))}
        </div>
      )}
    </div>
  );
}

export function LockIcon({ open }: { open: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" style={{ verticalAlign: "-2px" }}>
      <rect x="5" y="11" width="14" height="10" rx="2" fill="currentColor" />
      <path d={open ? "M8 11V7a4 4 0 0 1 7.5-2" : "M8 11V7a4 4 0 0 1 8 0v4"} stroke="currentColor" strokeWidth="2" fill="none" />
    </svg>
  );
}

export function GateNode({ data }: NodeProps<GateFlowNode>) {
  const open = data.state === "open" || data.state === "approved";
  return (
    <div className={`gate-node${open ? " gate-open" : ""}`} data-testid="gate-node" data-gate={data.gate} data-state={data.state ?? ""}>
      <Handles />
      <div className="card-node-head">
        <LockIcon open={open} /> <strong>{GATE_LABEL[data.gate]}</strong>
      </div>
      <div className="muted" data-testid="gate-state">
        {data.state ?? "-"}
      </div>
    </div>
  );
}

export const nodeTypes = { card: CardNode, gate: GateNode };
