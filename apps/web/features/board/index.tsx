// /board: a Linear-style kanban of the cards by status, then the fixed card DAG of one video (plan 4.2, AC2). 18 nodes and 22 order edges by default, plus the 37 data
// edges with "데이터 보기". Card and gate states are live from GET /videos/:id/cards and SSE card.state/gate.state.
// There is no way to create cards or edit edges.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Background, MarkerType, ReactFlow, useNodesState, type Edge } from "@xyflow/react";
import { Route, Routes, useParams } from "react-router";
import type { CardBoard, CardName, CardState, GateName, VideoList } from "@studio/contracts";
import { useApi } from "../../src/lib/useApi.ts";
import { useSseEvent } from "../../src/lib/sse.tsx";
import { VideoPicker } from "../../src/lib/VideoPicker.tsx";
import { fromOpenBlocker, isOpen } from "../blockers/model.ts";
import { useLiveBlockers } from "../blockers/useLiveBlockers.ts";
import { BOARD_NODES, CARD_NAMES, DATA_EDGES, GATE_NAMES, ORDER_EDGES, type BoardEdgeSpec } from "./layout.ts";
import { CardPanel } from "./CardPanel.tsx";
import { Kanban } from "./Kanban.tsx";
import { OwnerChoice } from "./OwnerChoice.tsx";
import { nodeTypes, type CardFlowNode, type CardNodeData, type GateFlowNode, type GateNodeData } from "./nodes.tsx";

type CardLive = { state: CardState; attempt: number };

// Order of the issue cards inside each kanban column: pipeline order, gates where they sit in the flow.
const KANBAN_ORDER = ["preflight", "cut", "audio", "transcript", "captions", "motion", "thumbnail", "metadata", "assemble", "review", "draft", "render", "upload", "listing", "shorts", "approval", "publish", "wrapup"];

type BoardFlowNode = CardFlowNode | GateFlowNode;

const INITIAL_NODES: BoardFlowNode[] = BOARD_NODES.map((spec): BoardFlowNode => {
  const common = { id: spec.id, position: spec.position, draggable: false, connectable: false, deletable: false, selectable: false };
  return spec.kind === "gate"
    ? { ...common, type: "gate", data: { gate: spec.id as GateName, state: null } }
    : { ...common, type: "card", data: { card: spec.id as CardName, state: null, attempt: 0, blockers: [] } };
});

function toEdge(spec: BoardEdgeSpec): Edge {
  const data = spec.kind === "data";
  return {
    id: spec.id,
    source: spec.source,
    target: spec.target,
    focusable: false,
    deletable: false,
    selectable: false,
    className: `edge-${spec.kind}`,
    markerEnd: { type: MarkerType.ArrowClosed },
    style: data ? { stroke: "var(--accent)", strokeDasharray: "4 3", strokeWidth: 1 } : { stroke: "var(--text-3)", strokeWidth: 1.5 },
  };
}

