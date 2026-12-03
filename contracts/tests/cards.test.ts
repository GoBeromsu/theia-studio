// IC0 / AC7 property test: contracts/cards.json has 16 cards, its inputs give the 22 order edges and 37 data
// edges of plan 4.2, the call budget of C11, and reproduce the re-run table of plan 4.5 rule 3 (12 rows).
import { describe, expect, it } from "vitest";
import { cardManifest, cardSpec, dataEdges, orderEdges, rerunSet, roleProducers, topologicalCards } from "../src/dag.ts";
import type { CardName, SelectionSlotPattern } from "../src/index.ts";
import { readJson } from "./helpers.ts";

const bundle = readJson<{ $defs: Record<string, { enum?: string[] }> }>("gen/bundle.schema.json");
const ALL_CARDS = bundle.$defs.CardName!.enum as CardName[];

// Plan 4.2, order edges, verbatim.
const PLAN_ORDER_EDGES = [
  "preflight->cut", "cut->audio", "cut->transcript",
  "transcript->captions", "transcript->motion", "transcript->thumbnail", "transcript->metadata",
  "audio->assemble", "captions->assemble", "motion->assemble",
  "assemble->review", "thumbnail->review", "metadata->review",
  "review->draft", "draft->render", "render->upload", "upload->listing", "upload->shorts",
  "listing->approval", "shorts->approval", "approval->publish", "publish->wrapup",
];

// Plan 4.2, data edges (receiving card <- producing card), verbatim.
const PLAN_DATA_EDGES: Record<string, string[]> = {
  cut: ["preflight"], transcript: ["cut"], audio: ["cut"], captions: ["transcript", "cut"], motion: ["transcript", "cut"],
  thumbnail: ["transcript"], metadata: ["transcript"], assemble: ["cut", "audio", "captions", "motion"],
  review: ["assemble", "captions", "thumbnail", "metadata"], render: ["assemble", "audio", "review"], upload: ["render"],
  listing: ["upload", "metadata", "thumbnail", "captions", "review"], shorts: ["upload", "render", "cut", "captions", "metadata"],
  publish: ["listing", "shorts", "metadata", "thumbnail"], wrapup: ["publish", "review"],
};

const EVERY_CARD_BUT_PREFLIGHT = ALL_CARDS.filter((c) => c !== "preflight");
const AFTER_ASSEMBLE: CardName[] = ["assemble", "review", "render", "upload", "listing", "shorts", "publish"];

// Plan 4.5 rule 3 table, verbatim (12 rows). wrapup is left out of the table rows because it re-runs after
// publish only when it had already run ("wrapup이 이미 돌았다면 모든 행에서 publish 뒤에 다시 돈다").
type Row = { label: string; trigger: { kind: "reorder"; card: CardName } | { kind: "selection"; slots: SelectionSlotPattern[] }; reruns: CardName[]; deleteReupload: boolean };
const PLAN_RERUN_TABLE: Row[] = [
  { label: "cut", trigger: { kind: "reorder", card: "cut" }, reruns: EVERY_CARD_BUT_PREFLIGHT, deleteReupload: true },
  { label: "transcript", trigger: { kind: "reorder", card: "transcript" }, reruns: ["transcript", "captions", "motion", "thumbnail", "metadata", "assemble", "review", "render", "upload", "listing", "shorts", "publish"], deleteReupload: true },
  { label: "audio", trigger: { kind: "reorder", card: "audio" }, reruns: ["audio", ...AFTER_ASSEMBLE], deleteReupload: true },
  { label: "captions", trigger: { kind: "reorder", card: "captions" }, reruns: ["captions", ...AFTER_ASSEMBLE], deleteReupload: true },
  { label: "motion", trigger: { kind: "reorder", card: "motion" }, reruns: ["motion", ...AFTER_ASSEMBLE], deleteReupload: true },
  { label: "metadata", trigger: { kind: "reorder", card: "metadata" }, reruns: ["metadata", "review", "listing", "shorts", "publish"], deleteReupload: false },
  { label: "thumbnail", trigger: { kind: "reorder", card: "thumbnail" }, reruns: ["thumbnail", "review", "listing", "publish"], deleteReupload: false },
  { label: "review", trigger: { kind: "reorder", card: "review" }, reruns: ["review", "render", "listing", "publish"], deleteReupload: false },
  { label: "shorts", trigger: { kind: "reorder", card: "shorts" }, reruns: ["shorts", "publish"], deleteReupload: true },
  { label: "wrapup", trigger: { kind: "reorder", card: "wrapup" }, reruns: ["wrapup"], deleteReupload: false },
  { label: "caption style / motion pick", trigger: { kind: "selection", slots: ["captions.style", "motion.seg.*"] }, reruns: AFTER_ASSEMBLE, deleteReupload: true },
  { label: "title / thumbnail pick", trigger: { kind: "selection", slots: ["meta.title", "thumbnail.pick"] }, reruns: ["listing", "publish"], deleteReupload: false },
];
const NON_REORDERABLE: CardName[] = ["preflight", "assemble", "render", "upload", "listing", "publish"];

