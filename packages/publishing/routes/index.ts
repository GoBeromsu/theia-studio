// @studio/publishing/routes (C13): the WS5a REST routes of routes.json, registered by apps/server/src/plugins.ts.
//   GET  /videos/:id/approval      ApprovalBundle (approval-bundle/1)
//   POST /videos/:id/approval      ApprovalRequest -> Approval
//   GET  /confirmations/:id        Confirmation
//   POST /confirmations/:id        ConfirmationResolve -> Confirmation
//   POST /blockers/:id/decision    BlockerDecisionRequest -> BlockerDecision (owner activity)
// The server passes `{ publishing }` (the createPublishingPort result) as the plugin options.
import type { RoutesPlugin } from "@studio/contracts";
import { BundleError, ConfirmationError, ApprovalConflictError, type Publishing } from "../src/index.ts";

export interface PublishingRoutesDeps {
  publishing: Publishing;
}

/** The part of a Fastify request/reply/instance these routes use. */
export interface RouteRequest {
  params: unknown;
  body: unknown;
  query?: unknown;
}
export interface RouteReply {
  code(status: number): RouteReply;
  send(payload: unknown): unknown;
}
type Handler = (req: RouteRequest, reply: RouteReply) => Promise<unknown>;
export interface RouteApp {
  get(path: string, handler: Handler): unknown;
  post(path: string, handler: Handler): unknown;
}

const SHA256 = /^[0-9a-f]{64}$/;

const fail = (reply: RouteReply, status: number, code: string, message: string) => reply.code(status).send({ error: { code, message } });

const idParam = (req: RouteRequest): string => String((req.params as { id?: unknown } | undefined)?.id ?? "");

/** Plain-object body with only the allowed keys (additionalProperties: false), or null. */
function objectBody(body: unknown, allowed: string[]): Record<string, unknown> | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const o = body as Record<string, unknown>;
  return Object.keys(o).every((k) => allowed.includes(k)) ? o : null;
}

const publishingRoutes: RoutesPlugin<RouteApp, PublishingRoutesDeps> = async (app, deps) => {
  const { publishing } = deps;

  app.get("/videos/:id/confirmations", async (req, reply) => {
    const status = (req.query as { status?: unknown } | undefined)?.status;
    if (status !== undefined && status !== "pending" && status !== "accepted" && status !== "declined") return fail(reply, 400, "bad_request", "status must be pending, accepted or declined");
    if (!publishing.bundles.videoExists(idParam(req))) return fail(reply, 404, "video_not_found", "video not found");
    return reply.code(200).send({ confirmations: publishing.guard.listConfirmations(idParam(req), status) });
  });

  app.get("/videos/:id/approval", async (req, reply) => {
    try {
      return reply.code(200).send(await publishing.bundles.bundle(idParam(req)));
    } catch (err) {
      if (err instanceof BundleError) return err.code === "video_not_found" ? fail(reply, 404, "video_not_found", err.message) : fail(reply, 409, "no_final_video", err.message);
      throw err;
    }
  });

  app.post("/videos/:id/approval", async (req, reply) => {
    const body = objectBody(req.body, ["digest"]);
    if (!body || typeof body.digest !== "string" || !SHA256.test(body.digest)) return fail(reply, 400, "bad_request", "body must be {digest: <sha256>}");
    try {
      const { approval } = await publishing.guard.recordApproval(idParam(req), body.digest);
      return reply.code(200).send(approval);
    } catch (err) {
      if (err instanceof BundleError) return err.code === "video_not_found" ? fail(reply, 404, "video_not_found", err.message) : fail(reply, 409, "gate_waiting", err.message);
      if (err instanceof ApprovalConflictError) return fail(reply, 409, err.reason === "digest_changed" ? "digest_changed" : `gate_${err.reason}`, err.message);
      throw err;
    }
  });

  app.get("/confirmations/:id", async (req, reply) => {
    try {
      return reply.code(200).send(publishing.guard.getConfirmation(idParam(req)));
    } catch (err) {
      if (err instanceof ConfirmationError) return fail(reply, 404, "confirmation_not_found", err.message);
      throw err;
    }
  });

  app.post("/confirmations/:id", async (req, reply) => {
    const body = objectBody(req.body, ["result"]);
    if (!body || (body.result !== "accepted" && body.result !== "declined")) return fail(reply, 400, "bad_request", "body must be {result: accepted | declined}");
    try {
      return reply.code(200).send(publishing.guard.resolveConfirmation(idParam(req), body.result));
    } catch (err) {
      if (err instanceof ConfirmationError) {
        if (err.code === "not_found") return fail(reply, 404, "confirmation_not_found", err.message);
        return err.code === "ic3_refused" ? fail(reply, 409, "ic3_refused", err.message) : fail(reply, 409, "confirmation_resolved", err.message);
      }
      throw err;
    }
  });

  app.post("/blockers/:id/decision", async (req, reply) => {
    const body = objectBody(req.body, ["decision", "note"]);
    if (!body || (body.decision !== "yes" && body.decision !== "no") || (body.note !== undefined && typeof body.note !== "string")) {
      return fail(reply, 400, "bad_request", "body must be {decision: yes | no, note?: string}");
    }
    const found = publishing.blockers.find(idParam(req));
    if (!found) return fail(reply, 404, "blocker_not_found", `no blocker ${idParam(req)} on any card's latest attempt`);
    if (found.blocker.scope === "machine_check") return fail(reply, 409, "machine_check", "machine_check blockers take no decision; a later attempt must pass");
    const decision = publishing.blockers.decide(found, body.decision, (body.note as string | undefined) ?? null);
    publishing.ownerActivity(found.videoId);
    return reply.code(200).send(decision);
  });
};

export default publishingRoutes;
