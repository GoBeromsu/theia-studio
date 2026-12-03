// @studio/insight/routes (C13): the /insight/* routes of contracts/routes.json owned by WS7a. Registered by
// apps/server/src/plugins.ts as `app.register(plugin, deps)`; `deps.insight` is the server's Insight instance.
// Request bodies are checked against the C7 schemas; errors answer the C7 ApiError body.
import type { FastifyInstance, FastifyReply } from "fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import type { DiscoverRequest, ManualCtr, FolderCreate, FolderItem, RoutesPlugin } from "@studio/contracts";
import bundle from "@studio/contracts/bundle.schema.json" with { type: "json" };
import type { Insight } from "../src/insight.ts";
import type { Suggest } from "../suggest/suggest.ts";
import { InsightError } from "../src/context.ts";

export interface InsightRouteDeps {
  insight: Insight;
  suggest: Suggest;
}

const BUNDLE_ID = "https://youtube-agent-studio.local/contracts/schemas/bundle.schema.json";
const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const ajv = new Ajv2020({ strict: true, strictTypes: false, allErrors: true });
addFormats(ajv);
ajv.addKeyword({ keyword: "tsType", schemaType: "string" });
ajv.addSchema(bundle as object);

function validator(title: string) {
  const v = ajv.getSchema(`${BUNDLE_ID}#/$defs/${title}`);
  if (!v) throw new Error(`no ${title} in the contracts bundle`);
  return v;
}

const validate = {
  ChannelRegister: validator("ChannelRegister"),
  DiscoverRequest: validator("DiscoverRequest"),
  FolderCreate: validator("FolderCreate"),
  FolderItem: validator("FolderItem"),
  ManualCtr: validator("ManualCtr"),
};

function body<T>(title: keyof typeof validate, value: unknown): T {
  const v = validate[title];
  if (!v(value)) throw new InsightError(400, "invalid_body", `body fails ${title}: ${ajv.errorsText(v.errors)}`);
  return value as T;
}

function sendError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof InsightError) return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
  throw err;
}

type Params = { id: string; youtube_video_id: string };

const insightRoutes: RoutesPlugin<FastifyInstance, InsightRouteDeps> = async (app, deps) => {
  const { insight } = deps;
  const handle =
    <T>(fn: (req: { params: Params; body: unknown }) => T | Promise<T>) =>
    async (req: { params: unknown; body: unknown }, reply: FastifyReply) => {
      try {
        const result = await fn({ params: req.params as Params, body: req.body });
        return reply.code(200).send(result);
      } catch (err) {
        return sendError(reply, err);
      }
    };

  app.get("/insight/channels", handle(() => ({ channels: insight.listChannels() })));
  app.get("/insight/patterns", handle(() => deps.suggest.patterns()));
  app.get("/insight/topic-suggestions", handle(() => deps.suggest.topicSuggestions()));
  app.get("/insight/style-suggestions", handle(() => deps.suggest.styleSuggestions()));
  app.post("/insight/suggestions/refresh", handle(() => insight.refreshSuggestions()));
  app.post("/insight/channels", handle((req) => insight.registerChannel(body<{ channel: string }>("ChannelRegister", req.body).channel)));
  app.get("/insight/channels/:id/outliers", handle((req) => ({ videos: insight.outliers(req.params.id) })));
  app.post("/insight/channels/:id/refresh", handle((req) => insight.refreshChannel(req.params.id)));
  app.post("/insight/my-videos/refresh", handle(() => insight.refreshMyVideos()));
  app.put("/insight/my-videos/:youtube_video_id/manual-ctr", handle((req) => insight.recordManualStats(req.params.youtube_video_id, body<ManualCtr>("ManualCtr", req.body))));
  app.delete("/insight/folders/:id/items", handle((req) => insight.removeFolderItem(req.params.id, body<FolderItem>("FolderItem", req.body))));
  app.get("/insight/my-videos", handle(() => ({ videos: insight.myVideos() })));
  app.post("/insight/discover", handle((req) => insight.discover(body<DiscoverRequest>("DiscoverRequest", req.body))));
  app.get("/insight/channel-suggestions", handle(() => ({ suggestions: insight.channelSuggestions() })));
  app.post("/insight/channel-suggestions/:id/register", handle((req) => insight.registerSuggestion(req.params.id)));
  app.get("/insight/folders", handle(() => ({ folders: insight.folders() })));
  app.post("/insight/folders", handle((req) => insight.createFolder(body<FolderCreate>("FolderCreate", req.body).name)));
  app.post("/insight/folders/:id/items", handle((req) => insight.addFolderItem(req.params.id, body<FolderItem>("FolderItem", req.body))));
  app.get("/insight/jobs/:id", handle((req) => insight.job(req.params.id)));
};

export default insightRoutes;
