// The MCP servers a session gets: by URL from Dispand, or the runner's own (runner tools).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { isAbsolute, resolve } from "node:path";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { Client, type Tool } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  JOB_SERVER_NAME,
  JOB_TOOLS_SERVER,
  marksReadOnly,
  mcpActionName,
  McpAction,
  type McpServerRef,
  type SessionToolPermissions,
  SHORT,
} from "@dispand/runner-protocol";
import { overlapping, type RunnerConfig } from "./config.ts";
import type { JsonValue } from "./codex/protocol/serde_json/JsonValue.ts";
import { cleanJson, FRAME_BUDGET, protocolString } from "./sanitize.ts";
import { PROXY_SPEC, PROXY_TOKEN, type ProxySpec } from "./mcp-proxy.ts";
import type { Launch } from "./plugin-servers.ts";
import { Told } from "./failure.ts";
import { SESSION_CALL_TIMEOUT_MS } from "./sandbox/egress.ts";
import { PUBLIC_ONLY_NOTE, TOOL_NEEDS_GVISOR } from "./sandbox/worker.ts";

/** A server the runner starts: one of its config's, from the home folder, or a plugin's `Launch`, from its `cwd`. */
/** `secrets`: values it may echo that aren't in `env` (a plugin's, when `env` only starts its worker). */
export type LocalServer = NonNullable<RunnerConfig["mcpServers"]>[string] & { cwd?: string; secrets?: string[] };

/** `env` values, 4 characters or more, longest first: what a server has and may echo. A plugin's two folders are paths, not secrets. */
function secretsOf(env: Record<string, string> | undefined, more: string[] = []): string[] {
  const values = Object.entries(env ?? {}).flatMap(([key, value]) => (key === "PLUGIN_ROOT" || key === "PLUGIN_DATA" ? [] : [value]));
  return [...new Set([...values, ...more].filter((v) => v.length >= 4))].sort((a, b) => b.length - a.length);
}

/** A session's MCP server the runner won't give it: the session ends before its CLI starts. */
export class ToolRefused extends Told {
  override name = "ToolRefused";
}

/** Server names only Dispand gives a session: its own `dispand`, the Job's `job` and `job_tools`. */
export const RESERVED_SERVERS: readonly string[] = ["dispand", JOB_SERVER_NAME, JOB_TOOLS_SERVER];

/** A server the CLI loaded under a reserved name that Dispand didn't attach to this session, if any: it would take that name's exemptions. */
export function reservedTaken(loaded: Iterable<string>, ours: Iterable<string>): string | undefined {
  const own = new Set(ours);
  return [...loaded].find((name) => RESERVED_SERVERS.includes(name) && !own.has(name));
}

/**
 * Claude Code names a server's tools `mcp__<server>__<tool>`, with the server's name's other
 * characters made `_`: the policy reads the server as the first segment (`toolPolicy`). A loaded
 * server Dispand didn't attach whose prefix holds `__` or ends in `_` would read as another
 * (`job__x` or `job_` as `job`) and take its grants: the first such server, if any. Dispand's own
 * names do neither.
 */
export function ambiguousServer(loaded: Iterable<string>, ours: Iterable<string>): string | undefined {
  const own = new Set(ours);
  return [...loaded].find((name) => {
    const prefix = name.replace(/[^a-zA-Z0-9_-]/g, "_");
    // A trailing `_` joins the separator (`job_` reads as `job`); `tool.abc` reads as `tool_abc`.
    return !own.has(name) && (prefix.includes("__") || prefix.endsWith("_") || own.has(prefix));
  });
}

/** Ends a session whose CLI loaded a server whose tool names could read as another server's. */
export const ambiguousServerError = (server: string) =>
  `An MCP server named ${server} was loaded, whose tool names could pass for another server's: this session stopped before its first turn. Rename it with letters, digits and single underscores, unlike this session's own servers.`;

/** Ends a session whose CLI loaded another server under a reserved name. */
export const reservedTakenError = (server: string) =>
  `An MCP server named ${server} was loaded, a name only Dispand gives a session: this session stopped before its first turn. Rename it.`;

/** The server name Dispand's connector takes in its docs and packages: no session loads one of that name. */
export const CONNECTOR_SERVER = "dispand-connector";
/** The name of Dispand's own Claude Code and Codex plugin, which brings the connector: no session loads it. */
export const CONNECTOR_PLUGIN = "dispand";

