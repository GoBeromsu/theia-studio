// C11/C5 reference computations over contracts/cards.json: order edges, data edges, and the re-run set of a
// re-order or selection change (4.5 rule 3). The engine (WS1) must agree with these; the IC0 property test
// checks them against the plan's re-run table.
import manifestJson from "../cards.json" with { type: "json" };
import type { CardManifest, CardName, CardSpec, DagNode, Role, SelectionSlotPattern } from "../gen/ts/index.ts";

export const cardManifest = manifestJson as unknown as CardManifest;

export function cardSpec(name: CardName, manifest: CardManifest = cardManifest): CardSpec {
  const spec = manifest.cards.find((c) => c.name === name);
  if (!spec) throw new Error(`unknown card ${name}`);
  return spec;
}

/** The card producing each role. source.recording has no producer. */
export function roleProducers(manifest: CardManifest = cardManifest): Map<Role, CardName> {
  const producers = new Map<Role, CardName>();
  for (const card of manifest.cards) {
    for (const out of card.outputs) {
      const prev = producers.get(out.role);
      if (prev) throw new Error(`role ${out.role} produced by both ${prev} and ${card.name}`);
      producers.set(out.role, card.name);
    }
  }
  return producers;
}

/** Order edges (when a node may start): card.after and gate.after. */
export function orderEdges(manifest: CardManifest = cardManifest): { from: DagNode; to: DagNode }[] {
  const edges: { from: DagNode; to: DagNode }[] = [];
  for (const card of manifest.cards) for (const from of card.after) edges.push({ from, to: card.name });
  for (const gate of manifest.gates) for (const from of gate.after) edges.push({ from, to: gate.name });
  return edges;
}

/** Data edges as unique (consumer <- producer) card pairs derived from inputs.roles. */
export function dataEdges(manifest: CardManifest = cardManifest): { from: CardName; to: CardName }[] {
  const producers = roleProducers(manifest);
  const seen = new Set<string>();
  const edges: { from: CardName; to: CardName }[] = [];
  for (const card of manifest.cards) {
    for (const role of card.inputs.roles) {
      const from = producers.get(role);
      if (!from) continue;
      const key = `${from}->${card.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ from, to: card.name });
    }
  }
  return edges;
}

/** Cards in an order consistent with both order and data edges (throws on a cycle). */
export function topologicalCards(manifest: CardManifest = cardManifest): CardName[] {
  const nodes: DagNode[] = [...manifest.cards.map((c) => c.name), ...manifest.gates.map((g) => g.name)];
  const edges = [...orderEdges(manifest), ...dataEdges(manifest)];
  const indegree = new Map<DagNode, number>(nodes.map((n) => [n, 0]));
  for (const e of edges) indegree.set(e.to, (indegree.get(e.to) ?? 0) + 1);
  const queue = nodes.filter((n) => indegree.get(n) === 0);
  const order: DagNode[] = [];
  while (queue.length > 0) {
    const n = queue.shift()!;
    order.push(n);
    for (const e of edges) {
      if (e.from !== n) continue;
      const d = indegree.get(e.to)! - 1;
      indegree.set(e.to, d);
      if (d === 0) queue.push(e.to);
    }
  }
  if (order.length !== nodes.length) throw new Error("cards.json has a cycle");
  const cardNames = new Set<DagNode>(manifest.cards.map((c) => c.name));
  return order.filter((n): n is CardName => cardNames.has(n));
}

function inputTokens(card: CardSpec): string[] {
  return [
    ...card.inputs.roles,
    ...card.inputs.selection_slots.map((s) => `slot:${s}`),
    ...card.inputs.order_settings.map((k) => `setting:${k}`),
  ];
}

export type RerunTrigger = { kind: "reorder"; card: CardName } | { kind: "selection"; slot: SelectionSlotPattern };

export interface RerunResult {
  /** Cards that run again, in topological order. */
  cards: CardName[];
  /** Roles whose bytes change (early cutoff, C5: unchanged roles stop propagation). */
  changedRoles: Role[];
  /** An already uploaded long video or short is replaced, so a delete_reupload confirmation is needed. */
  needsDeleteReupload: boolean;
}

/**
 * Follow C11 inputs from the trigger: a card re-runs when any input it receives changed; each of its outputs
 * changes only when an input in that output's depends_on changed. A re-ordered card regenerates every output.
 * wrapup appears whenever publish or review re-runs; the plan's table leaves it out because wrapup only re-runs
 * after publish when it had already run.
 */
export function rerunSet(trigger: RerunTrigger, manifest: CardManifest = cardManifest): RerunResult {
  const changed = new Set<string>();
  const rerun = new Set<CardName>();
  if (trigger.kind === "reorder") {
    const spec = cardSpec(trigger.card, manifest);
    if (!spec.accepts_reorder) throw new Error(`card ${trigger.card} does not accept re-orders (409)`);
    rerun.add(spec.name);
    for (const out of spec.outputs) changed.add(out.role);
  } else {
    changed.add(`slot:${trigger.slot}`);
  }
  for (const name of topologicalCards(manifest)) {
    if (rerun.has(name)) continue;
    const spec = cardSpec(name, manifest);
    const tokens = inputTokens(spec);
    if (!tokens.some((t) => changed.has(t))) continue;
    rerun.add(name);
    for (const out of spec.outputs) {
      const deps = out.depends_on === "all" ? tokens : out.depends_on;
      if (deps.some((t) => changed.has(t))) changed.add(out.role);
    }
  }
  const order = topologicalCards(manifest);
  const changedRoles = [...changed].filter((t) => !t.includes(":")) as Role[];
  return {
    cards: order.filter((c) => rerun.has(c)),
    changedRoles,
    needsDeleteReupload: changed.has("yt.video_id") || changed.has("yt.shorts_ids"),
  };
}
