import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { INERT_MANIFEST_KEYS, isRefusedPluginPath, PLUGIN_MANIFESTS, REFUSED_MANIFEST_KEYS, SHOWN_MANIFEST_KEYS, SHOWN_PATHS } from "./plugin-parts.ts";

/**
 * What each pinned CLI reads from a plugin's folder, read from that version: Claude Code's
 * manifest registry and the paths its loader probes, Codex's manifest structs
 * (`core-plugins/src/manifest.rs`, `agent_plugin_manifest.rs`) and its loader's defaults.
 * Updating a CLI: read these again from the new version, then class anything new.
 */
const READ = {
  "claude-code": {
    version: "2.1.337",
    keys: [
      ...["$schema", "name", "displayName", "version", "description", "author", "homepage", "repository", "license", "keywords"],
      ...["defaultEnabled", "dependencies", "optionalDependencies", "metadata", "engines", "network"],
      ...["hooks", "commands", "agents", "skills", "outputStyles", "themes", "workflows", "channels", "mcpServers", "lspServers", "monitors"],
      ...["settings", "types", "userConfig", "binaries", "experimental"],
    ],
    paths: [
      ...[".claude-plugin/plugin.json", "plugin.json", ".mcp.json", ".lsp.json", "hooks/hooks.json", "monitors/monitors.json", "settings.json", "SKILL.md"],
      ...["commands/", "skills/", "agents/", "themes/", "output-styles/", "workflows/", "bin/", "hljs/"],
    ],
  },
  codex: {
    version: "0.174.0",
    keys: [
      ...["$schema", "name", "version", "description", "author", "homepage", "repository", "license", "keywords"],
      ...["skills", "mcpServers", "apps", "hooks", "interface", "extensions", "commands"],
    ],
    paths: [
      ".codex-plugin/plugin.json",
      ".claude-plugin/plugin.json",
      ".cursor-plugin/plugin.json",
      "plugin.json",
      "skills/",
      "hooks/hooks.json",
      ".mcp.json",
      ".app.json",
    ],
  },
};

const pinned = (file: string) => (JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")) as { dependencies: Record<string, string> }).dependencies;

test("the lists below were read from the CLIs the runner pins", () => {
  expect(pinned("../../../apps/runner/clis/claude-code/package.json")["@anthropic-ai/claude-code"]).toBe(READ["claude-code"].version);
  expect(pinned("../../../apps/runner/clis/package.json")["@openai/codex"]).toBe(READ.codex.version);
});

/**
 * The manifest files each CLI reads, checked on these versions with the real binaries: Codex's `find_plugin_manifest_path` and its
 * `DISCOVERABLE_PLUGIN_MANIFEST_PATHS`, Claude Code's loader. Updating a CLI: check again, then add its version here.
 */
const MANIFESTS_CHECKED_ON = { "claude-code": ["2.1.337", "2.1.358"], codex: ["0.174.0", "0.180.0"] };

test("the manifest files the review and the runner read are those the pinned CLIs read, checked on their versions", () => {
  expect(MANIFESTS_CHECKED_ON["claude-code"]).toContain(pinned("../../../apps/runner/clis/claude-code/package.json")["@anthropic-ai/claude-code"]);
  expect(MANIFESTS_CHECKED_ON.codex).toContain(pinned("../../../apps/runner/clis/package.json")["@openai/codex"]);
  const read = new Set(Object.values(READ).flatMap(({ paths }) => paths.filter((p) => p.endsWith("plugin.json"))));
  expect([...PLUGIN_MANIFESTS].sort()).toEqual([...read].sort());
});

test.each(Object.entries(READ))("every manifest key and path %s reads is shown, inert or refused", (_cli, { keys, paths }) => {
  for (const key of keys) expect(SHOWN_MANIFEST_KEYS.includes(key) || INERT_MANIFEST_KEYS.includes(key) || key in REFUSED_MANIFEST_KEYS, key).toBe(true);
  for (const path of paths) expect(SHOWN_PATHS.includes(path) || isRefusedPluginPath(path) || isRefusedPluginPath(`${path}x`), path).toBe(true);
});

test("no part is both kept and refused", () => {
  for (const key of [...SHOWN_MANIFEST_KEYS, ...INERT_MANIFEST_KEYS]) expect(key in REFUSED_MANIFEST_KEYS, key).toBe(false);
  for (const path of SHOWN_PATHS) expect(isRefusedPluginPath(path) || isRefusedPluginPath(`${path}x`), path).toBe(false);
});
