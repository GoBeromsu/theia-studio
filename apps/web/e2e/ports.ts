import { createServer } from "node:net";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

// Playwright workers inherit these ports from the config process.
export const FAKE_API_PORT = Number(process.env.STUDIO_E2E_FAKE_PORT ??= String(await freePort()));
export const WEB_PORT = Number(process.env.STUDIO_E2E_WEB_PORT ??= String(await freePort()));
