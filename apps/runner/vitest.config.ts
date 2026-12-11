import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The real-hub tests open a PGlite database and hash a password, and other tests spawn the CLI
// entry point or install.sh: seconds each when files run in parallel on a busy machine. The sandbox
// tests' Claude Code is installed once, before them (`test/sandbox/claude-code.setup.ts`).
// Coverage: measured on CI's unit-test jobs and printed in their logs, with no threshold yet. Not on
// the PostgreSQL jobs, which run the same code again. `include` counts the files no test loads too.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    setupFiles: ["@dispand/domain/test-wait"],
    globalSetup: ["test/sandbox/claude-code.setup.ts"],
    coverage: {
      enabled: Boolean(process.env.CI) && !process.env.DISPAND_TEST_DATABASE_URL,
      provider: "v8",
      reporter: ["text-summary", ["lcovonly", { projectRoot: fileURLToPath(new URL("../../", import.meta.url)) }]],
      include: ["src/**/*.{ts,tsx}"],
    },
  },
});
