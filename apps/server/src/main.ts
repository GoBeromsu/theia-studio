// Server entry: `node apps/server/src/main.ts` (STUDIO_RUNTIME=fake for the fake kit). Binds 127.0.0.1 only.
//   STUDIO_HOST (default 127.0.0.1), STUDIO_PORT (default 4317; 0 = any free port), STUDIO_DB (default
//   <data_root>/studio.db), STUDIO_DATA_ROOT, STUDIO_TOOLS, STUDIO_YOUTUBE, STUDIO_YOUTUBE_STATE, STUDIO_YOUTUBE_LOG.
import { buildServer, DEFAULT_HOST, DEFAULT_PORT } from "./app.ts";
import { createRuntime } from "./runtime.ts";

const env = process.env;
const runtime = await createRuntime({
  env,
  log: (level, message, fields) => process.stderr.write(`${JSON.stringify({ level, message, ...fields })}\n`),
});
const app = await buildServer(runtime, { logger: env.STUDIO_LOG === "1" });
await runtime.publishing.recoverPending();
await runtime.engine.start();
const host = env.STUDIO_HOST ?? DEFAULT_HOST;
const port = Number(env.STUDIO_PORT ?? DEFAULT_PORT);
const address = await app.listen({ host, port });
process.stdout.write(`studio server listening on ${address}\n`);

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  await runtime.engine.stop();
  await app.close();
  runtime.db.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
