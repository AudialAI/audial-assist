import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "test/e2e",
  timeout: 60_000,
  // GitHub's Windows machines sometimes take more than the default 5 s to start the app and its assistant.
  expect: { timeout: process.platform === "win32" ? 15_000 : 5_000 },
  workers: 1,
  reporter: [["list"]],
});
