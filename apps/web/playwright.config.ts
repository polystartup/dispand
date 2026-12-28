import { existsSync } from "node:fs";
import { defineConfig } from "@playwright/test";
import { authFile } from "./e2e/auth-file.ts";

/** Where the app sends its telemetry during the tests: `e2e/collector.mjs`, which zzz-telemetry.spec.ts reads. */
const COLLECTOR = "http://127.0.0.1:3199";
// Never reuse a server already on a port: the specs need fresh databases (custom-setup and
// assistant a first launch), and a server another checkout left there runs other code. A taken
// port fails the run at once, with Playwright saying which port is already used.
const reuseExistingServer = false;

// Vite 8.4 refuses a second dev server for the same project, command and config; the servers differ by port only.
const server = (port: number, extra: Record<string, string> = {}) => ({
  command: `pnpm exec vite dev --port ${port} --strictPort --bypass-lock`,
  url: `http://localhost:${port}`,
  env: {
    ...extra,
    DATABASE_URL: "pglite://memory",
    BETTER_AUTH_URL: `http://localhost:${port}`,
    DISPAND_GIT_FILE_URLS: "1",
    // Instrumented as in production, and exporting often; its idle connections kept (`e2e/keep-alive.mjs`).
    NODE_OPTIONS: "--import ./telemetry-preload.mjs --import ./e2e/keep-alive.mjs",
    OTEL_EXPORTER_OTLP_ENDPOINT: COLLECTOR,
    OTEL_BSP_SCHEDULE_DELAY: "200",
    OTEL_BLRP_SCHEDULE_DELAY: "200",
    OTEL_METRIC_EXPORT_INTERVAL: "1000",
  },
  reuseExistingServer,
});

/**
 * Matches the spec files with these names exactly (`pages` is not `yy-pages`). A name with no file throws: a renamed
 * spec would otherwise leave its project, or run in "main-1" beside the app it expects, without a word.
 */
const specs = (...names: string[]) => {
  const missing = names.filter((name) => !existsSync(new URL(`e2e/${name}.spec.ts`, import.meta.url)));
  if (missing.length) throw new Error(`playwright.config.ts names specs that don't exist: ${missing.join(", ")}`);
  return names.map((name) => `**/${name}.spec.ts`);
};
/**
 * The specs of "main-2" to "main-4", besides the ones every chain runs, balanced by the time each takes on CI (its log
 * gives each test's): about 400 s of tests per chain, theirs included. yz-axe is most of that: "main-3" scans its
 * pages in dark (`NOT_HERE`), "main-4" in light.
 */
const CHAINS = [
  ["skills", "tools", "widgets", "chat-motion", "chat-picker", "data", "touch", "yx-memory-pages", "yz-plugins-lifecycle"],
  ["workflows", "y-journey", "yx-memory", "yz-axe"],
  ["yy-data-steps", "yy-pages", "yz-assistant", "yz-axe"],
];
/** What a chain's specs leave to another chain: a project matches its tests by file, then describe, then title. */
const NOT_HERE = [undefined, /yz-axe\.spec\.ts (light |the sign-in page)/, /yz-axe\.spec\.ts dark /];

/** The projects of the specs that share an app and its owner: "main-1" takes every spec the others don't name. */
const main = [
  {
    name: "main-1",
    testIgnore: specs(
      "custom-setup",
      "consent-escalation",
      "inbox-pass",
      "invitation-workspaces",
      "load-copy",
      "plugin-scan",
      "assistant",
      "harness-choice",
      ...CHAINS.flat(),
    ),
    port: 3100,
  },
  ...CHAINS.map((chain, i) => ({
    name: `main-${i + 2}`,
    testMatch: specs("auth", "settings", ...chain, "yz-audit", "zzz-telemetry"),
    ...(NOT_HERE[i] && { grepInvert: NOT_HERE[i] }),
    port: 3103 + i,
  })),
];

/**
 * The own app of consent-escalation.spec.ts, inbox-pass.spec.ts, invitation-workspaces.spec.ts and load-copy.spec.ts, started with the
 * "custom-setup" project: there the person who started a run has a second before its question
 * escalates, which would move any other spec's questions, a manager may take over an item after 20 seconds, not a day, and an organization may have several
 * workspaces, where the other apps keep one as a self-hosted install does, and plugins are scanned by a stand-in
 * scanner, which plugin-scan.spec.ts reads (all development only).
 */
