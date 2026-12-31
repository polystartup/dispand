// The config overrides every Codex session starts with: Dispand's permission profile.
import { GRANT_HEADER } from "../subscriptions/relay.ts";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { realOf } from "../boundary.ts";
import type { JsonValue } from "./protocol/serde_json/JsonValue.ts";

/** The permission profile Codex sessions run under, unless the machine allows bypass. */
export const PROFILE = "dispand";
/** Codex's built-in profile with no sandbox: only with `allowBypass`, or in the container runner's worker. */
export const BYPASS_PROFILE = ":danger-full-access";

/**
 * What a restricted session (a limited Job) turns off, beyond its profile (`codexConfig`): every
 * native tool a switch removes (shell, view_image, web search, image generation, browser and
 * computer use, apps and plugins, subagents, goals, sleep, asking the person), hooks, memories and
 * the skills catalog. Checked with codex 0.180.0 on what the model is sent: what stays is code
 * mode's `exec`/`wait` (an isolate with no file system or network, calling only these tools),
 * `apply_patch` (set by the model's catalog entry, no switch: inert, as the session's turns get no
 * environment), the clock, the MCP resource tools, `submit_outputs` and the Job's server.
 */
const RESTRICTED: Record<string, JsonValue> = {
  features: {
    shell_tool: false,
    unified_exec: false,
    view_image: false,
    standalone_web_search: false,
    image_generation: false,
    browser_use: false,
    browser_use_external: false,
    in_app_browser: false,
    computer_use: false,
    apps: false,
    plugins: false,
    tool_suggest: false,
    skill_mcp_dependency_install: false,
    multi_agent: false,
    multi_agent_v2: false,
    goals: false,
    sleep_tool: false,
    hooks: false,
    memories: false,
  },
  agents: { enabled: false },
  web_search: "disabled",
  tools: { experimental_request_user_input: { enabled: false } },
  skills: { include_instructions: false, bundled: { enabled: false } },
  include_collaboration_mode_instructions: false,
};

/**
 * What every session turns off, as it reaches beyond the session with the machine user's own sign-ins: the account's
 * apps (connectors, cloud automations, shared pages), their browser and desktop, and the memories of their other
 * sessions. Codex has no list of what is allowed, so `restricted-tools.test.ts` fails on a tool nobody has classified.
 */
const OUTSIDE = { apps: false, browser_use: false, browser_use_external: false, in_app_browser: false, computer_use: false, memories: false };

/**
 * What a steered session (`asRun`) turns off beyond its profile and `OUTSIDE`: the user's hooks, Codex's plugins (their hooks
 * and servers), and MCP servers a skill would install. Its MCP comes only from the servers the runner attaches.
 */
const STEERED_FEATURES = { ...OUTSIDE, hooks: false, plugins: false, skill_mcp_dependency_install: false, tool_suggest: false };

/**
 * Codex's second helpers, the ones that get the session's own tools (`dynamicTools`): where the runner serves the Job's tools
 * that way (a worker's `SessionTools`), a helper calls them as the session does, asked about the same way.
 */
/** How many helpers Codex runs at once: lifts the CLI's default; the Job's spending, time and container size bound it. */
const HELPERS_AT_ONCE = 100;
const HELPER_TOOLS = {
  multi_agent: false,
  multi_agent_v2: { enabled: true, max_concurrent_threads_per_session: HELPERS_AT_ONCE },
  multi_agent_v2_dynamic_tools: true,
};

/** Why a steered session doesn't start on a Codex whose own command rules would let commands run unasked (`codexRules`). */
export const STEERED_RULES_REFUSED =
  "This conversation received outside text, so every command must ask, and Codex's own rules let some run unasked: move away the .rules files in its home's rules folder, /etc/codex/rules and any .codex/rules above the run folder, or go on with Claude Code";

/**
 * Whether Codex has command rules of its own: in its home (`rules/*.rules`), the machine's (/etc/codex), or a project's
 * (`.codex/rules` in the session folder or, with `above`, any folder above it, which Codex reads for a project it trusts; a
 * worker mounts only the session folder). An allow rule there runs a matching command without any approval request, and no
 * setting turns them off (checked with codex 0.175.0).
 */
export function codexRules(codexHome: string | undefined, cwd: string, above: boolean): boolean {
  const dirs = [join(codexHome || join(homedir(), ".codex"), "rules"), "/etc/codex/rules", join(cwd, ".codex", "rules")];
  for (let dir = dirname(cwd); above; dir = dirname(dir)) {
    dirs.push(join(dir, ".codex", "rules"));
    if (dirname(dir) === dir) break;
  }
  return dirs.some((dir) => {
    try {
      return readdirSync(dir).some((name) => name.endsWith(".rules"));
    } catch {
      return false;
    }
  });
}

