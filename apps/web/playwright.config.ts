import { defineConfig, devices } from "@playwright/test";
import { FAKE_API_PORT, WEB_PORT } from "./e2e/ports.ts";
import { createServer } from "node:net";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}
const FEATURE_FAKE_PORT = Number(process.env.STUDIO_FEATURE_FAKE_PORT ??= String(await freePort()));
const FEATURE_WEB_PORT = Number(process.env.STUDIO_FEATURE_WEB_PORT ??= String(await freePort()));

// Screen e2e tests: Vite proxies /api to the shared fake server, both on free ports. Tests reset their scenario
// before each test, so they run one at a time. Real-server IC1 tests have a separate config.
export default defineConfig({
  testDir: ".",
  testIgnore: "**/ic1.spec.ts",
  outputDir: process.env.STUDIO_LEGACY_E2E_OUTPUT_DIR || "test-results/operations",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: { baseURL: `http://127.0.0.1:${WEB_PORT}`, trace: "retain-on-failure" },
  projects: [{ name: "chromium", testMatch: /\/e2e\/[^/]+\.spec\.ts$/, testIgnore: ["**/features/**", "**/ic1.spec.ts"], use: { ...devices["Desktop Chrome"], viewport: { width: 1600, height: 1000 } } }, { name: "features", testMatch: "features/*/e2e/*.spec.ts", use: { ...devices["Desktop Chrome"], viewport: { width: 1600, height: 1000 }, baseURL: `http://127.0.0.1:${FEATURE_WEB_PORT}` } }],
  webServer: [
    { command: `node ../../packages/fake-server/src/cli.ts --port ${FEATURE_FAKE_PORT}`, url: `http://127.0.0.1:${FEATURE_FAKE_PORT}/settings`, reuseExistingServer: false },
    { command: `vite --host 127.0.0.1 --port ${FEATURE_WEB_PORT} --strictPort`, url: `http://127.0.0.1:${FEATURE_WEB_PORT}`, env: { STUDIO_API_URL: `http://127.0.0.1:${FEATURE_FAKE_PORT}` }, reuseExistingServer: false, timeout: 120_000 },
    {
      command: `node e2e/start-fake-server.ts ${FAKE_API_PORT}`,
      url: `http://127.0.0.1:${FAKE_API_PORT}/settings`,
      reuseExistingServer: false,
    },
    {
      command: `vite --host 127.0.0.1 --port ${WEB_PORT} --strictPort`,
      url: `http://127.0.0.1:${WEB_PORT}`,
      env: { STUDIO_API_URL: `http://127.0.0.1:${FAKE_API_PORT}` },
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
