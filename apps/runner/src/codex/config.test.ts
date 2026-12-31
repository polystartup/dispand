import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { codexDenied } from "../boundary.ts";
import clis from "../../clis/package.json" with { type: "json" };
import { codexConfig } from "./config.ts";
import { RESTRICTED_CODEX } from "./version.ts";

/** Off in every session: what reaches beyond it with the machine user's sign-ins. */
const OUTSIDE = { apps: false, browser_use: false, browser_use_external: false, in_app_browser: false, computer_use: false, memories: false };

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

test("every denied path is denied; skill packages are readable only", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "codex-config-")));
  made.push(base);
  await mkdir(join(base, "dotfiles", "codex"), { recursive: true });
  await symlink(join(base, "dotfiles", "codex"), join(base, ".codex"));
  const denied = codexDenied([join(base, ".codex"), join(base, ".claude.json")]);
  // A Codex home with its plugin folders and no skills folder: a missing one gets no grant.
  const home = join(base, "codex-home");
  await mkdir(join(home, "plugins", "cache"), { recursive: true });
  await mkdir(join(home, "plugins", "marketplaces"), { recursive: true });
  const config = codexConfig({ denied, codexHome: home, pluginsDir: join(base, "plugins"), bypass: false });
  expect(config).toEqual({
    default_permissions: "dispand",
    permissions: {
      dispand: {
        extends: ":workspace",
        filesystem: {
          [join(home, "plugins", "cache")]: "read",
          [join(home, "plugins", "marketplaces")]: "read",
          [join(base, ".codex")]: "deny",
          [join(base, "dotfiles", "codex")]: "deny",
          [join(base, ".claude.json")]: "deny",
          [join(base, "plugins")]: "read",
          ":workspace_roots": { ".": "write", ".codex": "read", ".agents": "read", "AGENTS.md": "read", "AGENTS.override.md": "read" },
        },
        network: { enabled: true },
      },
    },
    features: OUTSIDE,
    agents: { max_threads: 100 },
    shell_environment_policy: { exclude: ["DISPAND_*"] },
  });
});

test.each([{}, { bypass: true }, { steered: true }, { restricted: true }])(
  "no session (%o) reaches the machine user's account, browser, desktop or other sessions",
  (o) => {
    expect(codexConfig({ denied: [], bypass: false, ...o }).features).toMatchObject(OUTSIDE);
  },
);

test.each([{}, { bypass: true }, { steered: true }, { helperTools: true }])("a session (%o) lifts Codex's default number of helpers at once", (o) => {
  const config = codexConfig({ denied: [], bypass: false, ...o });
  expect(config.agents).toEqual({ max_threads: 100 });
  if (o.helperTools) expect(config.features).toMatchObject({ multi_agent_v2: { enabled: true, max_concurrent_threads_per_session: 100 } });
});

test("a restricted session has no helpers at all, whatever its tools", () => {
  const config = codexConfig({ denied: [], bypass: false, restricted: true, helperTools: true });
  expect(config.agents).toEqual({ enabled: false });
  expect(config.features).toMatchObject({ multi_agent: false, multi_agent_v2: false });
});

test.each([{}, { bypass: true }, { steered: true }])("a session (%o) whose Job tools are its own gives them to its helpers", (o) => {
  expect(codexConfig({ denied: [], bypass: false, helperTools: true, ...o }).features).toMatchObject({
    ...OUTSIDE,
    multi_agent: false,
    multi_agent_v2: { enabled: true },
    multi_agent_v2_dynamic_tools: true,
  });
});

test.each([{}, { bypass: true }, { steered: true }])("a session (%o) whose Job tools are MCP servers keeps Codex's first helpers", (o) => {
  expect(codexConfig({ denied: [], bypass: false, ...o }).features).not.toHaveProperty("multi_agent_v2");
});

test("the image's Codex is the one the offered tools were checked on: after an update, run restricted-tools.test.ts on it, then move RESTRICTED_CODEX", () => {
  expect(clis.dependencies["@openai/codex"]).toBe(RESTRICTED_CODEX);
});

test("bypass selects Codex's unsandboxed profile, still without DISPAND_* in shells", () => {
  expect(codexConfig({ denied: ["/x"], bypass: true })).toEqual({
    default_permissions: ":danger-full-access",
    features: OUTSIDE,
    agents: { max_threads: 100 },
    shell_environment_policy: { exclude: ["DISPAND_*"] },
  });
});

test("native plugin code is readable while Codex settings and credentials stay denied", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "codex-home-")));
  made.push(home);
  await mkdir(join(home, "plugins", "cache"), { recursive: true });
  await mkdir(join(home, "skills"));
  const config = codexConfig({ denied: [home], codexHome: home, bypass: false });
  const fs = (config.permissions as { dispand: { filesystem: Record<string, unknown> } }).dispand.filesystem;
  expect(fs[home]).toBe("deny");
  expect(fs[join(home, "plugins", "cache")]).toBe("read");
  expect(fs[join(home, "skills")]).toBe("read");
  expect(fs[join(home, "config.toml")]).toBeUndefined();
  expect(fs[join(home, "auth.json")]).toBeUndefined();
});

test("an empty local Codex home uses the normal absolute default", () => {
  expect(codexConfig({ denied: [], codexHome: "", bypass: false })).toEqual(codexConfig({ denied: [], bypass: false }));
});
