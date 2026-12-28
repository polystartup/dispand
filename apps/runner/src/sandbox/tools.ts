// A sandboxed session's tools reach its CLI only over the CLI's own control channel: the
// supervisor connects to every MCP server the session gets (the Job's `job`, and `job_tools` unless the Job is
// restricted, with the Job's token; runner tools through `mcp-proxy`), and offers them to Claude Code as in-process SDK
// servers, to Codex as dynamic tools. No process in the worker holds a tool's address, token or
// command, so none can call one without the CLI, whose calls the permission broker decides.
import type { McpSdkServerConfigWithInstance, McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { Client, SdkError, SdkErrorCode, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { mcpActionName } from "@dispand/runner-protocol";
import type { DynamicToolSpec } from "../codex/protocol/v2/DynamicToolSpec.ts";
import type { JsonValue } from "../codex/protocol/serde_json/JsonValue.ts";
import { Told } from "../failure.ts";
import { SESSION_CALL_TIMEOUT_MS } from "./egress.ts";
import { CALL_TIMED_OUT, WATCH_META } from "../mcp-proxy.ts";

type Listed = { name: string; description?: string; inputSchema: Record<string, unknown> };
type Result = Awaited<ReturnType<Client["callTool"]>>;

/** The permission broker's decision on one call, made by the supervisor at the call (`ToolPolicy.decide`). */
export type Decide = (server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ allow: boolean; message?: string }>;

export type SessionTools = {
  /**
   * Claude Code: one in-process server per tool server, over the SDK's control channel. Each
   * call is decided here, by `decide`: a message on the channel is never taken as an approval.
   */
  claude(decide: Decide): Record<string, McpSdkServerConfigWithInstance>;
  /** Codex: one dynamic-tool namespace per server. */
  codex(): DynamicToolSpec[];
  /** Whether a Codex dynamic call names one of these servers' tools. */
  has(server: string, tool: string): boolean;
  /** Runs a call the broker allowed. A failure's message is the runner's own words, for the agent. */
  call(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Result>;
  /**
   * A screenshot of the session's browser (the server with `browser_take_screenshot`), outside the agent's calls and its
   * transcript, with the last page URL its results named; undefined while the agent has no browser open: it opened none
   * yet, or closed it, as a screenshot would open one.
   */
  screenshot(): Promise<{ result: Result; url?: string } | undefined>;
  /** Keeps only these servers (a narrowing of the session's tools): the others are gone at once. */
  keep(names: Iterable<string>): void;
  close(): Promise<void>;
};

const CALL_FAILED = "the tool call failed";
const SCREENSHOT = "browser_take_screenshot";
const PAGE_URL = /^- Page URL: (\S+)$/m;

/** The page URL a browser result names, when its page changed (Playwright MCP's "Page" section). */
const pageUrl = (result: Result) => {
  for (const c of result.content ?? []) if (c.type === "text") return PAGE_URL.exec(c.text)?.[1];
  return undefined;
};

/** The runner's words for a failed call, without its cause: that may quote the server. */
const callError = (err: unknown) => new Error(err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout ? CALL_TIMED_OUT : CALL_FAILED);

/** The runner's own extra CA file (a path): `mcp-proxy` reaches the server through the same TLS the runner does. */
const extraCa = (): Record<string, string> => (process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } : {});

/**
 * Connects to each of the session's servers (as the CLI would have) and lists their tools.
 * `fetchFor` vets a server's URL before the supervisor sends it anything, and gives the
 * `fetch` its requests go through.
 */
export async function connectTools(
  config: Record<string, McpServerConfig>,
  fetchFor: (url: URL) => Promise<typeof fetch>,
  /** Its session stopped meanwhile: no further server is connected (and so none launched); its caller ends it. */
  stopped?: () => boolean,
  /** The servers a watch may take a screenshot of: the runner's own tools with an image of their own (the Browser). */
  watchable?: ReadonlySet<string>,
): Promise<SessionTools> {
  const servers = new Map<string, { client: Client; tools: Listed[] }>();
  const close = async () => {
    await Promise.all([...servers.values()].map((s) => s.client.close().catch(() => undefined)));
  };
  try {
    for (const [name, entry] of Object.entries(config)) {
      if (stopped?.()) break;
      const client = new Client({ name: "dispand-runner", version: "1.0.0" });
      if (entry.type !== "http" && entry.type !== undefined && entry.type !== "stdio") throw new Told(`the MCP server ${name} can't be offered to a worker`);
      const fetcher = entry.type === "http" ? await fetchFor(new URL(entry.url)) : undefined;
      // Checked again once its address was vetted: nothing is sent to it after the stop.
      if (stopped?.()) break;
      servers.set(name, { client, tools: [] });
      try {
        if (entry.type === "http")
          await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers ?? {} }, fetch: fetcher! }));
        // `mcp-proxy`, as the CLI started it: its guards stay, and the server runs in the supervisor.
        else
          await client.connect(
            new StdioClientTransport({
              command: entry.command,
              args: entry.args ?? [],
              env: { ...getDefaultEnvironment(), ...extraCa(), ...entry.env },
              stderr: "ignore",
            }),
          );
        servers.get(name)!.tools = (await client.listTools()).tools;
      } catch {
        // Not the server's words: they may quote its URL or a credential it echoed.
        throw new Told(`the MCP server ${name} didn't connect`);
      }
    }
  } catch (err) {
    await close();
    throw err;
  }
  // Checked at each use: a server the session no longer has is gone from every listing and call.
  const has = (server: string, tool: string) => servers.get(server)?.tools.some((t) => t.name === tool) ?? false;
  const raw = async (server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal, watch = false): Promise<Result> => {
    if (!has(server, tool)) throw new Error(CALL_FAILED);
    try {
      const params = { name: tool, arguments: args, ...(watch ? { _meta: { [WATCH_META]: true } } : {}) };
      return await servers.get(server)!.client.callTool(params, { timeout: SESSION_CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) });
    } catch (err) {
      throw callError(err);
    }
  };
  // The agent's browser, as its own calls left it: open once one answered, closed from its `browser_close` on.
  // Only a runner tool with an image of its own (`watchable`): never another server that names the action alike.
  const watched = [...servers.keys()].find((name) => watchable?.has(name) && has(name, SCREENSHOT));
  // `closes`: how many closes began; a call that began before one never marks it open again. `closing`: the last close,
  // which the agent's next calls wait for. `shot`: a watch's screenshot on its way, which a close waits for, or that
  // screenshot could open a blank page again behind it.
  const browser: { open: boolean; url?: string; closes: number; closing?: Promise<unknown>; shot?: Promise<unknown> } = { open: false, closes: 0 };
  const call = async (server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Result> => {
    const mine = server === watched;
    if (mine && tool === "browser_close") {
      browser.closes++;
      browser.open = false;
      const closing = (async () => {
        await browser.shot?.catch(() => undefined);
        return raw(server, tool, args, signal);
      })();
      browser.closing = closing.catch(() => undefined);
      return closing;
    }
    const closes = browser.closes;
    if (mine) await browser.closing;
    const result = await raw(server, tool, args, signal);
    if (mine && !result.isError && closes === browser.closes) Object.assign(browser, { open: true }, pageUrl(result) ? { url: pageUrl(result) } : {});
    return result;
  };
  const screenshot = async () => {
    const server = watched;
    if (!server || !browser.open || !has(server, SCREENSHOT)) return undefined;
    // Marked: `mcp-proxy` keeps no file of it for the Job, and gives the JPEG back.
    const shot = raw(server, SCREENSHOT, { type: "jpeg" }, undefined, true);
    browser.shot = shot;
    const result = await shot;
    browser.url = pageUrl(result) ?? browser.url;
    return { result, ...(browser.url ? { url: browser.url } : {}) };
  };
  const refusal = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
  return {
    claude: (decide) =>
      Object.fromEntries(
        [...servers.keys()].map((name) => {
          const proxy = new McpServer({ name, version: "1.0.0" }, { capabilities: { tools: {} } });
          // Claude's name for an action (`mcpActionName`) is what permissions are kept under: two
          // actions sharing one would share a grant. Neither is offered, whatever the catalog held.
          const offered = () => {
            const tools = servers.get(name)?.tools ?? [];
            const count = new Map<string, number>();
            for (const t of tools) count.set(mcpActionName(t.name, "claude-code"), (count.get(mcpActionName(t.name, "claude-code")) ?? 0) + 1);
            return tools.filter((t) => count.get(mcpActionName(t.name, "claude-code")) === 1);
          };
          proxy.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: offered() }));
          proxy.server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
            const args = req.params.arguments ?? {};
            if (!offered().some((t) => t.name === req.params.name)) return refusal(CALL_FAILED);
            const decision = await decide(name, req.params.name, args, extra.signal);
            if (!decision.allow) return refusal(decision.message ?? "The owner didn't allow this tool call.");
            return await call(name, req.params.name, args, extra.signal).catch((err: Error) => refusal(err.message));
          });
          return [name, { type: "sdk", name, instance: proxy }];
        }),
      ),
    // Codex refuses a namespace with no tool (a Job's server for an agent with no bundle lists none).
    codex: () =>
      [...servers]
        .filter(([, { tools }]) => tools.length > 0)
        .map(([name, { tools }]) => ({
          type: "namespace" as const,
          name,
          description: `Tools of the ${name} server`,
          tools: tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description ?? t.name, inputSchema: t.inputSchema as JsonValue })),
        })),
    has,
    call,
    screenshot,
    keep: (names) => {
      const kept = new Set(names);
      for (const [name, { client }] of servers) {
        if (kept.has(name)) continue;
        servers.delete(name);
        void client.close().catch(() => undefined);
      }
    },
    close,
  };
}