/**
 * Whether `url` is the connector of this runner's own Dispand (`server`): its `/mcp` or `/mcp/chatgpt`,
 * whatever the host's case, an explicit default port, a trailing slash or a query.
 */
export function isConnectorUrl(url: string, server: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  let path = u.pathname;
  while (path.endsWith("/")) path = path.slice(0, -1);
  const at = u.origin + path;
  return [new URL("/mcp", server).href, new URL("/mcp/chatgpt", server).href].includes(at);
}

/** Whether a loaded server's name is the connector's, alone or as a Claude Code plugin's (`plugin:<plugin>:<server>`, `plugin_<plugin>_<server>`). */
export const isConnectorName = (name: string) =>
  name === CONNECTOR_SERVER ||
  (name.startsWith("plugin:") && name.endsWith(`:${CONNECTOR_SERVER}`)) ||
  (name.startsWith("plugin_") && name.endsWith(`_${CONNECTOR_SERVER}`));

/** Ends a session whose CLI loaded Dispand's connector anyway: it would act with a person's grant in every Job. */
export const connectorLoadedError = (server: string) =>
  `The MCP server ${server} is Dispand's own connector, which no session may load: this session stopped before its first turn. Remove it, or the plugin that brings it, from this runner's machine user.`;

/**
 * `refs` plus Dispand's two servers when the session has a Job token: always `/mcp/job` and
 * `/mcp/job/tools` of this runner's own configured server, with the token as their bearer. The address is never the
 * start's to give, so a start can't make the runner send the token, or the tools' unasked
 * calls, anywhere else.
 */
export function withJobServer(refs: McpServerRef[], server: string, jobToken: string | undefined): McpServerRef[] {
  if (jobToken === undefined) return refs;
  const headers = { authorization: `Bearer ${jobToken}` };
  const ours = (name: string, path: string): McpServerRef => ({ name, type: "http", url: new URL(path, server).href, transport: "streamable-http", headers });
  // `job`: Dispand's own tools, which run unasked. `job_tools`: the agent's tools reached by URL,
  // called on Dispand's server; each of their calls asks the owner, like any other MCP tool.
  return [...refs, ours(JOB_SERVER_NAME, "/mcp/job"), ours(JOB_TOOLS_SERVER, "/mcp/job/tools")];
}

/**
 * Initial per-action MCP grants and their managed servers, in the CLI's naming. Runner refs
 * may carry Job or workflow grants; the Job tools server is present only with Job context.
 * The runner derives every name from a server it starts and an action Dispand named: nothing
 * here can name a command, a file tool or another server's tool. Live updates only narrow.
 */
export function unaskedTools(
  refs: McpServerRef[],
  jobTools: string[] | undefined,
  harness: "claude-code" | "codex" = "codex",
): { names: Map<string, string>; servers: string[] } {
  const runner = refs.flatMap((ref) => (ref.type !== "http" ? [ref] : []));
  // Each name with the server it was granted on: a call gets it only from that server (`toolPolicy`).
  return {
    names: new Map([
      ...(jobTools ?? []).map((name) => [`mcp__${JOB_TOOLS_SERVER}__${name}`, JOB_TOOLS_SERVER] as const),
      ...runner.flatMap((ref) => (ref.unasked ?? []).map((action) => [`mcp__${ref.name}__${mcpActionName(action, harness)}`, ref.name] as const)),
    ]),
    servers: [...(jobTools === undefined ? [] : [JOB_TOOLS_SERVER]), ...runner.map((ref) => ref.name)],
  };
}

/** Denials only accumulate during a session; removing a runner server blocks all its actions. */
export function deniedTools(refs: McpServerRef[], harness: "claude-code" | "codex") {
  const key = (server: string, action: string) => `mcp__${server}__${mcpActionName(action, harness)}`;
  const servers = refs.filter((ref) => ref.type !== "http");
  const names = new Set(servers.flatMap((ref) => (ref.denied ?? []).map((action) => key(ref.name, action))));
  const removed = new Set<string>();
  return {
    names,
    blocks: (name: string) => names.has(name) || [...removed].some((server) => name.startsWith(`mcp__${server}__`)),
    narrow(update: SessionToolPermissions[]) {
      for (const server of servers) {
        const current = update.find((ref) => ref.name === server.name);
        if (!current) removed.add(server.name);
        else for (const action of current.denied ?? []) names.add(key(server.name, action));
      }
    },
  };
}

