// The two graphs the scheduler walks (plan 4.2, C11): 22 order edges (card.after + gate.after) decide when a node
// may start; 37 data edges (derived from cards.json inputs.roles) decide what goes stale (C5).
import { cardManifest, cardSpec, dataEdges, orderEdges, roleProducers, topologicalCards } from "@studio/contracts";
import type { CardName, CardSpec, DagNode, GateName, Role, SelectionSlot, SelectionSlotPattern } from "@studio/contracts";

export const CARD_NAMES: readonly CardName[] = topologicalCards();
export const GATE_NAMES: readonly GateName[] = cardManifest.gates.map((g) => g.name);
export const ORDER_EDGES: readonly { from: DagNode; to: DagNode }[] = orderEdges();
export const DATA_EDGES: readonly { from: CardName; to: CardName }[] = dataEdges();
export const PRODUCERS: ReadonlyMap<Role, CardName> = roleProducers();

export const spec = (name: CardName): CardSpec => cardSpec(name);

export const isGate = (node: DagNode): node is GateName => (GATE_NAMES as readonly string[]).includes(node);

/** Order predecessors of a node (cards and gates). */
export function orderPredecessors(node: DagNode): DagNode[] {
  return ORDER_EDGES.filter((e) => e.to === node).map((e) => e.from);
}

/** Cards producing a role this card receives (C11 inputs.roles). */
export function dataProducers(card: CardName): CardName[] {
  return DATA_EDGES.filter((e) => e.to === card).map((e) => e.from);
}

/** Every card upstream of this one through data edges (producers, their producers, ...). */
export function dataAncestors(card: CardName): CardName[] {
  const seen = new Set<CardName>();
  const walk = (c: CardName): void => {
    for (const p of dataProducers(c)) {
      if (seen.has(p)) continue;
      seen.add(p);
      walk(p);
    }
  };
  walk(card);
  return CARD_NAMES.filter((c) => seen.has(c));
}

/** Cards receiving a role this card produces. */
export function dataConsumers(card: CardName): CardName[] {
  return DATA_EDGES.filter((e) => e.from === card).map((e) => e.to);
}

/** upload, listing and shorts may be held (C5 held, state-machine.json only_cards). */
export const HOLDABLE: ReadonlySet<CardName> = new Set<CardName>(["upload", "listing", "shorts"]);

/** Cards given the PublishingPort in their CardContext (C8). */
export const PUBLISHING_CARDS: ReadonlySet<CardName> = new Set<CardName>(["upload", "listing", "publish", "shorts"]);

export function slotPattern(slot: SelectionSlot): SelectionSlotPattern {
  return slot.startsWith("motion.seg.") ? "motion.seg.*" : (slot as SelectionSlotPattern);
}

/** Cards that receive a selection slot (C11 inputs.selection_slots): assemble and listing. */
export function cardsReceivingSlot(slot: SelectionSlot): CardName[] {
  const pattern = slotPattern(slot);
  return cardManifest.cards.filter((c) => c.inputs.selection_slots.includes(pattern)).map((c) => c.name);
}

export function topoIndex(card: CardName): number {
  return CARD_NAMES.indexOf(card);
}
