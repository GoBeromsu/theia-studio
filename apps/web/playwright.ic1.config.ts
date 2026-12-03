import { defineConfig, devices } from "@playwright/test";
import { WEB_PORT } from "./e2e/ports.ts";

const apiUrl = process.env.STUDIO_IC1_API_URL;
const videoId = process.env.STUDIO_IC1_VIDEO_ID;
if (!apiUrl || !videoId) throw new Error("IC1 e2e requires STUDIO_IC1_API_URL and STUDIO_IC1_VIDEO_ID; no fake server is used");

export default defineConfig({
  testDir: "e2e",
  testMatch: "ic1.spec.ts",
  outputDir: "dist/ic1-results",
  workers: 1,
  reporter: "list",
  use: { baseURL: `http://127.0.0.1:${WEB_PORT}`, trace: "retain-on-failure" },
  projects: [{ name: "ic1-chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1600, height: 1000 } } }],
  webServer: {
    command: `vite --host 127.0.0.1 --port ${WEB_PORT} --strictPort`,
    url: `http://127.0.0.1:${WEB_PORT}`,
    env: { STUDIO_API_URL: apiUrl },
    reuseExistingServer: false,
  },
});
