import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    testTimeout: 20_000,
    include: ["test/unit/**/*.test.ts", "test/integration/**/*.test.ts", "test/live/**/*.test.ts"],
  },
});
