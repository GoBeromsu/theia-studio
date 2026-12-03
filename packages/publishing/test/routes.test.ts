import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import routes from "../routes/index.ts";
import { blocker, makeHarness, seedCard, seedReady, sha, validator, VIDEO, writeBundle } from "./harness.ts";

async function serve(h: ReturnType<typeof makeHarness>) {
  const app = Fastify();
  await app.register(routes as never, { publishing: h.pub });
  return app;
}

const decide = (app: Awaited<ReturnType<typeof serve>>, id: string, payload: unknown) => app.inject({ method: "POST", url: `/blockers/${id}/decision`, payload: payload as object });

const validDecided = validator("SseBlockerDecided");
const validDecision = validator("BlockerDecision");
const validBundle = validator("ApprovalBundle");
const validApproval = validator("Approval");
const validConfirmation = validator("Confirmation");

describe("AC27 route part: POST /blockers/:id/decision", () => {
  it("validates the body: 400 on missing, other or extra values, 404 unknown, 409 machine_check", async () => {
    const h = makeHarness();
    const privacy = blocker("review", "privacy", "privacy.face", "proxy", sha("c"));
    const machine = blocker("render", "machine_check", "machine.loudness", "video.final", sha("d"));
    seedCard(h, "review", "done", [privacy]);
    seedCard(h, "render", "done", [machine]);
    const app = await serve(h);

    for (const body of [{}, { decision: "maybe" }, { decision: "YES" }, { decision: "yes", extra: 1 }, { decision: "no", note: 3 }, []]) {
      const res = await decide(app, privacy.id, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: "bad_request" } });
    }
    expect((await decide(app, `hb_${"f".repeat(64)}`, { decision: "yes" })).statusCode).toBe(404);
    const m = await decide(app, machine.id, { decision: "yes" });
    expect(m.statusCode).toBe(409);
    expect(m.json()).toMatchObject({ error: { code: "machine_check" } });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM blocker_decisions").get()).toEqual({ n: 0 });
    expect(h.events).toEqual([]);
  });

  it("yes releases the hold, no keeps it, decisions change by new rows, a new sha256 asks again, nothing is deleted", async () => {
    const h = makeHarness();
    const activity: string[] = [];
    h.pub.onOwnerActivity((v) => activity.push(v));
    const first = blocker("listing", "privacy", "privacy.email", "yt.listing", sha("a"));
    seedCard(h, "listing", "held", [first]);
    const app = await serve(h);
    expect(h.pub.blockers.open(VIDEO).map((b) => b.status)).toEqual(["pending"]);

    const no = await decide(app, first.id, { decision: "no", note: "주소가 보임" });
    expect(no.statusCode).toBe(200);
    expect(validDecision(no.json())).toBe(true);
    expect(no.json()).toMatchObject({ blocker_id: first.id, decision: "no", note: "주소가 보임", sha256: sha("a"), video_id: VIDEO });
    expect(h.pub.blockers.open(VIDEO).map((b) => b.status)).toEqual(["no"]); // still held

    const yes = await decide(app, first.id, { decision: "yes" });
    expect(yes.json()).toMatchObject({ decision: "yes", note: null });
    expect(h.pub.blockers.open(VIDEO)).toEqual([]); // held released

    const decided = h.events.filter((e) => e.type === "blocker.decided");
    expect(decided).toHaveLength(2);
    for (const [i, e] of decided.entries()) expect(validDecided({ ...e, seq: i + 1 }), JSON.stringify(validDecided.errors)).toBe(true);
    expect(decided[0]).toMatchObject({ scope: "privacy", target: { role: "yt.listing", sha256: sha("a") }, decision: "no", note: "주소가 보임" });
    expect(activity).toEqual([VIDEO, VIDEO]);

    // The listing file changes: the same rule on the new sha256 is a new blocker and is asked again.
    const second = blocker("listing", "privacy", "privacy.email", "yt.listing", sha("b"));
    seedCard(h, "listing", "held", [second]);
    expect(h.pub.blockers.open(VIDEO)).toMatchObject([{ status: "pending", blocker: { id: second.id } }]);
    // The old decision cannot be reached any more (not on the latest attempt), and its rows stay.
    expect((await decide(app, first.id, { decision: "yes" })).statusCode).toBe(404);

    expect(h.db.prepare("SELECT COUNT(*) AS n FROM blocker_decisions").get()).toEqual({ n: 2 });
    expect(() => h.db.prepare("DELETE FROM blocker_decisions").run()).toThrow(/append-only/);
    expect(() => h.db.prepare("UPDATE blocker_decisions SET decision = 'yes'").run()).toThrow(/append-only/);
    expect(h.pub.blockers.history(first.id).map((d) => d.decision)).toEqual(["no", "yes"]);
  });
});

