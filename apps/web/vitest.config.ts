import { defineConfig } from "vitest/config";

export default defineConfig({
  root: import.meta.dirname,
  test: { include: ["features/**/*.test.ts", "src/**/*.test.ts", "src/**/*.test.tsx"] },
});
