// C7 fake server for the web app e2e tests (WS6a, WS6b): every REST route of contracts/routes.json and the SSE
// stream GET /events, answered from contracts/fixtures/server/world.json only. Request bodies are validated
// against the route's request schema (400 ApiError), every response body against its response schema (a
// mismatch is a fake-server bug and answers 500), every SSE event against SseEvent. State changes are kept in
// memory; /__fake/* control routes reset the world, emit events and replay scripted SSE sequences.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { join } from "node:path";
import { cardManifest, cardSpec, rerunSet } from "@studio/contracts";
import type {
  ApiError,
  ApprovalGateState,
  CardName,
  CardState,
  CardView,
  DraftGateAction,
  EntityId,
  InsightChannel,
  InsightJob,
  InsightJobKind,
  Order,
  OrderCreate,
  RouteList,
  RouteSpec,
  Selection,
  SelectionSlotPattern,
  SseEvent,
  Video,
  VideoId,
} from "@studio/contracts";
import { PLACEHOLDER_MARKER, validatorFor, validatorForRef } from "@studio/workers-fake";
import { REPO_ROOT, loadScript, loadWorld, openBlocker, scriptNames, type FakeServerWorld, type ScriptEvent, type SseScriptStep } from "./world.ts";

type Route = RouteSpec;

export const ROUTES: Route[] = (JSON.parse(readFileSync(join(REPO_ROOT, "contracts", "routes.json"), "utf8")) as RouteList).routes;

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const notFound = (what: string) => new HttpError(404, "not_found", `${what} not found`);
const conflict = (code: string, message: string) => new HttpError(409, code, message);

interface Req {
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
}

type Handler = (req: Req) => unknown;

const compile = (path: string) => new RegExp(`^${path.replace(/\*/g, "(?<file>.+)").replace(/:([a-z_]+)/g, "(?<$1>[^/]+)")}$`);

export interface FakeServerOptions {
  port?: number;
  host?: string;
  /** A contract-shaped scenario for consumers testing a particular screen state. */
  world?: FakeServerWorld;
}

export interface FakeServer {
  url: string;
  server: Server;
  /** Emits events (seq assigned, applied to the state, validated); returns them with seq. */
  emit(events: ScriptEvent[]): SseEvent[];
  /** Replays contracts/fixtures/server/sse/<name>.json; speed 0 = no delays. */
  replay(name: string, speed?: number): Promise<SseEvent[]>;
  /** Resets the state to world.json and clears the event log. */
  reset(): void;
  readonly events: readonly SseEvent[];
  /** Response bodies that failed their schema (should stay empty). */
  readonly schemaFailures: readonly string[];
  close(): Promise<void>;
}

export function isPlaceholder(raw: Buffer): boolean {
  if (raw[0] !== 0x7b) return false;
  try {
    return (JSON.parse(raw.toString("utf8")) as { fixture?: unknown }).fixture === PLACEHOLDER_MARKER;
  } catch {
    return false;
  }
}

/** A 32x18 RGB PNG in one colour taken from the sha256 of the placeholder. */
export function placeholderPng(raw: Buffer): Buffer {
  const [r, g, b] = createHash("sha256").update(raw).digest();
  const width = 32;
  const height = 18;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3).map((_, i) => [r!, g!, b!][i % 3]!)]);
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "ascii"), data])));
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}

