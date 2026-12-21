import { createMcpHandler, McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import type { BetterAuthRateLimitStorage } from "better-auth";
import { z } from "zod";
import { errorKind, logError } from "../log.ts";
import { ALL_TOOLS } from "../platform/call.ts";
import { type DraftPreview, previewDraft } from "../plugins/setup-draft.ts";
import { emitLog, inSpan, meter, tracer } from "../telemetry/index.ts";
import { searchCatalog } from "../tools/catalog.ts";
import { DISPAND_GUIDE, PREVIEW_TOOLS } from "./guide.ts";
import { previewCallRefused } from "./limits.ts";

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

/** What the factory needs of the app: where calls are counted. */
export type ConnectorApp = { rateLimits: BetterAuthRateLimitStorage };

/** The consequence classes as the approval card titles them. */
const CONSEQUENCES = {
  access: "Who gains access",
  instructions: "Who follows third-party instructions",
  information: "Who receives information",
  running: "What starts running, and when",
  costs: "What costs change",
  loss: "What will be lost",
} as const;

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
    ...draft.tables.map((t) => `- ${t.name}${t.primitive ? " (starts Jobs)" : ""}: Name${t.fields.map((f) => `, ${f.name}`).join("")}`),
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

/** Each preview tool's definition and answer. */
const TOOLS: Record<(typeof PREVIEW_TOOLS)[number], { title: string; description: string; input: z.ZodType; run(input: unknown): string | null }> = {
  dispand_guide: {
    title: "Dispand guide",
    description: "Returns Dispand's guide: how Dispand works, and how to draft a setup for it and preview it before connecting a workspace.",
    input: z.object({}),
    run: () => DISPAND_GUIDE,
  },
  tools_catalog: {
    title: "Tool catalog",
    // Stem's own read, as its Jobs list it.
    description: ALL_TOOLS.find((t) => t.name === "tools_catalog")!.description,
    input: ALL_TOOLS.find((t) => t.name === "tools_catalog")!.input,
    run: (input) => JSON.stringify(searchCatalog((input as { query?: string }).query)),
  },
  setup_preview: {
    title: "Preview a setup",
    description:
      "Checks a drafted Dispand setup, as dispand_guide describes it. Returns its problems, each at its path, to fix and check again; or what the setup holds and what approving it would do.",
    input: z.object({ draft: z.record(z.string(), z.unknown()).describe("The draft: business, tables, tools, agents and triggers") }),
    // The preview names no harness: one is picked when the setup is deployed.
    run: (input) => previewText(previewDraft((input as { draft: unknown }).draft, () => "")),
  },
};

function connectorServer(app: ConnectorApp, address: string | null): McpServer {
  const server = new McpServer({ name: "dispand", version: VERSION }, { capabilities: { tools: {}, prompts: {}, resources: {} } });
  for (const name of PREVIEW_TOOLS) {
    const tool = TOOLS[name];
    server.registerTool(
      name,
      // The schema is Zod; the SDK's overloads can't follow one picked from a record.
      { title: tool.title, description: tool.description, inputSchema: tool.input, annotations: READ_ONLY } as never,
      (async (input: unknown) =>
        inSpan(traces, "connector.preview", { "dispand.connector.tool": name }, errorKind, async (span) => {
          const count = (result: string) => {
            span.setAttribute("dispand.result", result);
            calls.add(1, { "dispand.connector.tool": name, "dispand.result": result });
            // A refused call is counted only: logging each would let a caller past its limit fill the logs.
            if (result !== "limited") emitLog("connector", "info", "connector.preview", { "dispand.connector.tool": name, "dispand.result": result });
          };
          const wait = await previewCallRefused(app.rateLimits, address);
          if (wait !== null) {
            count("limited");
            // A tool error, never a 401: a limit has nothing to sign in to.
            return text(`Too many calls to Dispand's preview tools from here: try again in ${wait} seconds.`, true);
          }
          const answer = tool.run(input);
          count(answer?.startsWith("The draft has problems.") ? "problems" : "ok");
          return text(answer ?? "");
        })) as never,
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
  return server;
}

/** One handler per app: the SDK builds a server per request from the factory, which reads the caller's address. */
const handlers = new WeakMap<ConnectorApp, ReturnType<typeof createMcpHandler>>();

/** Answers one request to `/mcp`. Its span carries the method only, never what was sent. */
export function handleConnectorMcp(request: Request, app: ConnectorApp): Promise<Response> {
  let handler = handlers.get(app);
  if (!handler) {
    handler = createMcpHandler((ctx) => connectorServer(app, (ctx.authInfo?.extra as { address?: string | null } | undefined)?.address ?? null), {
      responseMode: "json",
      maxRequestBodySize: MAX_BODY_BYTES,
      onerror: (err) => logError("connector endpoint failed", err),
    });
    handlers.set(app, handler);
  }
  const fetchWith = handler;
  // Only the reverse proxy's `X-Real-IP` names the caller.
  const authInfo: AuthInfo = { token: "", clientId: "anonymous", scopes: [], extra: { address: request.headers.get("x-real-ip") } };
  // A known method's name, never what a caller wrote there.
  const given = request.headers.get("mcp-method");
  const method = given === null ? "unstated" : METHODS.has(given) ? given : "other";
  return inSpan(traces, "connector.mcp", { "mcp.method.name": method }, errorKind, () => fetchWith.fetch(request, { authInfo }));
}