/** How a session's CLI starts the proxy: this same runner, by the path it was started from. */
export const PROXY_ENTRY = { command: process.execPath, args: [process.argv[1] ?? "", "mcp-proxy"] };

/** Where a Job's session sends its runner tools' files, and the token it sends them with. */
export type ProxyFiles = { url: string; token: string };

export type McpOptions = {
  /** Where a runner tool starts: the home folder. */
  dir?: string;
  /** In a Job's session: the files its runner tools return go to that Job (`mcp-proxy.ts`). */
  files?: ProxyFiles;
  entry?: { command: string; args: string[] };
  /**
   * How each `plugin` ref starts, by its session name: launched beforehand, as its runner's record allows (`plugin-servers.ts`);
   * and each runner tool with its own image (`sandbox.image`), from its worker (`serveToolInWorker`).
   */
  launches?: Map<string, Launch>;
  /** The longest one call of a proxied server may take before the proxy answers it itself (`ProxySpec`). */
  callTimeoutMs?: number;
};

/**
 * The CLI's MCP servers for `refs`, in the SDK's shapes. A runner tool is the machine's own
 * server of that name (`mcpServers` in its config): the server names one, and never says what
 * it runs. The CLI starts it behind the runner's proxy (`mcp-proxy.ts`), which keeps the files of
 * its results for the Job. It starts from `dir` (the home folder), never the CLI's working
 * directory, where the agent can write files its command would load (`.npmrc`, `package.json`).
 * An unknown one, or a name given twice, throws `ToolRefused`.
 */
export function mcpConfigFor(
  refs: McpServerRef[],
  local: RunnerConfig["mcpServers"],
  { dir = homedir(), files, entry = PROXY_ENTRY, launches, callTimeoutMs }: McpOptions = {},
): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const ref of refs) {
    if (ref.name in out) throw new ToolRefused(`the MCP server name ${ref.name} is given twice`);
    if (ref.type === "http") {
      out[ref.name] = { type: ref.transport === "sse" ? "sse" : "http", url: ref.url, headers: ref.headers, timeout: SESSION_CALL_TIMEOUT_MS };
      continue;
    }
    // A plugin's server behind the same proxy, from its own launch (its root or data folder, never the CLI's).
    const launch = ref.type === "plugin" ? launches?.get(ref.name) : undefined;
    if (ref.type === "plugin" && !launch) throw new ToolRefused(`the plugin ${ref.plugin} wasn't launched on this runner`);
    const server = ref.type === "runner" && Object.hasOwn(local ?? {}, ref.tool) ? local![ref.tool] : undefined;
    if (ref.type === "runner" && !server) throw new ToolRefused(`this runner has no MCP server ${ref.tool} in its config`);
    // A runner tool with its own image runs only from its worker's launch, never on the machine.
    const own = server?.sandbox ? launches?.get(ref.name) : undefined;
    if (server?.sandbox && !own) throw new ToolRefused(TOOL_NEEDS_GVISOR);
    const spec: ProxySpec =
      (launch ?? own) ? { ...(launch ?? own)! } : { command: server!.command, args: server!.args ?? [], env: server!.env ?? {}, cwd: dir };
    if (files) spec.files = files.url;
    // A plugin's server takes Job files as arguments (`file-args.ts`); the machine's own servers get their arguments as sent.
    if (files && launch) spec.fileArgs = true;
    // Its worker's only route is the public-only one: a refused address fails as a bare network error, which this explains.
    if (own) spec.note = PUBLIC_ONLY_NOTE;
    if (callTimeoutMs) spec.callTimeoutMs = callTimeoutMs;
    out[ref.name] = {
      type: "stdio",
      command: entry.command,
      args: entry.args,
      env: { [PROXY_SPEC]: JSON.stringify(spec), ...(files ? { [PROXY_TOKEN]: files.token } : {}) },
    };
  }
  return out;
}

/**
 * The same servers as Codex's `mcp_servers`, and the environment their secrets go in: an HTTP
 * server's headers are named in `env_http_headers` (`DISPAND_MCP_<i>_<j>`), and a proxied
 * runner tool's Job token in `env_vars`, so the values travel in the app-server's environment,
 * never in `thread/start`, and Codex keeps `DISPAND_*` out of shells. Codex has no SSE
 * transport: such a server is refused. Codex cuts a call at `tool_timeout_sec` without saying its
 * action may have completed: the proxy answers a runner tool's 5 seconds before.
 */
