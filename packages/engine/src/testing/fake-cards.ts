// Fake CardRunners (C8) for all 16 cards, used until W0b's cards/* stubs land. Each run writes one JSON file per
// C11 output role whose content is a pure function of the inputs that role depends_on (plus selections, order
// settings, owner edits and the re-order note), so the engine's early cutoff can be observed: a role whose
// dependencies did not change keeps its sha256. Upload, listing and publish call PublishingPort like the real
// cards will; the fake replayer log in fake-publishing.ts records those calls.
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { canonicalJson, hardBlockerId, sha256Hex } from "@studio/contracts/canonical";
import { cardSpec, type CardContext, type CardName, type CardOutput, type CardRunner, type CheckRow, type HardBlocker, type MediaTools, type Role } from "@studio/contracts";
import { CARD_NAMES } from "../manifest.ts";
import { writeAtomic } from "../files.ts";
import { consume, type FakeScript } from "./script.ts";

const STRICT_OK = { type: "object", additionalProperties: false, required: ["ok"], properties: { ok: { type: "boolean" } } } as const;

function roleBody(card: CardName, role: Role, base: Record<string, unknown>, ctx: CardContext, script: FakeScript): Record<string, unknown> {
  const h = sha256Hex(canonicalJson(base)).slice(0, 9);
  if (["captions.candidates", "motion.candidates", "thumb.candidates", "meta.candidates"].includes(role)) {
    const slots = card === "captions" ? [["captions.style", "cs_1", "cs_2"]] : card === "motion" ? [["motion.seg.1", "mc_1_a", "mc_1_b"], ["motion.seg.2", "mc_2_a", "mc_2_b"]] : card === "thumbnail" ? [["thumbnail.pick", "th_1", "th_2"]] : [["meta.title", "mt_1", "mt_2"]];
    return { schema: "candidates/1", card, slots: slots.map(([slot, ...ids]) => ({ slot, candidates: ids.map((candidate_id) => ({ candidate_id, label: candidate_id, preview: { path: `cards/${card}/${role}.preview.json`, sha256: sha256Hex(canonicalJson(base)) } })) })), payload: base };
  }
  switch (role) {
    case "edl.base":
      return { ...base, segments: [{ id: "seg_1" }, { id: "seg_2" }, { id: "seg_3" }], removed: [{ id: "rm_1" }, { id: "rm_2" }] };
    case "edl.captions":
      return { ...base, styles: [{ id: "cs_1", label: "Clean" }, { id: "cs_2", label: "Bold" }] };
    case "edl.overlays":
      return {
        ...base,
        segments: [1, 2].map((seg) => ({ seg, candidates: [{ candidate_id: `mc_${seg}_a`, label: `Seg ${seg} A` }, { candidate_id: `mc_${seg}_b`, label: `Seg ${seg} B` }] })),
      };
    case "yt.shorts_ids":
      return { schema: "yt-shorts-ids/1", shorts: Array.from({ length: script.shortsCount }, (_, i) => ({ window_id: `sw_${i + 1}`, youtube_video_id: `s${i}${h}`.slice(0, 11).padEnd(11, "x"), file_sha256: sha256Hex(canonicalJson(base)) })) };
    default:
      void card;
      void ctx;
      return base;
  }
}

async function readRole(ctx: CardContext, role: Role): Promise<Record<string, unknown>> {
  const input = ctx.inputs[role];
  if (!input) throw new Error(`${ctx.card}: missing input ${role}`);
  return JSON.parse(await readFile(input.path, "utf8")) as Record<string, unknown>;
}

