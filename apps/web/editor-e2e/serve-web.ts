/** Vite needs its own environment so concurrently running tests cannot see another proxy target. */
import { createServer } from 'vite';
import { join } from 'node:path';

const cache = process.env.STUDIO_E2E_TMP;
if (!cache || !/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.STUDIO_API_URL ?? '')) {
  throw new Error('This entry point is only used by the isolated editor test fixture.');
}
const server = await createServer({
  // Ignore any developer .env.local or VITE_* secrets in the checkout.
  envDir: false, cacheDir: join(cache, 'vite'),
  // Each test starts a fresh Vite. An unrelated working-tree edit must not remount an active test page.
  server: { host: '127.0.0.1', port: 0, strictPort: true, hmr: false, watch: null },
});
await server.listen();
const address = server.httpServer?.address();
if (!address || typeof address === 'string') throw new Error('Missing Vite port');
console.log(`Editor test web: http://127.0.0.1:${address.port}`);
process.once('SIGTERM', () => { void server.close().then(() => process.exit(0)); });