export function codexMcpServers(
  refs: McpServerRef[],
  local: RunnerConfig["mcpServers"],
  options: McpOptions = {},
): { servers: Record<string, JsonValue>; env: Record<string, string> } {
  const servers: Record<string, JsonValue> = {};
  const env: Record<string, string> = {};
  Object.entries(mcpConfigFor(refs, local, { ...options, callTimeoutMs: SESSION_CALL_TIMEOUT_MS - 5000 })).forEach(([name, config], i) => {
    const ref = refs.find((ref) => ref.name === name);
    const limits = {
      tool_timeout_sec: SESSION_CALL_TIMEOUT_MS / 1000,
      ...(ref && ref.type !== "http" && ref.denied?.length ? { disabled_tools: ref.denied } : {}),
    };
    if (config.type === "sse") throw new ToolRefused(`Codex can't use the MCP server ${name}: it only speaks SSE`);
    if (config.type === "http") {
      const names: Record<string, string> = {};
      Object.entries(config.headers ?? {}).forEach(([header, value], j) => {
        names[header] = `DISPAND_MCP_${i}_${j}`;
        env[`DISPAND_MCP_${i}_${j}`] = value;
      });
      servers[name] = { url: config.url, env_http_headers: names, default_tools_approval_mode: "prompt", ...limits };
    } else if (config.type === "stdio" || config.type === undefined) {
      const { [PROXY_TOKEN]: token, ...rest } = config.env ?? {};
      if (token !== undefined) env[PROXY_TOKEN] = token;
      servers[name] = {
        command: config.command,
        args: config.args ?? [],
        env: rest,
        ...(token !== undefined ? { env_vars: [PROXY_TOKEN] } : {}),
        default_tools_approval_mode: "prompt",
        ...limits,
      };
    }
  });
  return { servers, env };
}

export const DISCOVER_TIMEOUT_MS = 30_000;
/** As Dispand's own listing of HTTP tools (`packages/domain/src/tools/mcp.ts`). */
const MAX_ACTIONS = 200;
const MAX_PAGES = 64;
const MAX_SCHEMA_BYTES = 64 * 1024;
/** What `tool.discovered` may hold, well inside a frame. */
const MAX_REPLY_BYTES = FRAME_BUDGET - 64 * 1024;

/** A failed listing, with the runner's own words: never the server's output, which may quote its keys. */
export class DiscoverFailed extends Error {
  override name = "DiscoverFailed";
}

/**
 * `value` with each of `secrets` (the server's `env` values, 4 characters or more; a session's tokens, `sessions.ts`)
 * replaced by "••••" in every string and key: the server has them, and may echo them in what it lists.
 */
export function redact<T>(value: T, secrets: string[]): T {
  if (secrets.length === 0) return value;
  const clean = (v: unknown): unknown => {
    if (typeof v === "string") return secrets.reduce((text, secret) => text.replaceAll(secret, "••••"), v);
    if (Array.isArray(v)) return v.map(clean);
    if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, item]) => [clean(k), clean(item)]));
    return v;
  };
  return clean(value) as T;
}

/** One listed tool as an action, each field redacted on its own (the envelope keeps its keys). */
function action(tool: Tool, secrets: string[]): McpAction {
  const name = protocolString(redact(tool.name, secrets), Infinity);
  const inputSchema = cleanJson(redact(tool.inputSchema, secrets), Infinity);
  if (JSON.stringify(inputSchema).length > MAX_SCHEMA_BYTES) throw new DiscoverFailed(`the schema of the action ${name.slice(0, 100)} is larger than 64 KiB`);
  const parsed = McpAction.safeParse({
    name,
    description: protocolString(redact(tool.description ?? "", secrets), SHORT),
    inputSchema,
    ...(marksReadOnly(tool.annotations) ? { readOnly: true } : {}),
  });
  if (!parsed.success) throw new DiscoverFailed(`the action ${name.slice(0, 100)} isn't valid`);
  return parsed.data;
}

/**
 * Lists the actions of one of the machine's own MCP servers: starts it as its config says, with
 * the environment an MCP client gives by default plus its `env`, its stderr dropped, and stops
 * it again. The whole of it ends at `timeoutMs`.
 */
