// @studio/engine/routes (C13): the C7 routes WS1 owns, registered by apps/server/src/plugins.ts.
//   /videos, /videos/:id, /videos/:id/cards, /cards/:id/reorder, /cards/:id/retry, /videos/:id/selections, /videos/:id/owner-edits,
//   /videos/:id/draft-gate, /videos/:id/candidates, /settings
// Bodies are validated against api/engine.schema.json; errors use the ApiError body. No auth (C7, principle 5).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DraftGateAction, OrderCreate, OwnerEditCreate, ReorderRequest, RoutesPlugin, SelectionList, SettingsPatch } from "@studio/contracts";
import { HttpError } from "../src/errors.ts";
import { check } from "../src/schemas.ts";
import type { ServerDeps } from "../src/server-deps.ts";
import { createReadStream } from "node:fs";
import { stat, realpath } from "node:fs/promises";
import { extname } from "node:path";
import { resolveInside, relativeInside } from "../src/files.ts";

type Params = { id: string };

function body<T>(req: FastifyRequest, title: string): T {
  const value = req.body ?? {};
  const problem = check(title, value);
  if (problem) throw new HttpError(400, "invalid_body", `${title}: ${problem}`);
  return value as T;
}

export function sendError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof HttpError) return reply.code(err.status).type("application/json").send({ error: { code: err.code, message: err.message } });
  throw err;
}

const routes: RoutesPlugin<FastifyInstance, ServerDeps> = async (app, deps) => {
  const { engine } = deps;
  const handle =
    <R>(fn: (req: FastifyRequest<{ Params: Params; Querystring: Record<string, string> }>) => R | Promise<R>) =>
    async (req: FastifyRequest<{ Params: Params; Querystring: Record<string, string> }>, reply: FastifyReply) => {
      try {
        return reply.send(await fn(req));
      } catch (err) {
        return sendError(reply, err);
      }
    };

  app.get("/videos", handle(async () => ({ videos: await engine.listVideos() })));
  app.post("/videos", handle((req) => engine.createVideo(body<OrderCreate>(req, "OrderCreate"))));
  app.get("/videos/:id", handle((req) => engine.videoView(req.params.id)));
  app.get<{ Params: { id: string; "*": string } }>("/videos/:id/files/*", async (req, reply) => {
    try {
      await engine.videoView(req.params.id);
      const rel = req.params["*"];
      const dir = engine.videoDir(req.params.id);
      const file = resolveInside(dir, rel);
      if (!file || check("RelPath", rel) || rel.includes("\\") || rel.includes("\0")) throw new HttpError(400, "invalid_path", "Expected a relative file path");
      const info = await stat(file).catch(() => null);
      if (!info?.isFile() || relativeInside(await realpath(dir), await realpath(file)) === null) throw new HttpError(404, "file_not_found", "File not found");
      reply.header("Accept-Ranges", "bytes");
      const types: Record<string, string> = { ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".json": "application/json", ".txt": "text/plain", ".md": "text/markdown", ".vtt": "text/vtt", ".wav": "audio/wav", ".mp3": "audio/mpeg" };
      reply.type(types[extname(file).toLowerCase()] ?? "application/octet-stream");
      if (req.headers.range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
        const start = match?.[1] ? Number(match[1]) : Math.max(0, info.size - Number(match?.[2]));
        const end = match?.[1] && match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
        if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= info.size) {
          reply.header("Content-Range", `bytes */${info.size}`);
          throw new HttpError(416, "invalid_range", "Unsatisfiable byte range");
        }
        return reply.code(206).header("Content-Range", `bytes ${start}-${end}/${info.size}`).header("Content-Length", end - start + 1).send(createReadStream(file, { start, end }));
      }
      return reply.header("Content-Length", info.size).send(createReadStream(file));
    } catch (err) { return sendError(reply, err); }
  });
  app.get("/videos/:id/cards", handle((req) => engine.board(req.params.id)));
  app.post("/cards/:id/reorder", handle((req) => engine.reorder(req.params.id, body<ReorderRequest>(req, "ReorderRequest"))));
  app.post("/cards/:id/retry", handle((req) => engine.retryCard(req.params.id)));
  app.get("/videos/:id/selections", handle((req) => engine.listSelections(req.params.id)));
  app.put("/videos/:id/selections", handle((req) => engine.putSelections(req.params.id, body<SelectionList>(req, "SelectionList").selections)));
  app.get("/videos/:id/owner-edits", handle((req) => engine.listOwnerEdits(req.params.id)));
  app.post("/videos/:id/owner-edits", handle((req) => engine.createOwnerEdit(req.params.id, body<OwnerEditCreate>(req, "OwnerEditCreate"))));
  app.get("/videos/:id/draft-gate", handle((req) => engine.draftGateView(req.params.id)));
  app.post("/videos/:id/draft-gate", handle((req) => engine.draftGateAction(req.params.id, body<DraftGateAction>(req, "DraftGateAction"))));
  app.get(
    "/videos/:id/candidates",
    handle((req) => engine.candidates(req.params.id, { card: req.query.card, slot: req.query.slot })),
  );
  app.get("/settings", handle(() => engine.getSettings()));
  app.put("/settings", handle((req) => engine.updateSettings(body<SettingsPatch>(req, "SettingsPatch"))));
};

export default routes;
