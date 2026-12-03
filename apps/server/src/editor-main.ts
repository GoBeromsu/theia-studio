/** Editor-first runtime. The historical order engine is available separately; merely opening
 * a timeline must NEVER resume a pending channel upload or start a paid worker. */
import { buildServer, DEFAULT_PORT } from './app.ts';
import { createRuntime } from './runtime.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';
const root = process.env.STUDIO_DATA_ROOT || join(homedir(), 'StudioData', 'cutroom');
const env = {
  ...process.env,
  STUDIO_DATA_ROOT: root,
  STUDIO_DB: process.env.STUDIO_DB || join(root, 'studio.db'),
};
const runtime = await createRuntime({ env });
const app = await buildServer(runtime);
const address = await app.listen({ host: '127.0.0.1', port: Number(process.env.STUDIO_PORT || DEFAULT_PORT) });
console.log(`Cutroom API: ${address}`);
let closing = false;
async function stop() {
  if (closing) return;
  closing = true;
  await app.close();
  runtime.db.close();
  process.exit(0);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
