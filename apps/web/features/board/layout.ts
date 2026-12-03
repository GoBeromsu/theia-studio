// Fixed board geometry of plan 4.2: 16 cards + 2 gate nodes, order edges by default, the 37 data edges computed
// from contracts/cards.json inputs behind the "데이터 보기" toggle. Nothing here is editable by the owner.
import { cardManifest, dataEdges, orderEdges, type CardName, type DagNode, type GateName } from "@studio/contracts";

const COL = 178;
const ROW = 96;

/** Column/row of every node, following the plan 4.2 drawing left to right. */
const GRID: Record<DagNode, [number, number]> = {
  preflight: [0, 0],
  cut: [1, 0],
  audio: [2, 0],
  transcript: [2, 1],
  captions: [3, 1],
  motion: [3, 2],
  thumbnail: [3, 3],
  metadata: [3, 4],
  assemble: [4, 1],
  review: [5, 3],
  draft: [6, 3],
  render: [7, 3],
  upload: [8, 3],
  listing: [9, 3],
  shorts: [9, 5], // one row lower than metadata so a listing card with open blockers does not cover it
  approval: [10, 3],
  publish: [11, 3],
  wrapup: [12, 3],
};

export interface BoardNodeSpec {
  id: DagNode;
  kind: "card" | "gate";
  position: { x: number; y: number };
}

export interface BoardEdgeSpec {
  id: string;
  kind: "order" | "data";
  source: DagNode;
  target: DagNode;
}

export const CARD_NAMES: readonly CardName[] = cardManifest.cards.map((c) => c.name);
export const GATE_NAMES: readonly GateName[] = cardManifest.gates.map((g) => g.name);

export const BOARD_NODES: readonly BoardNodeSpec[] = [
  ...CARD_NAMES.map((id) => ({ id, kind: "card" as const })),
  ...GATE_NAMES.map((id) => ({ id, kind: "gate" as const })),
].map((n) => {
  const cell = GRID[n.id];
  return { ...n, position: { x: cell[0] * COL, y: cell[1] * ROW } };
});

export const ORDER_EDGES: readonly BoardEdgeSpec[] = orderEdges().map((e) => ({
  id: `order:${e.from}->${e.to}`,
  kind: "order",
  source: e.from,
  target: e.to,
}));

export const DATA_EDGES: readonly BoardEdgeSpec[] = dataEdges().map((e) => ({
  id: `data:${e.from}->${e.to}`,
  kind: "data",
  source: e.from,
  target: e.to,
}));