/**
 * Overrides for `thread/start` and `thread/resume`. Without bypass, profile `dispand`: the
 * built-in `:workspace` (read everywhere, write in the session folder), minus every path in
 * `denied` (`codexDenied`: the runner's config, the CLIs' user config and credentials, as given,
 * as real paths and where their symlinks lead) denied outright, the session's skill packages (`pluginsDir`)
 * and the runner's copies of Codex (`copiesDir`) readable only, and the folder's own Codex config and instructions (`.codex`, `.agents`,
 * `AGENTS.md`, `AGENTS.override.md`) read-only. Network on, as for Claude Code's Bash. No
 * `DISPAND_*` variable reaches a shell. The runner never marks a project trusted. Restricted:
 * `:read-only` minus `denied`, no network, and `RESTRICTED`, bypass or not. Always: `OUTSIDE`.
 */
export function codexConfig(o: {
  denied: string[];
  codexHome?: string;
  pluginsDir?: string;
  /** Where the runner keeps the copy of Codex the session runs (`CodexCopies`). */
  copiesDir?: string;
  bypass: boolean;
  restricted?: boolean;
  steered?: boolean;
  /** The Job's tools come as the session's own tools (`SessionTools`): its helpers get them too (`HELPER_TOOLS`). */
  helperTools?: boolean;
  mcpServers?: Record<string, JsonValue>;
  modelBaseUrl?: string;
  subscriptionRelay?: { url: string; grant: string };
}): Record<string, JsonValue> {
  if (o.modelBaseUrl && o.subscriptionRelay) throw new Error("a session uses the runner's model key or a personal subscription, never both");
  // In a worker, the model is reached through the supervisor, which adds the runner's key.
  const provider: Record<string, JsonValue> = o.modelBaseUrl
    ? { model_provider: "dispand", model_providers: { dispand: { name: "Dispand runner", base_url: `${o.modelBaseUrl}/v1`, wire_api: "responses" } } }
    : // A personal subscription: the supervisor's relay attaches the person's credential, so the worker holds none (no key variable, no login).
      // Each request presents its grant in a header, never in the URL a transcript could keep.
      o.subscriptionRelay
      ? {
          model_provider: "subscription",
          model_providers: {
            subscription: {
              name: "Personal subscription",
              base_url: o.subscriptionRelay.url,
              wire_api: "responses",
              http_headers: { [GRANT_HEADER]: o.subscriptionRelay.grant },
            },
          },
        }
      : {};
  const shell = {
    ...provider,
    features: o.helperTools ? { ...OUTSIDE, ...HELPER_TOOLS } : OUTSIDE,
    agents: { max_threads: HELPERS_AT_ONCE },
    shell_environment_policy: { exclude: ["DISPAND_*"] },
    ...(o.mcpServers && Object.keys(o.mcpServers).length > 0 ? { mcp_servers: o.mcpServers } : {}),
  };
  const filesystem: Record<string, JsonValue> = {};
  for (const path of o.denied) filesystem[path] = "deny";
  if (o.restricted) {
    return {
      default_permissions: PROFILE,
      permissions: { [PROFILE]: { extends: ":read-only", filesystem, network: { enabled: false } } },
      ...shell,
      ...RESTRICTED,
    };
  }
  if (o.bypass) return { default_permissions: BYPASS_PROFILE, ...shell };
  // Native plugin code and skills are readable on macOS; config, credentials and plugin state
  // remain under the existing deny rules. Paths come only from the runner's local environment.
  // On Linux, Codex reopens nothing it may only read inside a hidden folder: they stay hidden (`nativeTwins`).
  const home = o.codexHome || join(homedir(), ".codex");
  for (const path of [join(home, "plugins", "cache"), join(home, "plugins", "marketplaces"), join(home, "skills")]) {
    // Codex's sandbox mounts every path it is given: a missing one (a fresh Codex home) would fail every command.
    if (!existsSync(path)) continue;
    filesystem[path] = "read";
    filesystem[realOf(path)] = "read";
  }
  if (o.pluginsDir) filesystem[o.pluginsDir] = "read";
  // Read-only wherever it is: in a temporary folder, which a session may write, its modes alone wouldn't protect it.
  if (o.copiesDir) filesystem[o.copiesDir] = "read";
  filesystem[":workspace_roots"] = { ".": "write", ".codex": "read", ".agents": "read", "AGENTS.md": "read", "AGENTS.override.md": "read" };
  return {
    default_permissions: PROFILE,
    permissions: { [PROFILE]: { extends: ":workspace", filesystem, network: { enabled: true } } },
    ...shell,
    ...(o.steered ? { features: { ...shell.features, ...STEERED_FEATURES } } : {}),
  };
}