const sorted = (xs: Iterable<string>) => [...xs].sort();

describe("cards.json shape", () => {
  it("has exactly the 16 cards of C11, each once", () => {
    expect(cardManifest.cards).toHaveLength(16);
    expect(sorted(cardManifest.cards.map((c) => c.name))).toEqual(sorted(ALL_CARDS));
  });

  it("assigns card owners as plan 5.1 (WS4a 6 + WS4b 3 + WS4c 4 + WS5b 3)", () => {
    const by = (ws: string) => sorted(cardManifest.cards.filter((c) => c.owner === ws).map((c) => c.name));
    expect(by("WS4a")).toEqual(sorted(["preflight", "cut", "transcript", "audio", "assemble", "render"]));
    expect(by("WS4b")).toEqual(sorted(["captions", "motion", "shorts"]));
    expect(by("WS4c")).toEqual(sorted(["metadata", "thumbnail", "review", "wrapup"]));
    expect(by("WS5b")).toEqual(sorted(["upload", "listing", "publish"]));
  });

  it("every role has one producer and every input role is produced (or is source.recording)", () => {
    const producers = roleProducers();
    const roleEnum = bundle.$defs.Role!.enum!;
    expect(sorted([...producers.keys(), "source.recording"])).toEqual(sorted(roleEnum));
    for (const card of cardManifest.cards) {
      for (const role of card.inputs.roles) {
        if (role !== "source.recording") expect(producers.has(role), `${card.name} <- ${role}`).toBe(true);
      }
      for (const out of card.outputs) {
        if (out.depends_on === "all") continue;
        const tokens = [...card.inputs.roles, ...card.inputs.selection_slots.map((s) => `slot:${s}`), ...card.inputs.order_settings.map((k) => `setting:${k}`)];
        for (const dep of out.depends_on) expect(tokens, `${card.name}.${out.role} depends_on ${dep}`).toContain(dep);
      }
    }
  });

  it("C11 special inputs: owner_edits only on cut, segments only on motion, selection slots on assemble and listing", () => {
    expect(cardManifest.cards.filter((c) => c.inputs.owner_edits).map((c) => c.name)).toEqual(["cut"]);
    expect(cardManifest.cards.filter((c) => c.inputs.reorder_segments).map((c) => c.name)).toEqual(["motion"]);
    expect(cardSpec("assemble").inputs.selection_slots).toEqual(["captions.style", "motion.seg.*"]);
    expect(cardSpec("listing").inputs.selection_slots).toEqual(["meta.title", "thumbnail.pick"]);
    expect(cardSpec("audio").inputs.order_settings).toEqual(["audio.loudness_target_lufs", "audio.denoise_strength", "audio.bgm"]);
  });
});

describe("DAG edges (plan 4.2)", () => {
  it("has the 22 order edges", () => {
    const edges = orderEdges().map((e) => `${e.from}->${e.to}`);
    expect(edges).toHaveLength(22);
    expect(sorted(edges)).toEqual(sorted(PLAN_ORDER_EDGES));
  });

  it("derives exactly the 37 data edges from inputs", () => {
    const edges = dataEdges().map((e) => `${e.from}->${e.to}`);
    const plan = Object.entries(PLAN_DATA_EDGES).flatMap(([to, froms]) => froms.map((from) => `${from}->${to}`));
    expect(plan).toHaveLength(37);
    expect(edges).toHaveLength(37);
    expect(sorted(edges)).toEqual(sorted(plan));
  });

  it("is acyclic and 18 nodes", () => {
    expect(topologicalCards()).toHaveLength(16);
    expect(cardManifest.cards.length + cardManifest.gates.length).toBe(18);
  });
});