export async function discoverTool(name: string, server: LocalServer, timeoutMs = DISCOVER_TIMEOUT_MS): Promise<McpAction[]> {
  const transport = new StdioClientTransport({
    command: server.command,
    args: server.args ?? [],
    env: { ...getDefaultEnvironment(), ...server.env },
    stderr: "ignore",
    cwd: server.cwd ?? homedir(),
  });
  const client = new Client({ name: "dispand-runner", version: "1.0.0" });
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DiscoverFailed(`the MCP server ${name} didn't answer in time`)), timeoutMs);
  });
  try {
    const tools = await Promise.race([
      (async () => {
        await client.connect(transport, { timeout: timeoutMs });
        const all: Tool[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const listed = await client.request({ method: "tools/list", params: cursor === undefined ? {} : { cursor } }, { timeout: timeoutMs });
          all.push(...listed.tools);
          if (all.length > MAX_ACTIONS) throw new DiscoverFailed(`the MCP server ${name} offers more than ${MAX_ACTIONS} actions`);
          cursor = listed.nextCursor;
          if (!cursor) return all;
        }
        throw new DiscoverFailed(`the MCP server ${name} lists its actions on more than ${MAX_PAGES} pages`);
      })(),
      deadline,
    ]);
    // Redacted before anything reads them, error messages included.
    const secrets = secretsOf(server.env, server.secrets);
    const actions = tools.map((tool) => action(tool, secrets));
    if (Buffer.byteLength(JSON.stringify(actions)) > MAX_REPLY_BYTES) throw new DiscoverFailed(`the actions of the MCP server ${name} are too large to send`);
    return actions;
  } catch (error) {
    if (error instanceof DiscoverFailed) throw error;
    throw new DiscoverFailed(`the MCP server ${name} didn't start or failed while listing its actions`);
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  }
}

export const CALL_TIMEOUT_MS = 30_000;

/** A call the runner refused or that failed, with the runner's own words. */
export class CallFailed extends Error {
  override name = "CallFailed";
}

/**
 * Calls one action of one of the machine's own MCP servers, for a poll: starts it as listing
 * does, and calls the action only if the server marks it read-only (`marksReadOnly`) or the
 * server's `pollable` in the runner's config names it; a `pollable` left empty forbids every
 * call. The reply is redacted of the server's `env` values and must fit a frame. The whole of it
 * ends at `timeoutMs`.
 */
export async function callTool(
  name: string,
  server: LocalServer,
  actionName: string,
  args: Record<string, unknown>,
  guard: { forbidden: string[]; secrets: string[] } = { forbidden: [], secrets: [] },
  timeoutMs = CALL_TIMEOUT_MS,
): Promise<{ content: Record<string, unknown>[]; isError: boolean; hasMore: boolean }> {
  if (server.pollable?.length === 0) throw new CallFailed(`the MCP server ${name} allows no polls on this runner`);
  // No approval stands between a poll and its call: a path the runner keeps sessions out of
  // (its own config, the CLIs' credentials) is refused in any argument, as sessions are kept from it.
  if (!runnerArgumentsAllowed(args, guard.forbidden, server.cwd)) throw new CallFailed(`the call names a path this runner keeps out of reach`);
  const transport = new StdioClientTransport({
    command: server.command,
    args: server.args ?? [],
    env: { ...getDefaultEnvironment(), ...server.env },
    stderr: "ignore",
    cwd: server.cwd ?? homedir(),
  });
  const client = new Client({ name: "dispand-runner", version: "1.0.0" });
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CallFailed(`the MCP server ${name} didn't answer in time`)), timeoutMs);
  });
  try {
    const result = await Promise.race([
      (async () => {
        await client.connect(transport, { timeout: timeoutMs });
        if (!server.pollable?.includes(actionName)) {
          // Read from the server itself: whatever the call asks, only what it marks read-only (and not open-world) goes.
          let cursor: string | undefined;
          let found: Tool | undefined;
          for (let page = 0; page < MAX_PAGES && !found; page++) {
            const listed = await client.request({ method: "tools/list", params: cursor === undefined ? {} : { cursor } }, { timeout: timeoutMs });
            found = listed.tools.find((t) => t.name === actionName);
            cursor = listed.nextCursor;
            if (!cursor) break;
          }
          if (!found) throw new CallFailed(`the MCP server ${name} has no action ${actionName.slice(0, 100)}`);
          if (!marksReadOnly(found.annotations))
            throw new CallFailed(
              `the action ${actionName.slice(0, 100)} of ${name} isn't read-only or reaches the open world, and this runner's config doesn't list it as pollable`,
            );
        }
        return client.callTool({ name: actionName, arguments: args }, { timeout: timeoutMs });
      })(),
      deadline,
    ]);
    const secrets = secretsOf(server.env, [...guard.secrets, ...(server.secrets ?? [])]);
    // Each item's own keys and its `type` are MCP's envelope and stay; everything inside its
    // values, keys included, is redacted.
    const content = ((result.content ?? []) as Record<string, unknown>[]).map(
      (item) =>
        cleanJson(Object.fromEntries(Object.entries(item).map(([k, v]) => [k, k === "type" ? v : redact(v, secrets)])), Infinity) as Record<string, unknown>,
    );
    if (content.length > 100 || Buffer.byteLength(JSON.stringify(content)) > MAX_REPLY_BYTES)
      throw new CallFailed(`the result of ${actionName.slice(0, 100)} is too large to send`);
    // The server stopped at its own cap: the poll asks again on its next tick.
    return { content, isError: result.isError === true, hasMore: result._meta?.result_has_more === true };
  } catch (error) {
    if (error instanceof CallFailed) throw error;
    throw new CallFailed(`the MCP server ${name} didn't start or failed while calling ${actionName.slice(0, 100)}`);
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  }
}