describe("approval routes (AC29 bundle data, C6 gate)", () => {
  it("GET serves a schema-valid ApprovalBundle with checks and the decision log; gate follows cards and blockers", async () => {
    const h = makeHarness();
    const app = await serve(h);
    expect((await app.inject({ url: "/videos/vid_01JCZ0000000000000000000ZZ/approval" })).statusCode).toBe(404);

    seedCard(h, "render", "done");
    seedCard(h, "listing", "done");
    let res = await app.inject({ url: `/videos/${VIDEO}/approval` });
    expect(res.json().gate).toBe("waiting"); // shorts not done

    const face = blocker("review", "privacy", "privacy.face", "proxy", sha("c"));
    seedCard(h, "shorts", "done");
    seedCard(h, "review", "done", [face]);
    res = await app.inject({ url: `/videos/${VIDEO}/approval` });
    expect(res.json().gate).toBe("locked");
    await decide(app, face.id, { decision: "yes", note: "본인 얼굴" });

    res = await app.inject({ url: `/videos/${VIDEO}/approval` });
    const bundle = res.json();
    expect(res.statusCode).toBe(200);
    expect(validBundle(bundle), JSON.stringify(validBundle.errors)).toBe(true);
    expect(bundle).toMatchObject({
      gate: "ready",
      title: "제목",
      pinned_comment: "고정 댓글",
      final_video: { path: "cards/render/final.mp4", sha256: sha("9") },
      thumbnails: [{ slot: "a" }],
      approval: null,
    });
    expect(bundle.checks.map((c: { card: string }) => c.card)).toEqual(["review", "render", "listing", "shorts"]);
    expect(bundle.checks[0]).toMatchObject({ verdict: "pass", machine: [{ id: "review.ok", pass: true }] });
    expect(bundle.blockers).toMatchObject([{ card: "review", status: "yes", decisions: [{ decision: "yes", note: "본인 얼굴" }] }]);

    h.content.current = null;
    writeBundle(h);
    expect((await app.inject({ url: `/videos/${VIDEO}/approval` })).statusCode).toBe(409);
  });

  it("POST validates the body, refuses a locked gate or a stale digest, records the approval once", async () => {
    const h = makeHarness();
    const recorded: string[] = [];
    h.pub.port(VIDEO, null).onApprovalRecorded((v, id) => recorded.push(`${v}:${id}`));
    const app = await serve(h);
    seedReady(h);
    const digest = await h.pub.guard.currentDigest(VIDEO);

    expect((await app.inject({ method: "POST", url: `/videos/${VIDEO}/approval`, payload: { digest: "nope" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: `/videos/${VIDEO}/approval`, payload: { digest, more: 1 } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/videos/vid_01JCZ0000000000000000000ZZ/approval", payload: { digest } })).statusCode).toBe(404);
    const stale = await app.inject({ method: "POST", url: `/videos/${VIDEO}/approval`, payload: { digest: sha("0") } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: "digest_changed" } });

    const mc = blocker("render", "machine_check", "machine.loudness", "video.final", sha("d"));
    seedCard(h, "render", "done", [mc]);
    const locked = await app.inject({ method: "POST", url: `/videos/${VIDEO}/approval`, payload: { digest } });
    expect(locked.statusCode).toBe(409);
    expect(locked.json()).toMatchObject({ error: { code: "gate_locked" } });
    seedCard(h, "render", "done"); // a later attempt passes: the machine_check blocker closes

    const ok = await app.inject({ method: "POST", url: `/videos/${VIDEO}/approval`, payload: { digest } });
    expect(ok.statusCode).toBe(200);
    expect(validApproval(ok.json())).toBe(true);
    expect(ok.json()).toMatchObject({ digest, valid: true });
    const again = await app.inject({ method: "POST", url: `/videos/${VIDEO}/approval`, payload: { digest } });
    expect(again.json().id).toBe(ok.json().id);
    expect(recorded).toEqual([`${VIDEO}:${ok.json().id}`]);
    expect((await app.inject({ url: `/videos/${VIDEO}/approval` })).json()).toMatchObject({ gate: "approved", approval: { valid: true } });
  });
});

describe("confirmation routes", () => {
  it("lists newest first, filters status, carries order IDs and notifies factory listeners", async () => {
    const h = makeHarness();
    const app = await serve(h);
    const resolved: string[] = [];
    h.pub.onConfirmationResolved((id) => resolved.push(id));
    const port = h.pub.port(VIDEO, "upload");
    const detail = { summary: "re-upload", long_video: true, shorts: [] };
    const orderId = "ord_01JCZ0000000000000000000AB";
    h.db.prepare("INSERT INTO orders (id, video_id, kind, settings_json, status, created_at) VALUES (?, ?, 'initial', '{}', 'active', '2026-11-14T00:00:00Z')").run(orderId, VIDEO);
    const first = await port.requestConfirmation(VIDEO, "delete_reupload", detail, { orderId });
    const second = await port.requestConfirmation(VIDEO, "delete_reupload", detail, { orderId });
    h.pub.guard.resolveConfirmation(first, "accepted");
    expect(resolved).toEqual([first]);
    const list = await app.inject({ url: `/videos/${VIDEO}/confirmations` });
    expect(list.statusCode).toBe(200);
    expect(validator("ConfirmationList")(list.json())).toBe(true);
    expect(list.json().confirmations.map((c: { id: string }) => c.id)).toEqual([second, first]);
    expect(list.json().confirmations.map((c: { order_id: string | null }) => c.order_id)).toEqual([orderId, orderId]);
    for (const status of ["pending", "accepted", "declined"]) {
      const res = await app.inject({ url: `/videos/${VIDEO}/confirmations?status=${status}` });
      expect(res.json().confirmations.map((c: { id: string }) => c.id)).toEqual(status === "pending" ? [second] : status === "accepted" ? [first] : []);
    }
    expect((await app.inject({ url: `/videos/${VIDEO}/confirmations?status=other` })).statusCode).toBe(400);
    expect((await app.inject({ url: "/videos/missing/confirmations" })).statusCode).toBe(404);
  });
  it("GET 404, POST 400/404/409, then resolves once", async () => {
    const h = makeHarness();
    const app = await serve(h);
    const orderId = "ord_01JCZ0000000000000000000AC";
    const id = await h.pub.port(VIDEO, "upload").requestConfirmation(VIDEO, "delete_reupload", { summary: "re-upload", long_video: true, shorts: [] }, { orderId });
    expect((await app.inject({ url: "/confirmations/conf_01JCZ0000000000000000000ZZ" })).statusCode).toBe(404);
    const got = await app.inject({ url: `/confirmations/${id}` });
    expect(validConfirmation(got.json())).toBe(true);
    expect(got.json()).toMatchObject({ status: "pending", order_id: orderId, resolved_at: null });
    expect((await app.inject({ method: "POST", url: `/confirmations/${id}`, payload: { result: "maybe" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/confirmations/conf_01JCZ0000000000000000000ZZ", payload: { result: "accepted" } })).statusCode).toBe(404);
    const ok = await app.inject({ method: "POST", url: `/confirmations/${id}`, payload: { result: "accepted" } });
    expect(ok.statusCode).toBe(200);
    expect(validConfirmation(ok.json())).toBe(true);
    expect((await app.inject({ method: "POST", url: `/confirmations/${id}`, payload: { result: "declined" } })).statusCode).toBe(409);
    const ev = validator("SseConfirmationResolved");
    const resolved = h.events.find((e) => e.type === "confirmation.resolved");
    expect(ev({ ...resolved, seq: 1 })).toBe(true);
  });
});
