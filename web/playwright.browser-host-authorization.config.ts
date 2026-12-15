import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "host-browser-authorization.spec.ts",
  reporter: "list",
  timeout: 240_000,
  retries: 0,
  workers: 1,
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  use: { trace: "off", video: "off", screenshot: "off" },
});