/**
 * Every path a string in `args` could name, read every way a file reader might: as given, with its
 * percent-encoding decoded, and as a file URL; relative to `base`, where the server starts (the
 * home folder, or a plugin's working directory; `~` expanded). A `file:` string no reading turns into a path is refused (`null`), so a
 * spelling the guard can't read never passes it.
 */
function pathsIn(args: unknown, base = homedir()): string[] | null {
  const out: string[] = [];
  let unreadable = false;
  const add = (p: string) => {
    const expanded = p === "~" || p.startsWith("~/") ? homedir() + p.slice(1) : p;
    out.push(isAbsolute(expanded) ? expanded : resolve(base, expanded));
  };
  const walk = (v: unknown) => {
    if (typeof v === "string" && v.length > 0) {
      const readings = new Set<string>([v]);
      try {
        readings.add(decodeURIComponent(v));
      } catch {
        // Not percent-encoded text: read as given.
      }
      for (const r of [...readings]) {
        // The literal reading stays too: a server may read it as a path from its working directory.
        if (!/^file:/i.test(r)) continue;
        try {
          readings.add(fileURLToPath(r));
        } catch {
          // A file URL a file reader might still open: its path, decoded as text.
          const path = r.replace(/^file:\/\/[^/]*/i, "");
          if (path.startsWith("/")) readings.add(path);
          else unreadable = true;
        }
      }
      readings.forEach(add);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === "object" && v !== null) Object.values(v).forEach(walk);
  };
  walk(args);
  return unreadable ? null : out;
}

/**
 * Every string of 16 characters or more in `files` (JSON read whole, other text as one value):
 * the CLIs' and the runner's credentials, redacted from a poll's result by value, however the
 * server reached the file (another path, a link, a copy). A file that can't be read gives none.
 */
export function credentialValues(files: string[]): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string" && v.length >= 16) out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === "object" && v !== null) Object.values(v).forEach(walk);
  };
  for (const file of files) {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    try {
      walk(JSON.parse(raw));
    } catch {
      walk(raw.trim());
    }
  }
  return out;
}

/** Revocations intersect the current grant; an update can never add an action or server. */
export function narrowUnasked(
  names: Map<string, string>,
  servers: string[],
  update: SessionToolPermissions[],
  harness: "claude-code" | "codex" = "codex",
): void {
  const allowed = new Set(update.flatMap((ref) => ref.unasked.map((action) => `${ref.name}\0mcp__${ref.name}__${mcpActionName(action, harness)}`)));
  for (const [name, server] of names) {
    if (servers.includes(server) && !allowed.has(`${server}\0${name}`)) names.delete(name);
  }
}

/** The same protected-path guard for automatic session grants and polls. */
export function runnerArgumentsAllowed(args: unknown, forbidden: string[], base?: string): boolean {
  const paths = pathsIn(args, base);
  return paths !== null && !paths.some((path) => overlapping(path, forbidden));
}
