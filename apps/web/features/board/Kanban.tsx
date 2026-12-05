// Linear-style kanban of one video's cards and gates: one column per status, one issue card per card or gate.
// It is read-only like the graph (no drag, no create); clicking an issue card opens its detail panel.
import type { KeyboardEvent } from "react";
import { Link } from "react-router";
import type { CardName, CardState, GateName } from "@studio/contracts";
import { CARD_INFO, ago, attemptText } from "./cardInfo.ts";
import { LockIcon, STATE_LABEL, type CardNodeData, type GateNodeData } from "./nodes.tsx";

type Column = { key: string; title: string; states: readonly (CardState | "none")[] };

const COLUMNS: Column[] = [
  { key: "backlog", title: "Backlog", states: ["none", "blocked", "held", "stale"] },
  { key: "todo", title: "Todo", states: ["ready", "rate_limited"] },
  { key: "doing", title: "In Progress", states: ["running", "verifying", "needs_owner", "failed"] },
  { key: "done", title: "Done", states: ["done"] },
];

/** Cards the engine is working on right now; highlighted on the kanban and the graph. */
function isActive(state: string | null): boolean {
  return state === "running" || state === "verifying";
}

/** Cards stopped until the owner decides something. */
function needsOwner(state: string | null): boolean {
  return state === "needs_owner" || state === "failed";
}

export function gateOpen(state: string | null): boolean {
  return state === "open" || state === "approved";
}

function cardColumn(state: CardState | null): string {
  return COLUMNS.find((c) => c.states.includes(state ?? "none"))!.key;
}

type Props = {
  order: readonly string[];
  data: ReadonlyMap<string, CardNodeData | GateNodeData>;
  updated: ReadonlyMap<string, string>;
  videoId: string;
  selected: string | null;
  onSelect: (id: string) => void;
};

/** A closed gate whose input is ready: it now waits for the owner, so it is in progress, not backlog. */
const GATE_WAITS_FOR: Record<GateName, { after: CardName; label: string }> = {
  draft: { after: "review", label: "초안 확정 기다림" },
  approval: { after: "upload", label: "공개 승인 기다림" },
};

function gateWaiting(d: GateNodeData, data: Props["data"]): boolean {
  const before = data.get(GATE_WAITS_FOR[d.gate].after);
  return !!before && "card" in before && before.state === "done" && !gateOpen(d.state);
}

export function Kanban({ order, data, updated, videoId, selected, onSelect }: Props) {
  const items = order.map((id) => {
    const d = data.get(id)!;
    const waiting = "gate" in d && gateWaiting(d, data);
    const column = "gate" in d ? (gateOpen(d.state) ? "done" : waiting ? "doing" : "backlog") : cardColumn(d.state);
    return { id, d, column, waiting };
  });
  const onKey = (id: string) => (e: KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelect(id);
    }
  };
  return (
    <div className="kanban" data-testid="kanban">
      {COLUMNS.map((col) => {
        const inCol = items.filter((i) => i.column === col.key);
        return (
          <div className={`kanban-col kanban-${col.key}`} key={col.key} data-testid="kanban-col" data-col={col.key}>
            <div className="kanban-col-head">
              <span className={`dot-state kanban-dot-${col.key}`} aria-hidden="true" />
              <span>{col.title}</span>
              <span className="muted">{inCol.length}</span>
            </div>
            <div className="kanban-col-body">
              {inCol.map(({ id, d, waiting }) => {
                const info = CARD_INFO["card" in d ? d.card : d.gate];
                const open = "gate" in d ? 0 : d.blockers.length;
                const active = "card" in d && isActive(d.state);
                const owner = waiting || ("card" in d && (needsOwner(d.state) || open > 0));
                return (
                  <div
                    className={`kanban-card${selected === id ? " is-selected" : ""}${active ? " is-active" : ""}${owner ? " is-owner" : ""}`}
                    key={id}
                    data-testid="kanban-card"
                    data-card={id}
                    role="button"
                    tabIndex={0}
                    aria-pressed={selected === id}
                    aria-label={`${info.name} 자세히 보기`}
                    onClick={() => onSelect(id)}
                    onKeyDown={onKey(id)}
                  >
                    <div className="kanban-card-head">
                      <span className="muted">{info.stage}</span>
                      <span className="muted">{ago(updated.get(id))}</span>
                    </div>
                    <div className="kanban-card-title">
                      {"gate" in d && <LockIcon open={col.key === "done"} />}
                      <span>{info.name}</span>
                    </div>
                    <div className="kanban-card-foot">
                      {"gate" in d ? (
                        waiting ? (
                          <span className="pill pill-warn" data-testid="gate-waiting">
                            {GATE_WAITS_FOR[d.gate].label}
                          </span>
                        ) : (
                          <span className="muted">{col.key === "done" ? "열림" : "잠김"}</span>
                        )
                      ) : (
                        <span className={`state state-${d.state ?? "none"}`}>
                          {active && <span className="pulse-dot" aria-hidden="true" />}
                          {d.state ? STATE_LABEL[d.state] : "-"}
                        </span>
                      )}
                      {"card" in d && needsOwner(d.state) && open === 0 && <span className="pill pill-warn">결정 필요</span>}
                      {"card" in d && d.attempt > 1 && <span className="muted">{attemptText(d.attempt)}</span>}
                      {open > 0 && (
                        <Link className="pill pill-warn" to={`/blockers/${videoId}`} onClick={(e) => e.stopPropagation()}>
                          결정 {open}
                        </Link>
                      )}
                    </div>
                  </div>
                );
              })}
              {inCol.length === 0 && <div className="kanban-empty muted">없음</div>}
            </div>
          </div>
        );
      })}
    </div>
  );
}
