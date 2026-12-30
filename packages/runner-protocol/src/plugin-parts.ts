/**
 * What the pinned CLIs load from a plugin's folder, each part classed once for both sides: the
 * review screen shows every `shown` part in full (`packages/domain/src/plugins/native-code.ts`),
 * the runner's view keeps only `shown` and `inert` ones (`apps/runner/src/sandbox/native-plugins.ts`),
 * and a manifest key in neither list never reaches a CLI. The lists of what each pinned CLI reads
 * are in `plugin-parts.test.ts`: a CLI update that reads a new part fails there until it is classed.
 */

/**
 * Every manifest file a pinned CLI reads, the one list for the review screen and the runner: the
 * dot-folder ones in Codex's order of choice (it takes a root `plugin.json` declaring its `$schema`
 * first, then the first of these that exists), then the root one. Checked against each pinned CLI
 * in `plugin-parts.test.ts`.
 */
export const PLUGIN_MANIFESTS = [".codex-plugin/plugin.json", ".claude-plugin/plugin.json", ".cursor-plugin/plugin.json", "plugin.json"];

/** Manifest keys that describe the plugin and load nothing: kept as they are. */
export const INERT_MANIFEST_KEYS = ["$schema", "name", "displayName", "version", "description", "author", "homepage", "repository", "license", "keywords"];

/** Manifest keys whose parts the review screen shows in full (skills, commands and agents as instructions): kept. */
export const SHOWN_MANIFEST_KEYS = ["hooks", "mcpServers", "lspServers", "monitors", "commands", "agents", "skills"];

/**
 * Manifest keys the runner drops, each with what it would load. Any key outside the two lists
 * above is dropped too: this list only says why for the ones the pinned CLIs read.
 */
export const REFUSED_MANIFEST_KEYS: Record<string, string> = {
  settings: "settings merged into the session's",
  experimental: "components under a shape that may change: monitors, themes, output styles",
  outputStyles: "a system prompt the CLI may apply by itself",
  themes: "display themes",
  workflows: "workflow scripts the CLI runs",
  channels: "message channels with their own servers",
  userConfig: "values asked of a person at install, filled into commands",
  binaries: "files fetched from the network into bin/ at install",
  types: "a TypeScript declaration file",
  dependencies: "other plugins to install",
  optionalDependencies: "other plugins to install",
  defaultEnabled: "whether the plugin starts enabled",
  engines: "the CLI versions it accepts",
  network: "network access it asks for",
  metadata: "free data the CLI may read",
  apps: "ChatGPT apps (`.app.json`)",
  interface: "how Codex presents it, its starter prompts included",
  extensions: "vendor extensions, an onboarding skill included",
};

/** Folders a CLI reads by convention whose files the runner drops (with the files under them). */
export const REFUSED_FOLDERS = ["output-styles/", "themes/", "workflows/", "hljs/"];

/** Files at the plugin's root a CLI reads by convention, dropped by the runner. */
export const REFUSED_FILES = ["settings.json", ".app.json"];

/** Files and folders a CLI reads by convention whose parts the review screen shows. */
export const SHOWN_PATHS = [
  ...PLUGIN_MANIFESTS,
  ".mcp.json",
  "mcp.json",
  "hooks/hooks.json",
  "hooks.json",
  ".lsp.json",
  "monitors/monitors.json",
  "bin/",
  "skills/",
  "commands/",
  "agents/",
  "SKILL.md",
];

/** Whether the runner drops `path` from a plugin's view: under a refused folder, or a refused root file. */
export const isRefusedPluginPath = (path: string) => REFUSED_FILES.includes(path) || REFUSED_FOLDERS.some((f) => path.startsWith(f));

/** Whether a manifest key reaches a CLI. */
export const isKeptManifestKey = (key: string) => INERT_MANIFEST_KEYS.includes(key) || SHOWN_MANIFEST_KEYS.includes(key);
