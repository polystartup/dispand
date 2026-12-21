import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { createMcpHandler, McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import type { BetterAuthRateLimitStorage } from "better-auth";
import { z } from "zod";
import { errorKind, logError } from "../log.ts";
import { ALL_TOOLS } from "../platform/call.ts";
import { type DraftPreview, previewDraft } from "../plugins/setup-draft.ts";
import type { SkillsDirectory } from "../plugins/skills-directory.ts";
import { emitLog, inSpan, meter, tracer } from "../telemetry/index.ts";
import { searchCatalog } from "../tools/catalog.ts";
import { DISPAND_GUIDE, PREVIEW_TOOLS } from "./guide.ts";
import { countDirectorySearch, DIRECTORY_CONNECTED, DirectoryBudget, DirectoryInput, directorySearch } from "./directory.ts";
import { previewCallRefused } from "./limits.ts";
import { CONSEQUENCES, claudeViewDomain, PREVIEW_VIEW_URI, previewViewHtml, setupView, type SetupView } from "./preview-view.ts";

// Dispand's MCP server for AI hosts (`/mcp`): stateless, on MCP 2026-07-28 and, for hosts that
// still speak it, 2025-11-25. Anyone may call its preview tools, without signing in: they read no
// workspace, write nothing, call no model and fetch nothing, so they answer with no database at all.
// A bearer token gives nothing yet: every call is anonymous, counted by its address (`limits.ts`).

const VERSION = "1.0.0";
/** The largest legal call, refused before it is parsed: 200,000 characters of page code, each possibly a six-byte JSON escape. */
export const MAX_BODY_BYTES = 1.25 * 1024 * 1024;
const GUIDE_URI = "dispand://guide";
const METHODS = new Set(["server/discover", "ping", "tools/list", "tools/call", "prompts/list", "prompts/get", "resources/list", "resources/read"]);

const traces = tracer("connector");
const calls = meter("connector").counter("dispand.connector.preview_calls", { description: "Preview tool calls, by tool and outcome" });

/** What the factory needs of the app: where calls are counted, the install's own URL and its connect page. */
export type ConnectorApp = {
  rateLimits: BetterAuthRateLimitStorage;
  baseURL: string;
  connectUrl: string;
  /** The skill directory as visitors search it, and the requests it may send; absent where the install keeps it off. */
  directorySearch?: { dir: SkillsDirectory; budget: DirectoryBudget };
};

/** `setup_preview`'s answer, as text a host's model reads: the problems to fix, or what the setup holds and would do. */
export function previewText(preview: DraftPreview): string {
  if ("problems" in preview)
    return ["The draft has problems. Fix each, then call setup_preview again:", ...preview.problems.map((p) => `- ${p.path}: ${p.problem}`)].join("\n");
  const { draft, consequences } = preview;
  const tool = (name: string) => {
    const byUrl = draft.tools.find((t) => t.name.toLowerCase() === name.toLowerCase());
    return byUrl ? `${byUrl.name} (an outside service at ${byUrl.url})` : name;
  };
  const lines = [
    `${draft.business}: ${draft.tables.length} tables, ${draft.agents.length} agents and ${draft.triggers.length} triggers.`,
    "",
    "Tables:",
    ...draft.tables.map((t) => `- ${t.name}${t.primitive ? " (its rows can start Jobs)" : ""}: Name${t.fields.map((f) => `, ${f.name}`).join("")}`),
    "Agents:",
    ...draft.agents.map((a) => `- ${a.name}${a.tools.length ? `, using ${a.tools.map(tool).join(", ")}` : ""}`),
    "Triggers:",
    ...draft.triggers.map((t) => `- ${t.name}: ${t.config.kind}, starting ${t.agent}`),
    "",
    "What this setup would do:",
    ...(consequences.length ? consequences.map((c) => `- ${CONSEQUENCES[c]}`) : ["- Nothing the approval card warns about"]),
    "",
    "The draft, checked:",
    JSON.stringify(draft),
  ];
  return lines.join("\n");
}

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError } : {}) });
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

type Answer = { text: string; view?: SetupView; isError?: true };

/** Each preview tool's definition and answer; `view`, a tool whose answer the setup preview view shows. */
const TOOLS: Record<
  (typeof PREVIEW_TOOLS)[number],
  { title: string; description: string; input: z.ZodType; view?: true; run(input: unknown, app: ConnectorApp): Answer | Promise<Answer> }
> = {
  dispand_guide: {
    title: "Dispand guide",
    description: "Returns Dispand's guide: how Dispand works, and how to draft a setup for it and preview it before connecting a workspace.",
    input: z.object({}),
    run: () => ({ text: DISPAND_GUIDE }),
  },
  tools_catalog: {
    title: "Tool catalog",
    // Stem's own read, as its Jobs list it.
    description: ALL_TOOLS.find((t) => t.name === "tools_catalog")!.description,
    input: ALL_TOOLS.find((t) => t.name === "tools_catalog")!.input,
    run: (input) => ({ text: JSON.stringify(searchCatalog((input as { query?: string }).query)) }),
  },
  directory_search: {
    title: "Search community skills",
    description:
      "Searches the skill directory for community skills: each query a few words for a kind of work (letters, spaces and hyphens). Returns each skill's repository, name, page, installs and how many scanners passed it.",
    input: DirectoryInput,
    // The budget of an install that keeps the search off is never read: it answers before.
    run: (input, app) => directorySearch(app.directorySearch?.dir, app.directorySearch?.budget ?? new DirectoryBudget(), input),
  },
  setup_preview: {
    title: "Preview a setup",
    description:
      "Checks a drafted Dispand setup, as dispand_guide describes it. Returns its problems, each at its path, to fix and check again; or what the setup holds and what approving it would do.",
    input: z.object({ draft: z.record(z.string(), z.unknown()).describe("The draft: business, tables, tools, agents and triggers") }),
    view: true,
    // The preview names no harness: one is picked when the setup is deployed.
    run: (input, app) => {
      const preview = previewDraft((input as { draft: unknown }).draft, () => "");
      return { text: previewText(preview), ...("problems" in preview ? {} : { view: setupView(preview.draft, preview.items, app.connectUrl) }) };
    },
  },
};