function fakeCard(card: CardName, script: FakeScript): CardRunner {
  const s = cardSpec(card);
  return {
    async run(ctx) {
      const delay = script.delayMs[card];
      if (delay) await sleep(delay, undefined, { signal: ctx.signal });
      const gate = script.gates[card];
      if (gate) await gate;
      if (consume(script.runErrors, card)) throw new Error(`fake ${card} crashed`);
      let calls = 0;
      for (let i = 0; i < s.work_calls; i++) {
        await ctx.callWorker({ prompt: `fake ${card} work`, outputSchema: STRICT_OK });
        calls++;
      }
      const dir = join(ctx.dataDir, "cards", card);
      await mkdir(dir, { recursive: true });

      // Publishing side effects (fake replayer log) and the ids they return.
      const published: Partial<Record<Role, unknown>> = {};
      if (card === "upload") {
        const id = await ctx.publishing!.write.insertVideoPrivate(ctx.inputs["video.final"]!.path, { title: "fake", description: "", tags: [], categoryId: "22", defaultLanguage: "ko", madeForKids: false }, `sx-${ctx.videoId}`, { resumableUri: null, onSession: async () => {} });
        published["yt.video_id"] = id;
      }
      if (card === "listing") {
        const { id } = (await readRole(ctx, "yt.video_id")) as { id: string };
        await ctx.publishing!.write.updateListing(id, { title: ctx.selections.find((x) => x.slot === "meta.title")?.value ?? "mt_1", description: "", tags: [], localizations: {} });
      }
      if (card === "publish") {
        const token = await ctx.publishing!.requireApproved(ctx.videoId, "set_privacy");
        const { id } = (await readRole(ctx, "yt.listing")) as { id: string };
        await ctx.publishing!.write.setPrivacy(id, "public", token);
        published["yt.published"] = id;
      }

      const outputs: CardOutput["outputs"] = [];
      for (const o of s.outputs) {
        const deps = o.depends_on === "all" ? s.inputs.roles : o.depends_on.filter((d): d is Role => !d.includes(":"));
        const base: Record<string, unknown> = {
          fake: `${card}/${o.role}`,
          inputs: Object.fromEntries(deps.map((r) => [r, ctx.inputs[r]?.sha256 ?? null])),
        };
        if (o.depends_on === "all") {
          base.selections = ctx.selections;
          base.order_settings = Object.fromEntries(s.inputs.order_settings.map((k) => [k, ctx.orderSettings[k.slice("audio.".length) as keyof typeof ctx.orderSettings]]));
          base.owner_edits = ctx.ownerEdits.map((e) => ({ kind: e.kind, target_id: e.target_id, note: e.note }));
          base.reorder = ctx.reorder;
        }
        // A re-order of this card changes every role it produces (C11 rerunSet treats them all as changed).
        if (ctx.reorder) base.reorder = ctx.reorder;
        if (published[o.role] !== undefined) base.id = published[o.role];
        if (o.role === "yt.listing") base.id = ((await readRole(ctx, "yt.video_id")) as { id: string }).id;
        const body = roleBody(card, o.role, base, ctx, script);
        if (body.schema === "candidates/1") await writeAtomic(join(ctx.dataDir, `cards/${card}/${o.role}.preview.json`), canonicalJson(base));
        const rel = `cards/${card}/${o.role}.json`;
        const text = canonicalJson(body);
        await writeAtomic(join(ctx.dataDir, rel), text);
        outputs.push({ role: o.role, path: rel, sha256: sha256Hex(text) });
      }
      const blockers: HardBlocker[] = [];
      for (const b of script.blockers[card] ?? []) {
        if (b.when && !b.when()) continue;
        const target = outputs.find((x) => x.role === b.role)!;
        blockers.push({ id: hardBlockerId(card, b.scope, b.rule, target.sha256), scope: b.scope, rule: b.rule, target: { role: b.role, sha256: target.sha256 }, detail: `fake ${b.rule}` });
      }
      await mkdir(dirname(join(dir, "checks.json")), { recursive: true });
      return {
        schema: "card-output/1",
        video_id: ctx.videoId,
        card,
        attempt: ctx.attempt,
        status: "passed",
        outputs,
        checks: { machine: `cards/${card}/checks.json`, verdict: s.verification.llm ? `cards/${card}/verdict.json` : null },
        defaults_taken: [],
        hard_blockers: blockers,
        usage: { calls, wait_ms: 0 },
      };
    },
    async machineChecks(_ctx, out): Promise<CheckRow[]> {
      const fail = consume(script.machineFailures, card);
      return [{ id: `fake.${card}.files`, pass: !fail, severity: fail ? "blocker" : "minor", detail: fail ? `${out.outputs.length} files, one broken` : `${out.outputs.length} files`, evidence: null }];
    },
  };
}

export function fakeCards(script: FakeScript): Record<CardName, CardRunner> {
  return Object.fromEntries(CARD_NAMES.map((n) => [n, fakeCard(n, script)])) as Record<CardName, CardRunner>;
}

/** Media tools are not called by the fake cards; any call is an error result (C9 exit 1). */
export const noMediaTools: MediaTools = {
  async run(name) {
    return { exitCode: 1, error: `media tool ${name} is not available in the fake kit` };
  },
};