export async function startFakeServer(opts: FakeServerOptions = {}): Promise<FakeServer> {
  const initialWorld = opts.world ?? loadWorld();
  let w: FakeServerWorld = structuredClone(initialWorld);
  let clock = Date.parse(w.now);
  let counter = 0;
  let seq = 0;
  let log: SseEvent[] = [];
  const schemaFailures: string[] = [];
  let requests: { method: string; path: string; body: unknown }[] = [];
  const clients = new Set<{ res: ServerResponse; videoId: string | null }>();

  const now = () => new Date((clock += 1000)).toISOString().replace(".000Z", "Z");
  const newId = (prefix: string): EntityId => `${prefix}_01JW0F${String(++counter).padStart(20, "0")}`;
  const video = (id: string): Video => {
    const v = w.videos.find((x) => x.id === id);
    if (!v) throw notFound(`video ${id}`);
    return v;
  };
  const cardView = (videoId: VideoId, card: CardName): CardView => w.boards[videoId]!.cards.find((c) => c.card === card)!;
  const gates = (v: Video) => [
    { gate: "draft" as const, state: v.draft_gate.state },
    { gate: "approval" as const, state: v.approval_gate },
  ];
  const setCardState = (videoId: VideoId, card: CardName, to: CardState, attempt?: number) => {
    const c = cardView(videoId, card);
    const from = c.state;
    c.state = to;
    if (attempt !== undefined) c.attempt = attempt;
    c.updated_at = now();
    return from;
  };
  const recomputeApproval = (videoId: VideoId): void => {
    const v = video(videoId);
    const bundle = w.bundles[videoId];
    if (!bundle || v.approval_gate === "approved" || v.approval_gate === "waiting") return;
    const open = w.blockers.some((b) => b.video_id === videoId && b.view.status !== "yes");
    const state: ApprovalGateState = open ? "locked" : "ready";
    if (state !== v.approval_gate) {
      v.approval_gate = state;
      bundle.gate = state;
      emitOne({ type: "gate.state", video_id: videoId, at: now(), gate: "approval", state });
    }
  };
  const syncBlockerViews = (videoId: VideoId) => {
    const bundle = w.bundles[videoId];
    if (bundle) bundle.blockers = w.blockers.filter((b) => b.video_id === videoId).map((b) => b.view);
    for (const c of w.boards[videoId]?.cards ?? []) c.open_blockers = w.blockers.filter((b) => b.video_id === videoId && b.view.card === c.card && b.view.status !== "yes").map((b) => openBlocker(b.view));
  };
  const newOrder = (videoId: VideoId, kind: Order["kind"], card: CardName | null, note: string | null, segments: number[] | null): Order => {
    for (const o of w.orders) if (o.video_id === videoId && o.status === "active") o.status = "done";
    const order: Order = { id: newId("ord"), video_id: videoId, kind, card, note, segments, status: "active", calls: 0, created_at: now() };
    w.orders.push(order);
    const v = video(videoId);
    v.current_order_id = order.id;
    v.calls.order = 0;
    return order;
  };
  const readyCard = (order: Order, card: CardName) => {
    cardView(order.video_id, card).order_id = order.id;
    const from = setCardState(order.video_id, card, "ready", 0);
    setImmediate(() => emitOne({ type: "card.state", video_id: order.video_id, at: now(), card, from, to: "ready", attempt: 0 }));
  };
  const job = (kind: InsightJobKind): InsightJob => {
    const j: InsightJob = { id: newId("job"), kind, status: "queued", progress: null, created_at: now(), finished_at: null, error: null };
    w.insight.jobs.push(j);
    return j;
  };
  /** Runs a queued job to done, emitting running and done after the response is sent. */
  const finishJob = (j: InsightJob) => {
    const queued = structuredClone(j);
    setImmediate(() => {
      emitOne({ type: "insight.job", video_id: null, at: now(), job_id: j.id, kind: j.kind, status: "running", progress: 0.5 });
      j.status = "done";
      j.progress = 1;
      j.finished_at = now();
      emitOne({ type: "insight.job", video_id: null, at: j.finished_at, job_id: j.id, kind: j.kind, status: "done", progress: 1 });
    });
    return queued;
  };
  const register = (ytChannelId: string) => {
    const entry = w.insight.catalog[ytChannelId];
    if (!entry) throw notFound(`channel ${ytChannelId} on YouTube`);
    if (w.insight.channels.some((c) => c.youtube_channel_id === ytChannelId)) throw conflict("already_registered", `channel ${ytChannelId} is already registered`);
    const channel: InsightChannel = { ...entry.channel, registered_at: now(), last_collected_at: null };
    w.insight.channels.push(channel);
    const j = job("collect_channel");
    const queued = finishJob(j);
    setImmediate(() => (channel.last_collected_at = now()));
    for (const s of w.insight.channel_suggestions) if (s.youtube_channel_id === ytChannelId) s.registered = true;
    return { channel: { ...channel }, job: queued };
  };

  // ---- applying SSE events to the state (so a replayed blocker can be decided, a card shows its state) ----
  const applyEvent = (e: ScriptEvent, rule?: string) => {
    switch (e.type) {
      case "card.state":
        if (w.boards[e.video_id]) setCardState(e.video_id, e.card, e.to, e.attempt);
        break;
      case "gate.state": {
        const v = w.videos.find((x) => x.id === e.video_id);
        if (!v) break;
        if (e.gate === "draft") v.draft_gate.state = e.state as Video["draft_gate"]["state"];
        else {
          v.approval_gate = e.state as ApprovalGateState;
          if (w.bundles[v.id]) w.bundles[v.id]!.gate = v.approval_gate;
        }
        break;
      }
      case "draft.timer": {
        const v = w.videos.find((x) => x.id === e.video_id);
        if (v) v.draft_gate.remaining_ms = e.remaining_ms;
        break;
      }
      case "blocker.created": {
        if (w.blockers.some((b) => b.view.blocker.id === e.blocker_id)) break;
        w.blockers.push({ video_id: e.video_id, view: { blocker: { id: e.blocker_id, scope: e.scope, rule: rule ?? `${e.scope}.replayed`, target: e.target, detail: e.detail }, card: e.card, status: e.scope === "machine_check" ? "machine_check" : "pending", decisions: [] } });
        syncBlockerViews(e.video_id);
        const v = w.videos.find((x) => x.id === e.video_id);
        if (v && w.bundles[v.id] && v.approval_gate === "ready") {
          v.approval_gate = "locked";
          w.bundles[v.id]!.gate = "locked";
        }
        break;
      }
      case "confirmation.created":
        if (!w.confirmations.some((c) => c.id === e.confirmation_id))
          w.confirmations.push({ id: e.confirmation_id, video_id: e.video_id, kind: e.kind, status: "pending", order_id: null, detail: { summary: `Confirm ${e.kind.replace("_", " ")}.`, long_video: e.kind === "delete_reupload", shorts: [] }, created_at: e.at, resolved_at: null });
        break;
      case "confirmation.resolved": {
        const c = w.confirmations.find((x) => x.id === e.confirmation_id);
        if (c && c.status === "pending") (c.status = e.result, (c.resolved_at = e.at));
        break;
      }
      default:
        break;
    }
  };

  const validateEvent = validatorFor("SseEvent");
  function emitOne(e: ScriptEvent, rule?: string): SseEvent {
    const event = { ...e, seq: ++seq } as SseEvent;
    if (!validateEvent(event)) throw new HttpError(400, "invalid_event", `event is not a valid SseEvent: ${JSON.stringify(validateEvent.errors)}`);
    applyEvent(e, rule);
    log.push(event);
    for (const c of clients) if (c.videoId === null || c.videoId === event.video_id) writeEvent(c.res, event);
    return event;
  }
  const emit = (events: ScriptEvent[]) => events.map((e) => emitOne(e));
  const replay = async (name: string, speed = 1) => {
    let script;
    try {
      script = loadScript(name);
    } catch {
      throw notFound(`sse script ${name}`);
    }
    const sent: SseEvent[] = [];
    for (const step of script.steps as SseScriptStep[]) {
      if (speed > 0 && step.delay_ms > 0) await new Promise((r) => setTimeout(r, step.delay_ms / speed));
      sent.push(emitOne(step.event, step.rule));
    }
    return sent;
  };
  const reset = () => {
    w = structuredClone(initialWorld);
    clock = Date.parse(w.now);
    counter = 0;
    seq = 0;
    log = [];
    requests = [];
    for (const c of clients) c.res.end();
    clients.clear();
  };

  // ---- REST handlers, keyed "METHOD path" exactly as in routes.json ----
  const handlers: Record<string, Handler> = {
    "GET /videos": () => ({ videos: w.videos }),
    "POST /videos": ({ body }) => {
      const b = body as OrderCreate;
      const base = b.source_path.split(/[\\/]/).pop() ?? "";
      if (base.startsWith("missing")) throw notFound(`source_path ${b.source_path}`);
      const id = `vid_01JW0F${String(++counter).padStart(20, "0")}` as VideoId;
      const created = now();
      const v: Video = {
        id,
        title: b.title_hint ?? null,
        transcribe_language: b.transcribe_language ?? w.settings.transcribe_language,
        status: "producing",
        source: { path: b.source_path, sha256: null },
        created_at: created,
        current_order_id: "ord_00000000000000000000000000",
        draft_gate: { state: "waiting", started_at: null, deadline_at: null, remaining_ms: null, timeout_ms: w.settings.draft_gate_timeout_ms, opened_at: null, opened_by: null },
        approval_gate: "waiting",
        calls: { order: 0, video: 0 },
      };
      w.videos.push(v);
      const order = newOrder(id, "initial", null, null, null);
      w.boards[id] = {
        cards: cardManifest.cards.map((c) => ({ id: newId("card"), video_id: id, card: c.name, state: c.name === "preflight" ? "ready" : "blocked", attempt: 0, order_id: order.id, outputs: [], open_blockers: [], usage: { calls: 0, wait_ms: 0 }, updated_at: created })),
        gates: [],
      };
      w.selections[id] = [];
      w.edit_targets[id] = [];
      return v;
    },
    "GET /videos/:id": ({ params }) => video(params.id!),
    "GET /videos/:id/confirmations": ({ params, query }) => {
      video(params.id!);
      const status = query.get("status");
      if (status && !["pending", "accepted", "declined"].includes(status)) throw new HttpError(400, "invalid_status", "Unknown confirmation status");
      return { confirmations: w.confirmations.filter((c) => c.video_id === params.id && (!status || c.status === status)).sort((a, b) => b.created_at.localeCompare(a.created_at)) };
    },
    "GET /videos/:id/cards": ({ params }) => {
      const v = video(params.id!);
      return { cards: w.boards[v.id]!.cards, gates: gates(v) };
    },
    "POST /cards/:id/reorder": ({ params, body }) => {
      const b = body as { note?: string; segments?: number[] };
      const c = Object.values(w.boards).flatMap((bd) => bd.cards).find((x) => x.id === params.id);
      if (!c) throw notFound(`card ${params.id}`);
      if (b.segments !== undefined && c.card !== "motion") throw new HttpError(400, "segments_not_allowed", "segments are only for the motion card");
      if (!cardSpec(c.card).accepts_reorder) throw conflict("reorder_not_accepted", `${c.card} has accepts_reorder=false`);
      const order = newOrder(c.video_id, "reorder", c.card, b.note ?? null, b.segments ?? null);
      c.order_id = order.id;
      const from = setCardState(c.video_id, c.card, "ready", 0);
      setImmediate(() => emitOne({ type: "card.state", video_id: c.video_id, at: now(), card: c.card, from, to: "ready", attempt: 0 }));
      return order;
    },
    "POST /cards/:id/retry": ({ params }) => {
      const c = Object.values(w.boards).flatMap((bd) => bd.cards).find((x) => x.id === params.id);
      if (!c) throw notFound(`card ${params.id}`);
      if (c.state !== "needs_owner") throw conflict("card_not_needs_owner", `${c.card} is ${c.state}, not needs_owner`);
      if (c.open_blockers.length > 0) throw conflict("card_has_open_blockers", "answer them through POST /blockers/:id/decision");
      // Order status and call counts are not modelled here, so the engine's card_order_discarded and
      // order_budget_exhausted refusals are not reproduced.
      const attempt = 2; // the engine's owner_retry sets attempt to MAX_ATTEMPTS - 1: one last attempt
      delete c.failed_checks;
      setCardState(c.video_id, c.card, "ready", attempt);
      setImmediate(() => emitOne({ type: "card.state", video_id: c.video_id, at: now(), card: c.card, from: "needs_owner", to: "ready", attempt }));
      return c;
    },
    "GET /videos/:id/selections": ({ params }) => ({ selections: w.selections[video(params.id!).id] ?? [] }),
    "PUT /videos/:id/selections": ({ params, body }) => {
      const v = video(params.id!);
      const incoming = (body as { selections: Selection[] }).selections;
      const mine = w.candidates.filter((c) => c.video_id === v.id);
      for (const s of incoming) {
        if (s.value === null ? !s.slot.startsWith("motion.seg.") : !mine.some((c) => c.slot === s.slot && c.candidate_id === s.value))
          throw conflict("unknown_candidate", `${String(s.value)} is not a candidate for ${s.slot}`);
      }
      const current = w.selections[v.id] ?? [];
      const merged = [...current.filter((s) => !incoming.some((x) => x.slot === s.slot)), ...incoming].sort((a, b) => a.slot.localeCompare(b.slot));
      const changed = JSON.stringify([...current].sort((a, b) => a.slot.localeCompare(b.slot))) !== JSON.stringify(merged);
      w.selections[v.id] = merged;
      for (const c of mine) c.selected = merged.some((s) => s.slot === c.slot && s.value === c.candidate_id);
      const order = changed ? newOrder(v.id, "selection", null, null, null) : null;
      if (order) {
        const firstCards = new Set(incoming.filter((s) => current.find((c) => c.slot === s.slot)?.value !== s.value)
          .map((s) => rerunSet({ kind: "selection", slot: (s.slot.startsWith("motion.seg.") ? "motion.seg.*" : s.slot) as SelectionSlotPattern }).cards[0]));
        for (const card of firstCards) if (card) readyCard(order, card);
      }
      return { selections: merged, order };
    },
    "GET /videos/:id/owner-edits": ({ params }) => ({ owner_edits: w.owner_edits.filter((e) => e.video_id === video(params.id!).id) }),
    "POST /videos/:id/owner-edits": ({ params, body }) => {
      const v = video(params.id!);
      const b = body as { kind: "restore" | "rerequest"; target_id: string; note?: string };
      if (!(w.edit_targets[v.id] ?? []).includes(b.target_id)) throw notFound(`target ${b.target_id}`);
      const order = newOrder(v.id, "owner_edit", "cut", b.note ?? null, null);
      const edit = { id: newId("oe"), video_id: v.id, kind: b.kind, target_id: b.target_id, note: b.note ?? null, order_id: order.id, created_at: order.created_at };
      w.owner_edits.push(edit);
      readyCard(order, rerunSet({ kind: "reorder", card: "cut" }).cards[0]!);
      return edit;
    },
    "GET /videos/:id/draft-gate": ({ params }) => video(params.id!).draft_gate,
    "POST /videos/:id/draft-gate": ({ params, body }) => {
      const v = video(params.id!);
      const b = body as DraftGateAction;
      const g = v.draft_gate;
      if (g.state === "open") throw conflict("gate_open", "the draft gate is already open");
      const at = now();
      if (b.action === "confirm") {
        if (cardView(v.id, "review").state !== "done") throw conflict("review_not_done", "review is not done");
        Object.assign(g, { state: "open", opened_at: at, opened_by: "owner", remaining_ms: null });
        v.status = "uploading";
      } else if (b.action === "hold") g.state = "held";
      else if (b.action === "release") g.state = g.started_at ? "counting" : "waiting";
      else {
        const ms = b.extend_ms ?? 1_800_000;
        g.timeout_ms += ms;
        if (g.deadline_at) g.deadline_at = new Date(Date.parse(g.deadline_at) + ms).toISOString().replace(".000Z", "Z");
        if (g.remaining_ms !== null) g.remaining_ms += ms;
      }
      setImmediate(() => {
        emitOne({ type: "gate.state", video_id: v.id, at, gate: "draft", state: g.state });
        if (g.started_at && g.remaining_ms !== null) emitOne({ type: "draft.timer", video_id: v.id, at, started_at: g.started_at, remaining_ms: g.remaining_ms, paused: g.state === "held" });
      });
      return g;
    },
    "GET /videos/:id/candidates": ({ params, query }) => {
      const v = video(params.id!);
      const card = query.get("card");
      const slot = query.get("slot");
      const matchSlot = (s: string) => slot === null || (slot.endsWith(".*") ? s.startsWith(slot.slice(0, -1)) : s === slot);
      return { candidates: w.candidates.filter((c) => c.video_id === v.id && (card === null || c.card === card) && matchSlot(c.slot)).map(({ video_id: _v, ...c }) => c) };
    },
    "GET /settings": () => w.settings,
    "PUT /settings": ({ body }) => {
      const patch = body as Partial<FakeServerWorld["settings"]>;
      w.settings = { ...w.settings, ...patch, budget: { ...w.settings.budget, ...patch.budget } };
      return w.settings;
    },
    "GET /videos/:id/approval": ({ params }) => {
      const v = video(params.id!);
      const bundle = w.bundles[v.id];
      if (!bundle) throw conflict("no_final_video", "no final video yet");
      return bundle;
    },
    "POST /videos/:id/approval": ({ params, body }) => {
      const v = video(params.id!);
      const bundle = w.bundles[v.id];
      if (!bundle || v.approval_gate !== "ready") throw conflict("gate_not_ready", `the approval gate is ${v.approval_gate}`);
      if ((body as { digest: string }).digest !== bundle.digest) throw conflict("digest_mismatch", "digest differs from the current bundle digest");
      const approval = { id: newId("appr"), video_id: v.id, digest: bundle.digest, approved_at: now(), valid: true };
      bundle.approval = approval;
      bundle.gate = "approved";
      v.approval_gate = "approved";
      v.status = "publishing";
      setImmediate(() => emitOne({ type: "gate.state", video_id: v.id, at: approval.approved_at, gate: "approval", state: "approved" }));
      return approval;
    },
    "GET /confirmations/:id": ({ params }) => {
      const c = w.confirmations.find((x) => x.id === params.id);
      if (!c) throw notFound(`confirmation ${params.id}`);
      return c;
    },
    "POST /confirmations/:id": ({ params, body }) => {
      const c = w.confirmations.find((x) => x.id === params.id);
      if (!c) throw notFound(`confirmation ${params.id}`);
      if (c.status !== "pending") throw conflict("already_resolved", `confirmation is ${c.status}`);
      const result = (body as { result: "accepted" | "declined" }).result;
      c.status = result;
      c.resolved_at = now();
      setImmediate(() => emitOne({ type: "confirmation.resolved", video_id: c.video_id, at: c.resolved_at!, confirmation_id: c.id, kind: c.kind, result }));
      return c;
    },
    "POST /blockers/:id/decision": ({ params, body }) => {
      const b = w.blockers.find((x) => x.view.blocker.id === params.id && x.view.status !== "yes");
      if (!b) throw notFound(`open blocker ${params.id}`);
      const scope = b.view.blocker.scope;
      if (scope === "machine_check") throw conflict("machine_check", "machine_check blockers are not decided by the owner");
      const req = body as { decision: "yes" | "no"; note?: string };
      const decision = { id: newId("dec"), blocker_id: b.view.blocker.id, video_id: b.video_id, decision: req.decision, note: req.note ?? null, sha256: b.view.blocker.target.sha256, at: now() };
      b.view.decisions.push(decision);
      b.view.status = req.decision;
      syncBlockerViews(b.video_id);
      setImmediate(() => {
        emitOne({ type: "blocker.decided", video_id: b.video_id, at: decision.at, blocker_id: decision.blocker_id, scope, target: b.view.blocker.target, decision: req.decision, ...(req.note !== undefined ? { note: req.note } : {}) });
        recomputeApproval(b.video_id);
      });
      return decision;
    },
    "GET /insight/channels": () => ({ channels: w.insight.channels }),
    "POST /insight/channels": ({ body }) => {
      const ref = (body as { channel: string }).channel.trim();
      const handle = /(?:youtube\.com\/)?(@[A-Za-z0-9._-]+)/.exec(ref)?.[1];
      const id = /(UC[A-Za-z0-9_-]{22})/.exec(ref)?.[1];
      const found = Object.values(w.insight.catalog).find((e) => (id && e.channel.youtube_channel_id === id) || (handle && e.channel.handle?.toLowerCase() === handle.toLowerCase()));
      if (!found) throw notFound(`channel ${ref} on YouTube`);
      return register(found.channel.youtube_channel_id);
    },
    "GET /insight/channels/:id/outliers": ({ params }) => {
      const c = w.insight.channels.find((x) => x.id === params.id);
      if (!c) throw notFound(`channel ${params.id}`);
      return { videos: w.insight.catalog[c.youtube_channel_id]!.ref_videos };
    },
    "GET /insight/patterns": () => w.insight.patterns,
    "GET /insight/my-videos": () => ({ videos: w.insight.my_videos }),
    "POST /insight/my-videos/refresh": () => finishJob(job("analytics")),
    "POST /insight/channels/:id/refresh": ({ params }) => {
      const channel = w.insight.channels.find((c) => c.id === params.id);
      if (!channel) throw notFound(`channel ${params.id}`);
      channel.last_collected_at = now();
      return finishJob(job("collect_channel"));
    },
    "PUT /insight/my-videos/:youtube_video_id/manual-ctr": ({ params, body }) => {
      const v = w.insight.my_videos.find((v) => v.youtube_video_id === params.youtube_video_id);
      if (!v) throw notFound(`video ${params.youtube_video_id}`);
      const input = body as { ctr: number; impressions?: number };
      v.ctr = input.ctr;
      v.ctr_source = "manual";
      if (input.impressions !== undefined) v.impressions = input.impressions;
      v.diagnosis_status = v.impressions !== null && v.impressions < w.settings.insight.diagnosis.min_impressions ? "insufficient_data" : "diagnosed";
      v.diagnosis_stage = v.diagnosis_status !== "diagnosed" ? null : v.ctr < w.settings.diagnosis_baselines.ctr ? "ctr" : v.retention_30s !== null && v.retention_30s < w.settings.diagnosis_baselines.retention_30s ? "retention_30s" : "topic";
      v.findings = v.diagnosis_stage === "ctr" ? [{ id: newId("find"), youtube_video_id: v.youtube_video_id, stage: "ctr", slot: "thumbnail.style", value: "large_text", evidence: { metric: "ctr", value: v.ctr, baseline: w.settings.diagnosis_baselines.ctr }, created_at: now() }] : v.diagnosis_stage === "retention_30s" ? [{ id: newId("find"), youtube_video_id: v.youtube_video_id, stage: "retention_30s", slot: "cut.cold_open", value: true, evidence: { metric: "retention_30s", value: v.retention_30s!, baseline: w.settings.diagnosis_baselines.retention_30s }, created_at: now() }] : [];
      return v;
    },
    "GET /insight/topic-suggestions": () => ({ suggestions: w.insight.topic_suggestions }),
    "POST /insight/suggestions/refresh": () => finishJob(job("suggest")),
    "GET /insight/style-suggestions": () => ({ suggestions: w.insight.style_suggestions }),
    "POST /insight/discover": ({ body }) => {
      const b = body as { query?: string; seed_channel_ids?: string[]; dry_run: boolean };
      const d = w.insight.discover;
      const estimated_search_calls = b.query ? w.settings.insight.discover.queries_per_run : 0;
      const estimated = estimated_search_calls * d.units.search + (b.seed_channel_ids ?? w.insight.channels.map((c) => c.id)).length * d.units.seed;
      const remaining = Math.max(0, w.settings.discover_daily_quota_units - d.used_today);
      if (estimated > remaining) throw conflict("quota_exceeded", `${estimated} units exceed the ${remaining} left today`);
      if (b.dry_run) return { quota: { estimated_units: estimated, estimated_search_calls, remaining_today: remaining }, job: null };
      d.used_today += estimated;
      const j = job("discover");
      return { quota: { estimated_units: estimated, estimated_search_calls, remaining_today: remaining - estimated }, job: finishJob(j) };
    },
    "GET /insight/channel-suggestions": () => ({ suggestions: w.insight.channel_suggestions }),
    "POST /insight/channel-suggestions/:id/register": ({ params }) => {
      const s = w.insight.channel_suggestions.find((x) => x.id === params.id);
      if (!s) throw notFound(`suggestion ${params.id}`);
      if (s.registered) throw conflict("already_registered", "suggestion is already registered");
      const r = register(s.youtube_channel_id);
      r.channel.source = "discovery";
      w.insight.channels.find((c) => c.id === r.channel.id)!.source = "discovery";
      return r;
    },
    "GET /insight/folders": () => ({ folders: w.insight.folders }),
    "POST /insight/folders": ({ body }) => {
      const f = { id: newId("fold"), name: (body as { name: string }).name, items: [], created_at: now() };
      w.insight.folders.push(f);
      return f;
    },
    "POST /insight/folders/:id/items": ({ params, body }) => {
      const f = w.insight.folders.find((x) => x.id === params.id);
      if (!f) throw notFound(`folder ${params.id}`);
      const item = body as { kind: "ref_video" | "channel" | "my_video"; ref_id: string };
      const exists =
        item.kind === "ref_video"
          ? Object.values(w.insight.catalog).some((e) => e.ref_videos.some((r) => r.id === item.ref_id))
          : item.kind === "channel"
            ? w.insight.channels.some((c) => c.id === item.ref_id)
            : w.insight.my_videos.some((m) => m.youtube_video_id === item.ref_id);
      if (!exists) throw notFound(`${item.kind} ${item.ref_id}`);
      if (!f.items.some((i) => i.kind === item.kind && i.ref_id === item.ref_id)) f.items.push(item);
      return f;
    },
    "GET /insight/jobs/:id": ({ params }) => {
      const j = w.insight.jobs.find((x) => x.id === params.id);
      if (!j) throw notFound(`job ${params.id}`);
      return j;
    },
    "DELETE /insight/folders/:id/items": ({ params, body }) => {
      const f = w.insight.folders.find((f) => f.id === params.id);
      if (!f) throw notFound(`folder ${params.id}`);
      const item = body as { kind: string; ref_id: string };
      f.items = f.items.filter((i) => i.kind !== item.kind || i.ref_id !== item.ref_id);
      return f;
    },
  };

  const table = ROUTES.map((r) => {
    const handler = handlers[`${r.method} ${r.path}`];
    if (!handler && r.response !== "file") throw new Error(`fake server: no handler for ${r.method} ${r.path}`);
    return { route: r, re: compile(r.path), handler, request: r.request ? validatorForRef(r.request) : null, response: r.response === "file" ? null : validatorForRef(r.response) };
  });
  const validateError = validatorForRef("api/engine.schema.json#/$defs/ApiError");

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  };
  const sendError = (res: ServerResponse, e: HttpError) => {
    const body: ApiError = { error: { code: e.code, message: e.message } };
    if (!validateError(body)) schemaFailures.push(`ApiError ${e.code}`);
    send(res, e.status, body);
  };
  function writeEvent(res: ServerResponse, e: SseEvent) {
    res.write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  }

  const readBody = async (req: IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    if (text.trim() === "") return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new HttpError(400, "invalid_json", "body is not JSON");
    }
  };

  const control = async (method: string, path: string, req: IncomingMessage, res: ServerResponse, url: URL) => {
    if (method === "POST" && path === "/__fake/reset") return (reset(), send(res, 200, { ok: true }));
    if (method === "GET" && path === "/__fake/events") return send(res, 200, { events: log });
    if (method === "GET" && path === "/__fake/requests") return send(res, 200, requests);
    if (method === "GET" && path === "/__fake/scripts") return send(res, 200, { scripts: scriptNames() });
    if (method === "POST" && path === "/__fake/emit") {
      const body = await readBody(req);
      return send(res, 200, { events: emit(Array.isArray(body) ? (body as ScriptEvent[]) : [body as ScriptEvent]) });
    }
    const m = /^\/__fake\/replay\/([a-z0-9-]+)$/.exec(path);
    if (method === "POST" && m) {
      const speed = Number(url.searchParams.get("speed") ?? "1");
      return send(res, 200, { events: await replay(m[1]!, Number.isFinite(speed) ? speed : 1) });
    }
    throw notFound(`control route ${method} ${path}`);
  };

  const server = createServer(async (req, res) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type, last-event-id");
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://fake");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (method === "OPTIONS") return void (res.writeHead(204), res.end());
      if (path.startsWith("/__fake/")) return void (await control(method, path, req, res, url));
      if (method === "GET" && path === "/events") {
        const videoId = url.searchParams.get("video_id");
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        res.write(": fake-server\n\n");
        const last = Number(req.headers["last-event-id"] ?? url.searchParams.get("last_event_id") ?? "0");
        for (const e of log) if (e.seq > last && (videoId === null || e.video_id === videoId)) writeEvent(res, e);
        const client = { res, videoId };
        clients.add(client);
        req.on("close", () => clients.delete(client));
        return;
      }
      const matches = table.filter((t) => t.re.test(path));
      if (matches.length === 0) throw notFound(`route ${path}`);
      const hit = matches.find((t) => t.route.method === method);
      if (!hit) throw new HttpError(405, "method_not_allowed", `${method} ${path} is not a C7 route`);
      const params = { ...(hit.re.exec(path)!.groups ?? {}) };
      const body = await readBody(req);
      if (method !== "GET") requests.push({ method, path, body: body ?? null });
      if (hit.request && !hit.request(body)) throw new HttpError(400, "invalid_body", `body fails ${hit.route.request}: ${JSON.stringify(hit.request.errors)}`);
      if (hit.route.response === "file") {
        video(params.id!);
        let file: string;
        try { file = decodeURIComponent(params.file!); }
        catch { throw new HttpError(400, "invalid_path", "file path is not valid URI encoding"); }
        if (!file || file.startsWith("/") || file.includes("\\") || file.split("/").some((p) => p === ".." || p === "." || p === "")) throw new HttpError(400, "invalid_path", "file must be a relative path");
        const bundle = w.bundles[params.id!];
        const known = [bundle?.final_video.path, ...(bundle?.thumbnails.map((t) => t.path) ?? []), ...w.boards[params.id!]!.cards.flatMap((c) => c.outputs.map((o) => o.path)), ...w.candidates.filter((c) => c.video_id === params.id).map((c) => c.preview_path)];
        if (!known.includes(file)) throw notFound(`file ${file}`);
        const image = /\.(png|jpe?g|webp|svg)$/.test(file);
        const roleFile = join(REPO_ROOT, "contracts/fixtures/roles", file);
        const hasRoleFile = existsSync(roleFile) && statSync(roleFile).isFile();
        const fixture = hasRoleFile ? roleFile : join(REPO_ROOT, "packages/fake-server/fixtures", image ? "thumbnail.png" : "video.mp4");
        const types: Record<string, string> = { json: "application/json", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml", mp4: "video/mp4", wav: "audio/wav", srt: "application/x-subrip", vtt: "text/vtt", txt: "text/plain" };
        // Role fixtures made with STUDIO_TOOLS=fixture hold a JSON placeholder under the media name; an image is
        // served as a small PNG coloured by the placeholder, so each one decodes and differs from the others.
        const raw = readFileSync(fixture);
        const placeholder = hasRoleFile && image && isPlaceholder(raw);
        const body = placeholder ? placeholderPng(raw) : raw;
        const size = body.length;
        const headers = { "content-type": placeholder ? "image/png" : hasRoleFile ? (types[file.split(".").pop()!] ?? "application/octet-stream") : image ? "image/png" : "video/mp4", "accept-ranges": "bytes" };
        if (req.headers.range) {
          const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
          const start = range?.[1] ? Number(range[1]) : Math.max(0, size - Number(range?.[2]));
          const end = range?.[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
          if (!range || (!range[1] && !range[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
            res.writeHead(416, { "content-range": `bytes */${size}` });
            return void res.end();
          }
          res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
          return void res.end(body.subarray(start, end + 1));
        }
        res.writeHead(200, { ...headers, "content-length": size });
        return void res.end(body);
      }
      const result = structuredClone(hit.handler!({ params, query: url.searchParams, body }));
      if (hit.response && !hit.response(result)) {
        schemaFailures.push(`${hit.route.method} ${hit.route.path}: ${JSON.stringify(hit.response.errors)}`);
        throw new HttpError(500, "fake_server_schema", `response fails ${hit.route.response}: ${JSON.stringify(hit.response.errors)}`);
      }
      send(res, 200, result);
    } catch (e) {
      if (e instanceof HttpError) sendError(res, e);
      else sendError(res, new HttpError(500, "fake_server_error", e instanceof Error ? e.message : String(e)));
    }
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://${opts.host ?? "127.0.0.1"}:${addr.port}`,
    server,
    emit,
    replay,
    reset,
    get events() {
      return log;
    },
    schemaFailures,
    async close() {
      for (const c of clients) c.res.end();
      clients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
