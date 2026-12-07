import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 20000,
    hookTimeout: 30000,
    coverage: {
      provider: "v8",
      include: [
        "packages/core/**/*.ts",
        "packages/engine/**/*.ts",
        "apps/bot/**/*.ts",
        "apps/api/**/*.ts",
      ],
      reporter: ["text", "json-summary"],
    },
  },
});