function VideoBoard() {
  const { videoId = "" } = useParams();
  const board = useApi<CardBoard>(`/videos/${videoId}/cards`);
  const videos = useApi<VideoList>("/videos");
  const video = videos.data?.videos.find((v) => v.id === videoId);
  const [showData, setShowData] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const toggle = useCallback((id: string) => setSelected((s) => (s === id ? null : id)), []);
  const close = useCallback(() => setSelected(null), []);
  // A card stopped for the owner with no question to answer opens the choice popup instead of the side panel.
  const [choice, setChoice] = useState<CardName | null>(null);
  const closeChoice = useCallback(() => setChoice(null), []);
  const [cardLive, setCardLive] = useState<Partial<Record<CardName, CardLive>>>({});
  const [gateLive, setGateLive] = useState<Partial<Record<GateName, string>>>({});

  const seed = useMemo(() => board.data?.cards.flatMap((c) => c.open_blockers.map((o) => fromOpenBlocker(c.card, o))) ?? null, [board.data]);
  const blockers = useLiveBlockers(videoId, seed);

  useSseEvent((event) => {
    if (event.video_id !== videoId) return;
    if (event.type === "card.state") setCardLive((m) => ({ ...m, [event.card]: { state: event.to, attempt: event.attempt } }));
    if (event.type === "gate.state") setGateLive((m) => ({ ...m, [event.gate]: event.state }));
  });

  const nodeData = useMemo(() => {
    const cards = new Map(board.data?.cards.map((c) => [c.card, c]) ?? []);
    const gates = new Map(board.data?.gates.map((g) => [g.gate, g.state]) ?? []);
    const data = new Map<string, CardNodeData | GateNodeData>();
    for (const gate of GATE_NAMES) data.set(gate, { gate, state: gateLive[gate] ?? gates.get(gate) ?? null });
    for (const card of CARD_NAMES) {
      const view = cards.get(card);
      const live = cardLive[card];
      data.set(card, {
        card,
        state: live?.state ?? view?.state ?? null,
        attempt: live?.attempt ?? view?.attempt ?? 0,
        blockers: blockers.filter((b) => b.card === card && isOpen(b)),
      });
    }
    return data;
  }, [board.data, cardLive, gateLive, blockers]);

  // Nodes live in React Flow state so the measured sizes it reports (onNodesChange) survive data updates; without
  // them edges of re-created nodes are not drawn.
  const [nodes, setNodes, onNodesChange] = useNodesState<BoardFlowNode>(INITIAL_NODES);
  useEffect(() => {
    setNodes((current) => current.map((n) => ({ ...n, data: nodeData.get(n.id)! }) as BoardFlowNode));
  }, [nodeData, setNodes]);

  const edges = useMemo(() => (showData ? [...ORDER_EDGES, ...DATA_EDGES] : ORDER_EDGES).map(toEdge), [showData]);

  const open = (id: string) => {
    const d = nodeData.get(id);
    if (d && "card" in d && d.state === "needs_owner" && d.blockers.length === 0) {
      setChoice(d.card);
      void board.reload();
    } else toggle(id);
  };

  const updated = new Map(board.data?.cards.map((c) => [c.card as string, c.updated_at]) ?? []);
  const doneCount = CARD_NAMES.filter((c) => (nodeData.get(c) as CardNodeData).state === "done").length;

  return (
    <section className={selected ? "board-with-panel" : undefined}>
      <h1 className="page-title board-title">{video ? (video.title ?? video.source.path.split("/").pop()) : "보드"}</h1>
      <div className="page-head">
        <div className="page-head-main">
          <span className="progress-text">
            카드 {doneCount}/{CARD_NAMES.length} 완료
          </span>
          <span className="progress" aria-hidden="true">
            <span style={{ width: `${(doneCount / CARD_NAMES.length) * 100}%` }} />
          </span>
        </div>
      </div>
      {board.error && <p role="alert">{board.error}</p>}
      <Kanban order={KANBAN_ORDER} data={nodeData} updated={updated} videoId={videoId} selected={selected} onSelect={open} />
      <div className="toolbar">
        <span className="toolbar-title">흐름도</span>
        <span className="muted" data-testid="edge-count">
          순서 연결 {ORDER_EDGES.length}개{showData ? ` + 데이터 연결 ${DATA_EDGES.length}개` : ""}
        </span>
        <label className="check">
          <input type="checkbox" checked={showData} onChange={(e) => setShowData(e.target.checked)} data-testid="toggle-data-edges" /> 데이터 보기
        </label>
      </div>
      <div className="board-canvas" data-testid="board">
        <ReactFlow
          nodes={nodes}
          onNodesChange={onNodesChange}
          edges={edges}
          onNodeClick={(_, node) => open(node.id)}
          nodeTypes={nodeTypes}
          nodesDraggable={false}
          nodesConnectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          elementsSelectable={false}
          deleteKeyCode={null}
          selectionKeyCode={null}
          multiSelectionKeyCode={null}
          fitView
          fitViewOptions={{ padding: 0.08, maxZoom: 1 }}
          minZoom={0.3}
          maxZoom={1.5}
          panOnScroll
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={16} size={1} />
        </ReactFlow>
      </div>
      {selected && (
        <CardPanel
          id={selected}
          data={nodeData.get(selected)!}
          view={board.data?.cards.find((c) => c.card === selected)}
          videoId={videoId}
          onClose={close}
        />
      )}
      {choice && (
        <OwnerChoice
          id={choice}
          view={board.data?.cards.find((c) => c.card === choice)}
          onRetried={() => {
            setChoice(null);
            void board.reload();
          }}
          onDetails={() => {
            setChoice(null);
            setSelected(choice);
          }}
          onClose={closeChoice}
        />
      )}
    </section>
  );
}

export default function BoardScreen() {
  return (
    <Routes>
      <Route index element={<VideoPicker basePath="/board" heading="보드" />} />
      <Route path=":videoId" element={<VideoBoard />} />
    </Routes>
  );
}
