import { UnauthorizedError, withOAuth } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { SayError } from "../messages/index.ts";
import { UNANSWERED } from "./errors.ts";
import type { InProcessServer } from "./mcp.ts";
import { GRAPH_URL } from "./oauth-provider.ts";

/**
 * What the catalog's Microsoft entries (mail, calendar) share: an MCP server Dispand runs itself
 * over Microsoft Graph, for the person who signed in to that tool. Its token goes to Graph alone:
 * every request is built under `GRAPH_URL`, and a page token is accepted only under it. What Graph
 * says in an error never reaches the agent: each refusal is a short reason of Dispand's.
 */

const GRAPH = new URL(GRAPH_URL);

/** A refusal said in Dispand's words. */
export class Refusal extends Error {
  /** Graph's status, when Graph refused. */
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** What a tool reaches, in its refusals: "this mailbox", "this calendar". */
type Place = "mailbox" | "calendar";

const refusalFor = (status: number, place: Place) =>
  status === 404
    ? `Not found in this ${place}.`
    : status === 401 || status === 403
      ? `Microsoft refused access to this ${place}: sign in again on the tool's page.`
      : status === 429 || status >= 500
        ? "Microsoft is busy: try again in a moment."
        : "Microsoft refused the request.";

export type Address = { emailAddress?: { name?: string; address?: string } };
export const who = (a: Address | undefined) => {
  const { name, address } = a?.emailAddress ?? {};
  return name && address && name !== address ? `${name} <${address}>` : (address ?? name ?? "");
};
export const everyone = (list: Address[] | undefined) => (list ?? []).map(who);

export const result = (structured: Record<string, unknown>) => ({
  content: [{ type: "text" as const, text: JSON.stringify(structured) }],
  structuredContent: structured,
});

/** One segment of a Graph path, from an argument. */
export const segment = (value: string) => encodeURIComponent(value);

type Attachment = { content: { type: "resource"; resource: { uri: string; mimeType: string; blob: string } }[] };

/** For Graph's answer to a write: well under the call's own deadline, which would end it before it says the write may have gone through. */
const WRITE_TIMEOUT_MS = 45_000;

/** A request that may change something at Microsoft's: anything but a read. */
const writes = (init: RequestInit) => init.method !== undefined && init.method !== "GET";

/** Runs an action, its failures told in Dispand's words only; `unanswered`: when Microsoft gave no answer to go by. */
export const run =
  <A>(work: (args: A) => Promise<ReturnType<typeof result> | Attachment>, unanswered = "Microsoft couldn't be reached: try again in a moment.") =>
  async (args: A) => {
    try {
      return await work(args);
    } catch (error) {
      const answered = error instanceof Refusal || error instanceof SayError;
      // No answer to go by: the call's record says its outcome is unknown (`tool_effects`).
      return {
        content: [{ type: "text" as const, text: answered ? error.message : unanswered }],
        isError: true,
        ...(answered ? {} : { _meta: { [UNANSWERED]: true } }),
      };
    }
  };

/** Graph for one tool's connection: `graph` answers a successful response or throws a `Refusal`. */
export type Graph = {
  graph: (url: string, init?: RequestInit) => Promise<Response>;
  json: <T>(url: string, init?: RequestInit) => Promise<T>;
};

/** A catalog entry served in process at `GRAPH_URL`: `register` adds its actions. */
export function graphServer(catalogId: string, place: Place, register: (server: McpServer, graph: Graph) => void): InProcessServer {
  return {
    catalogId,
    serves: (url) => url === GRAPH_URL,
    open(_target, { signal, fetch, authProvider }) {
      async function graph(url: string, init: RequestInit = {}): Promise<Response> {
        if (!authProvider) throw new Refusal("Sign in on the tool's page first.");
        // The token goes to Graph alone, whatever an argument or a page token says: checked as the URL is sent.
        const target = URL.parse(url);
        if (!target || target.origin !== GRAPH.origin || !target.pathname.startsWith(`${GRAPH.pathname}/`) || target.hash)
          throw new Refusal(`That page token isn't one of this ${place}'s.`);
        let lost: unknown;
        // The token is added here, and refreshed once on a 401, by the SDK's own middleware.
        const authed = withOAuth(
          authProvider,
          GRAPH_URL,
        )(async (input, options) => {
          try {
            // The write alone, each try of it: not the token's renewal between them.
            const write = input === target.href && writes(init);
            // The connection's screened fetch, to Graph alone, checked above (a Semgrep SSRF false positive).
            // nosemgrep
            return await fetch(input, write ? { ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(WRITE_TIMEOUT_MS)]) } : options);
          } catch (error) {
            if (input === target.href) lost = error;
            throw error;
          }
        });
        let response: Response;
        try {
          response = await authed(target.href, { ...init, signal, redirect: "error" });
        } catch (error) {
          // Lost after a refresh, the middleware says the sign-in failed: it didn't.
          if (lost !== undefined) throw new Error("unanswered", { cause: error });
          if (error instanceof UnauthorizedError) throw new Refusal(refusalFor(401, place));
          throw error;
        }
        // A write Graph failed on may still have been taken: no refusal, no answer to go by.
        if (writes(init) && response.status >= 500) throw new Error("unanswered");
        if (!response.ok) throw new Refusal(refusalFor(response.status, place), response.status);
        return response;
      }
      const json = async <T>(url: string, init?: RequestInit) => (await (await graph(url, init)).json()) as T;

      const server = new McpServer({ name: `dispand-${catalogId}`, version: "1.0.0" }, { capabilities: { tools: {} } });
      register(server, { graph, json });
      return server.server;
    },
  };
}