const CONSENT_APP = {
  project: "custom-setup",
  port: 3107,
  env: { DISPAND_STARTER_HOP_MS: "1000", DISPAND_UNLIMITED_WORKSPACES: "1", DISPAND_DEV_PLUGIN_SCANS: "1", DISPAND_TAKE_OVER_MS: "20000" },
};

const projects = [
  // Each "main-N" first runs its setup on the fresh app (auth.setup.ts: the owner, signed in), then
  // its specs start as that owner, with the cookies the setup saved.
  ...main.flatMap(({ name, port, ...match }) => [
    { name: `setup-${name}`, testMatch: /auth\.setup\.ts$/, use: { baseURL: `http://localhost:${port}` } },
    { name, ...match, dependencies: [`setup-${name}`], use: { baseURL: `http://localhost:${port}`, storageState: authFile(name) } },
  ]),
  // consent-escalation.spec.ts, inbox-pass.spec.ts, invitation-workspaces.spec.ts, load-copy.spec.ts and plugin-scan.spec.ts run here, on an app of their own (`CONSENT_APP`).
  {
    name: "custom-setup",
    testMatch: specs("custom-setup", "consent-escalation", "inbox-pass", "invitation-workspaces", "load-copy", "plugin-scan"),
    use: { baseURL: "http://localhost:3101" },
  },
  { name: "assistant", testMatch: specs("assistant"), use: { baseURL: "http://localhost:3102" } },
  { name: "harness-choice", testMatch: specs("harness-choice"), use: { baseURL: "http://localhost:3106" } },
];

export default defineConfig({
  testDir: "./e2e",
  // Removes the cookies the setup projects saved.
  globalTeardown: "./e2e/global-teardown.ts",
  // Required: more workers would share an app, its owner and its data (and zzz-telemetry.spec.ts
  // must stay last in its chain).
  workers: 1,
  // Each test with its time in CI's log: what the projects are balanced by (Playwright's default there prints dots).
  reporter: "list",
  // Playwright's 5 s and 30 s are too short for pages the dev server still compiles on a slow CI machine. No single
  // expectation or action takes longer than 15 s there (`actionTimeout` below), so a page that hangs still fails.
  timeout: 120_000,
  expect: { timeout: 15_000 },
  // A failed test keeps its trace in test-results/: a flake leaves more than its call log.
  // E2E_BROWSER runs the specs in another of Playwright's browsers: the artifact frame's isolation
  // is checked in "firefox" and "webkit" too (docs/security/browser.md).
  use: { actionTimeout: 15_000, trace: "retain-on-failure", browserName: (process.env.E2E_BROWSER ?? "chromium") as "chromium" | "firefox" | "webkit" },
  // "main-1" to "main-4": the chains of specs that share one app and one owner, run in file order,
  // each on its own server and database so CI runs them in parallel. Each starts with its setup
  // (auth.setup.ts: the owner), then auth.spec.ts and settings.spec.ts, and ends with yz-audit.spec.ts
  // and zzz-telemetry.spec.ts, which check that nothing its chain did leaked into telemetry or Audit.
  // A spec makes what it needs (an agent, Stem) with e2e/fixtures.ts, so it passes alone, and asserts
  // only on what it made (a list is never asserted empty: the unit tests do that). What still holds the
  // order is auth.spec.ts, which needs a first launch (it comes first), and zzz-telemetry, which reads
  // the whole chain's telemetry. "main-1" takes
  // every spec the others don't name, so a new spec always runs. "custom-setup", "assistant" (the
  // day-one acceptance) and "harness-choice" need an app with nothing set up (first launch: no harness, no Stem).
  projects,
  webServer: [
    { command: "node e2e/collector.mjs", url: `${COLLECTOR}/health`, reuseExistingServer },
    // CI runs one project per job (E2E_PROJECT) and starts only its app; a local run starts them all.
    ...projects
      .filter((p) => !p.name.startsWith("setup-") && (!process.env.E2E_PROJECT || p.name === process.env.E2E_PROJECT))
      .map((p) => server(Number(new URL(p.use.baseURL).port))),
    ...(!process.env.E2E_PROJECT || process.env.E2E_PROJECT === CONSENT_APP.project ? [server(CONSENT_APP.port, CONSENT_APP.env)] : []),
  ],
});
