// Server assembly (WS1): Fastify bound to 127.0.0.1 with no auth of any kind (C7, principle 5), behind the local
// guard (local-guard.ts: loopback Host only, writes need the studio client header or the server's own Origin). Registers the C13
// routes modules through the frozen plugins.ts, the SSE stream, the ApiError body for every error, and the owner
// activity hook for owner-activity routes owned by other workstreams (POST /blockers/:id/decision, plan 3).
import Fastify, { type FastifyInstance } from "fastify";
import routesJson from "@studio/contracts/routes.json" with { type: "json" };
import { HttpError, dataRoot, readSettings } from "@studio/engine";
import { registerLocalGuard } from "./local-guard.ts";
import { registerPlugins, type ModuleLoader } from "./plugins.ts";
import type { AppDeps } from "./runtime.ts";
import { join } from "node:path";
import { registerEditorMedia } from "./editor/media.ts";
import { registerEditorRender } from "./editor/render.ts";
import { registerEditorProjects } from "./editor/projects.ts";
import { registerEditorInterchange } from "./editor/interchange.ts";
import { registerEditorDirector } from "./editor/director.ts";
import { registerEditorAssist } from "./editor/assist.ts";
import { registerEditorPublish } from "./editor/publish.ts";
import { registerSse } from "./sse.ts";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 4317;

interface RouteRow {
  method: string;
  path: string;
  owner: string;
  owner_activity: boolean;
}

/** Owner-activity routes of other workstreams; WS1's own routes report activity inside the engine. */
const FOREIGN_ACTIVITY = new Set((routesJson.routes as RouteRow[]).filter((r) => r.owner_activity && r.owner !== "WS1").map((r) => `${r.method} ${r.path}`));

export interface BuildOptions {
  logger?: boolean;
  /** Trusted code-level extension point. Never derived from HTTP, project files or settings. */
  theiaReadRegistry?: import('./theia-agent/tools.ts').TheiaReadRegistry;
  /** Trusted in-process seam for offline tests. No HTTP, project, or agent input can select an account driver. */
  accountDriver?: import('./editor/local-provider-accounts.ts').LocalAccountDriver;
  /** Module loader handed to registerPlugins (tests). */
  load?: ModuleLoader;
}

export async function buildServer(deps: AppDeps, opts: BuildOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
    const status = typeof (err as { statusCode?: unknown }).statusCode === "number" ? (err as { statusCode: number }).statusCode : 500;
    const code = status === 400 ? "invalid_request" : status === 404 ? "not_found" : "internal";
    if (status >= 500) app.log.error(err);
    return reply.code(status).send({ error: { code, message: status >= 500 ? "internal error" : (err as Error).message } });
  });
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: { code: "not_found", message: `${req.method} ${req.url} not found` } }));
  registerLocalGuard(app);

  app.addHook("onResponse", async (req, reply) => {
    if (reply.statusCode >= 300) return;
    const route = `${req.method} ${req.routeOptions.url ?? ""}`;
    if (!FOREIGN_ACTIVITY.has(route)) return;
    const id = (req.params as { id?: string }).id;
    const videoId = id ? deps.engine.videoOfBlocker(id) : null;
    if (videoId) deps.engine.ownerActivity(videoId);
    deps.engine.kick();
  });

  const { registerProviderAccounts } = await import('./editor/provider-accounts.ts');
  const accountDriver = opts.accountDriver ?? (await import('./editor/local-provider-accounts.ts')).createLocalAccountDriver();
  const accounts = registerProviderAccounts(app, accountDriver);
  (await import('./editor/plan-model-route.ts')).registerPlanModelRoute(app, accounts, accountDriver.models);
  const editorRoot = join(dataRoot(readSettings(deps.db)), "editor");
  await registerEditorMedia(app, editorRoot);
  (await import('./editor/waveform-peaks.ts')).registerEditorWaveformPeaks(app, editorRoot);
  (await import("./editor/library.ts")).registerEditorLibrary(app, editorRoot);
  await registerEditorRender(app, editorRoot);
  registerEditorProjects(app, editorRoot);
  (await import("./editor/versions.ts")).registerEditorVersions(app, editorRoot);
  await (await import("./editor/presets.ts")).registerEditorPresets(app, editorRoot);
  (await import("./editor/search.ts")).registerEditorSearch(app, editorRoot);
  (await import("./editor/fonts.ts")).registerEditorFonts(app, editorRoot);
  (await import('./editor/finish-pass.ts')).registerFinishPass(app, editorRoot);
  (await import('./editor/antigravity-handoff.ts')).registerAntigravityHandoff(app);
  (await import('./editor/visual-review.ts')).registerVisualReview(app, editorRoot);
  registerEditorInterchange(app, editorRoot);
  await registerEditorAssist(app, editorRoot);
  const director = registerEditorDirector(app, editorRoot, undefined, opts.theiaReadRegistry);
  (await import("./editor/tools.ts")).registerEditorTools(app, editorRoot);
  const shorts = await import("./editor/shorts.ts");
  shorts.registerEditorShorts(app, editorRoot);
  shorts.wireShortsRunner(app, director);
  await registerEditorPublish(app, editorRoot, deps);
  (await import("./editor/thumbnail.ts")).registerEditorThumbnails(app, editorRoot, deps);
  (await import("./editor/recommend.ts")).registerEditorRecommend(app, editorRoot);
  registerSse(app, deps.events);
  await registerPlugins(app, deps, opts.load);
  return app;
}