describe("call budget (C11, 4.5 rule 9)", () => {
  it("nominal 16 and worst case 49 follow from the per-card calls", () => {
    const verify = (llm: boolean) => (llm ? 1 : 0);
    const nominal = cardManifest.cards.reduce((n, c) => n + c.work_calls + verify(c.verification.llm), 0);
    const worst = cardManifest.cards.reduce((n, c) => n + cardManifest.budget.max_attempts * (c.work_calls + verify(c.verification.llm)) + c.fallback_calls, 0);
    expect(cardManifest.cards.reduce((n, c) => n + c.work_calls, 0)).toBe(10);
    expect(cardManifest.cards.filter((c) => c.verification.llm)).toHaveLength(6);
    expect(nominal).toBe(16);
    expect(worst).toBe(49);
    expect(cardManifest.budget).toMatchObject({ nominal_calls: nominal, worst_case_calls: worst, order_alarm_calls: 30, order_cap_calls: 60, video_alarm_calls: 100 });
    expect(cardManifest.budget.order_cap_calls).toBeGreaterThan(worst);
  });
});

describe("re-run table (plan 4.5 rule 3) is reproduced by cards.json inputs", () => {
  it("has 12 rows and 6 non-reorderable cards", () => {
    expect(PLAN_RERUN_TABLE).toHaveLength(12);
    const reorderable = PLAN_RERUN_TABLE.flatMap((r) => (r.trigger.kind === "reorder" ? [r.trigger.card] : []));
    expect(sorted([...reorderable, ...NON_REORDERABLE])).toEqual(sorted(ALL_CARDS));
  });

  for (const row of PLAN_RERUN_TABLE) {
    const triggers = row.trigger.kind === "reorder" ? [{ kind: "reorder" as const, card: row.trigger.card }] : row.trigger.slots.map((slot) => ({ kind: "selection" as const, slot }));
    for (const trigger of triggers) {
      const label = trigger.kind === "reorder" ? trigger.card : trigger.slot;
      it(`row "${row.label}" (${label})`, () => {
        const result = rerunSet(trigger);
        const withoutWrapup = result.cards.filter((c) => c !== "wrapup");
        const expected = row.reruns.filter((c) => c !== "wrapup");
        expect(sorted(withoutWrapup)).toEqual(sorted(expected));
        // wrapup follows publish whenever publish re-runs, and it is the row itself for a wrapup re-order.
        expect(result.cards.includes("wrapup")).toBe(result.cards.includes("publish") || row.reruns.includes("wrapup"));
        expect(result.needsDeleteReupload).toBe(row.deleteReupload);
      });
    }
  }

  it("non-reorderable cards are exactly accepts_reorder=false and are refused (409)", () => {
    expect(sorted(cardManifest.cards.filter((c) => !c.accepts_reorder).map((c) => c.name))).toEqual(sorted(NON_REORDERABLE));
    for (const card of NON_REORDERABLE) expect(() => rerunSet({ kind: "reorder", card })).toThrow(/409/);
    const routes = readJson<{ routes: { method: string; path: string; errors: { status: number }[] }[] }>("routes.json");
    const reorder = routes.routes.find((r) => r.method === "POST" && r.path === "/cards/:id/reorder");
    expect(reorder?.errors.map((e) => e.status)).toEqual(expect.arrayContaining([400, 409]));
  });

  it("property: for every reorderable card, a card re-runs iff it receives a changed role (early cutoff)", () => {
    for (const spec of cardManifest.cards.filter((c) => c.accepts_reorder)) {
      const result = rerunSet({ kind: "reorder", card: spec.name });
      const changed = new Set<string>(result.changedRoles);
      for (const other of cardManifest.cards) {
        if (other.name === spec.name) continue;
        const receivesChange = other.inputs.roles.some((r) => changed.has(r));
        expect(result.cards.includes(other.name), `${spec.name} -> ${other.name}`).toBe(receivesChange);
      }
      for (const out of spec.outputs) expect(changed.has(out.role)).toBe(true);
    }
  });

  it("metadata or thumbnail changes never re-render or re-upload (review.media_verdict copied byte for byte)", () => {
    for (const card of ["metadata", "thumbnail"] as const) {
      const r = rerunSet({ kind: "reorder", card });
      expect(r.changedRoles).not.toContain("review.media_verdict");
      expect(r.cards).not.toContain("render");
      expect(r.cards).not.toContain("upload");
    }
  });
});