function connectorServer(app: ConnectorApp, address: string | null, connected: boolean): McpServer {
  const server = new McpServer({ name: "dispand", version: VERSION }, { capabilities: { tools: {}, prompts: {}, resources: {} } });
  for (const name of PREVIEW_TOOLS) {
    const tool = TOOLS[name];
    const config = { title: tool.title, description: tool.description, inputSchema: tool.input, annotations: READ_ONLY };
    // The schema is Zod; the SDK's overloads can't follow one picked from a record.
    const register = (handler: unknown) =>
      tool.view
        ? registerAppTool(server, name, { ...config, _meta: { ui: { resourceUri: PREVIEW_VIEW_URI } } } as never, handler as never)
        : server.registerTool(name, config as never, handler as never);
    register(async (input: unknown) =>
      inSpan(traces, "connector.preview", { "dispand.connector.tool": name }, errorKind, async (span) => {
        const count = (result: string) => {
          span.setAttribute("dispand.result", result);
          calls.add(1, { "dispand.connector.tool": name, "dispand.result": result });
          // A refused call is counted only: logging each would let a caller past its limit fill the logs.
          if (result !== "limited") emitLog("connector", "info", "connector.preview", { "dispand.connector.tool": name, "dispand.result": result });
        };
        // A Dispand connection searches as the workspace does, which records what it found: refused before anything.
        if (name === "directory_search" && connected) {
          count("connected");
          countDirectorySearch("connected");
          return text(DIRECTORY_CONNECTED, true);
        }
        const wait = await previewCallRefused(app.rateLimits, address);
        if (wait !== null) {
          count("limited");
          // A tool error, never a 401: a limit has nothing to sign in to.
          return text(`Too many calls to Dispand's preview tools from here: try again in ${wait} seconds.`, true);
        }
        const answer = await tool.run(input, app);
        count(answer.isError ? "refused" : answer.text.startsWith("The draft has problems.") ? "problems" : "ok");
        // The view renders only this: what the server built from the checked draft.
        return { ...text(answer.text, answer.isError), ...(answer.view ? { structuredContent: answer.view } : {}) };
      }),
    );
  }
  server.registerPrompt("dispand_guide", { title: "Dispand guide", description: TOOLS.dispand_guide.description }, () => ({
    messages: [{ role: "user", content: { type: "text", text: DISPAND_GUIDE } }],
  }));
  server.registerResource(
    "dispand_guide",
    GUIDE_URI,
    { title: "Dispand guide", description: TOOLS.dispand_guide.description, mimeType: "text/markdown" },
    () => ({
      contents: [{ uri: GUIDE_URI, mimeType: "text/markdown", text: DISPAND_GUIDE }],
    }),
  );
  registerAppResource(
    server,
    "Setup preview",
    PREVIEW_VIEW_URI,
    { title: "Setup preview", description: "Shows a checked setup draft: what it makes, what it would do and how to deploy it." },
    () => ({
      contents: [
        {
          uri: PREVIEW_VIEW_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: previewViewHtml(),
          // No outside domain: the view loads, fetches and frames nothing. Its origin, as Claude computes it.
          _meta: {
            ui: {
              csp: { connectDomains: [], resourceDomains: [], frameDomains: [] },
              domain: claudeViewDomain(`${new URL(app.baseURL).origin}/mcp`),
              prefersBorder: true,
            },
          },
        },
      ],
    }),
  );
  return server;
}

/** One handler per app: the SDK builds a server per request from the factory, which reads the caller's address. */
const handlers = new WeakMap<ConnectorApp, ReturnType<typeof createMcpHandler>>();

/** Answers one request to `/mcp`. Its span carries the method only, never what was sent. */
export function handleConnectorMcp(request: Request, app: ConnectorApp): Promise<Response> {
  let handler = handlers.get(app);
  if (!handler) {
    handler = createMcpHandler(
      (ctx) => {
        const extra = ctx.authInfo?.extra as { address?: string | null; connected?: boolean } | undefined;
        return connectorServer(app, extra?.address ?? null, extra?.connected === true);
      },
      {
        responseMode: "json",
        maxRequestBodySize: MAX_BODY_BYTES,
        onerror: (err) => logError("connector endpoint failed", err),
      },
    );
    handlers.set(app, handler);
  }
  const fetchWith = handler;
  // Only the reverse proxy's `X-Real-IP` names the caller.
  // A bearer shaped as a Dispand connection token (`dc_`) is only told apart, never looked up; any other counts as none.
  const connected = /^bearer\s+dc_/i.test(request.headers.get("authorization") ?? "");
  const authInfo: AuthInfo = { token: "", clientId: "anonymous", scopes: [], extra: { address: request.headers.get("x-real-ip"), connected } };
  // A known method's name, never what a caller wrote there.
  const given = request.headers.get("mcp-method");
  const method = given === null ? "unstated" : METHODS.has(given) ? given : "other";
  return inSpan(traces, "connector.mcp", { "mcp.method.name": method }, errorKind, () => fetchWith.fetch(request, { authInfo }));
}
