import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "extension/src/**/*.test.ts", "scripts/**/*.test.ts"],
    // Several tests spawn git, esbuild or a server process, and the first extension test imports the whole module
    // graph. Each takes 1-2 s alone but can pass the 5 s default when the full suite runs in parallel.
    testTimeout: 20_000
  }
});
