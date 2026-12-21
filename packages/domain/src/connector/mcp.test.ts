import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, onTestFinished, test, vi } from "vitest";
import { MAX_BYTES } from "../platform/proposals.ts";
import { DISPAND_GUIDE, PREVIEW_TOOLS } from "./guide.ts";
import { ADDRESS_LIMIT, memoryRateLimits, OTHERS_LIMIT, VENDOR_LIMIT } from "./limits.ts";
import { handleConnectorMcp, MAX_BODY_BYTES } from "./mcp.ts";
import { claudeViewDomain, PREVIEW_VIEW_URI, type SetupView } from "./preview-view.ts";

const URL_ = "https://dispand.test/mcp";
const appOf = () => ({ rateLimits: memoryRateLimits(), baseURL: "https://dispand.test", connectUrl: "https://dispand.test/login" });
type App = ReturnType<typeof appOf>;

/** An MCP client on the current revision, its requests going straight to the handler, from `ip`; `seen` records each request. */
async function connect(app: App, headers: Record<string, string> = { "x-real-ip": "192.0.2.10" }, seen: Request[] = []) {
  const client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  const transport = new StreamableHTTPClientTransport(new URL(URL_), {
    requestInit: { headers },
    fetch: (input, init) => {
      const request = new Request(input, init);
      seen.push(request.clone());
      return handleConnectorMcp(request, app);
    },
  });
  await client.connect(transport);
  onTestFinished(() => client.close());
  return client;
}

/** One request on the 2025-11-25 revision, stateless, with no initialize. */
const legacy = (app: App, method: string, params: unknown, headers: Record<string, string> = {}) =>
  handleConnectorMcp(
    new Request(URL_, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    app,
  );

/** A legacy answer's JSON-RPC message: sent as one server-sent event. */
const messageOf = async (response: Response) => JSON.parse(/^data: (.*)$/m.exec(await response.text())![1]!) as { result: unknown };
const textOf = (result: unknown) => (result as { content: { text: string }[] }).content[0]!.text;

const draft = {
  business: "Acme Law",
  tables: [{ name: "Clients", primitive: true, fields: [{ name: "Email", type: "text" }] }],
  tools: [{ name: "Case law", url: "https://case-law.example/mcp", transport: "streamable-http" }],
  agents: [{ name: "Intake", systemPrompt: "Welcome each client.", tables: ["Clients"], tools: ["catalog:gmail", "Case law"] }],
  triggers: [{ name: "New client", agent: "Intake", config: { kind: "primitive", table: "Clients", operations: ["created"] } }],
};

test("an anonymous caller reaches the preview tools, the guide as a prompt and a resource, and nothing else, each tool titled and read-only", async () => {
  const client = await connect(appOf());
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name)).toEqual([...PREVIEW_TOOLS]);
  for (const tool of tools) {
    expect(tool.title).toBeTruthy();
    // Only the directory's search reaches outside.
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: tool.name === "directory_search" });
  }
  expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual(["dispand_guide"]);
  expect((await client.listResources()).resources.map((r) => r.uri)).toEqual(["dispand://guide", PREVIEW_VIEW_URI]);
  const prompt = await client.getPrompt({ name: "dispand_guide" });
  expect((prompt.messages[0]!.content as { text: string }).text).toBe(DISPAND_GUIDE);
  const resource = await client.readResource({ uri: "dispand://guide" });
  expect((resource.contents[0] as { text: string }).text).toBe(DISPAND_GUIDE);
});

test("every preview tool answers with no database and a fetch that throws", async () => {
  const client = await connect(appOf());
  const refuse = () => {
    throw new Error("touched");
  };
  const spies = [vi.spyOn(globalThis, "fetch").mockImplementation(refuse)];
  try {
    expect(textOf(await client.callTool({ name: "dispand_guide", arguments: {} }))).toBe(DISPAND_GUIDE);
    expect(JSON.parse(textOf(await client.callTool({ name: "tools_catalog", arguments: { query: "gmail" } })))).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "gmail" })]),
    );
    const preview = textOf(await client.callTool({ name: "setup_preview", arguments: { draft } }));
    expect(preview).toContain("Acme Law: 1 tables, 1 agents and 1 triggers.");
    expect(preview).toContain("Case law (an outside service at https://case-law.example/mcp)");
    expect(preview).toContain("- Who gains access");
    const problems = textOf(
      await client.callTool({ name: "setup_preview", arguments: { draft: { ...draft, agents: [{ ...draft.agents[0], tables: ["Nope"] }] } } }),
    );
    expect(problems).toBe("The draft has problems. Fix each, then call setup_preview again:\n- agents.0.tables.0: “Nope” isn't one of the draft's tables");
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

test("a body past the cap is refused before it is parsed; a draft at its own cap passes and one past it is a problem", async () => {
  const app = appOf();
  const large = await handleConnectorMcp(
    new Request(URL_, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
      body: "x".repeat(MAX_BODY_BYTES + 1),
    }),
    app,
  );
  expect(large.status).toBe(413);

  const padded = (bytes: number) => {
    const d = structuredClone(draft);
    d.agents[0]!.systemPrompt = "";
    d.agents[0]!.systemPrompt = "x".repeat(bytes - Buffer.byteLength(JSON.stringify(d)));
    return d;
  };
  const client = await connect(app);
  const at = textOf(await client.callTool({ name: "setup_preview", arguments: { draft: padded(MAX_BYTES) } }));
  // Past the transport: refused by the items' own cap, not the draft's.
  expect(at).toContain(`bytes as JSON: a setup is at most ${MAX_BYTES}`);
  const past = textOf(await client.callTool({ name: "setup_preview", arguments: { draft: padded(MAX_BYTES + 1) } }));
  expect(past).toContain(`It is ${MAX_BYTES + 1} bytes as JSON: a draft is at most ${MAX_BYTES}`);
});

test("a request whose Mcp-Name differs from its body is refused", async () => {
  const app = appOf();
  const seen: Request[] = [];
  const client = await connect(app, { "x-real-ip": "192.0.2.10" }, seen);
  await client.callTool({ name: "dispand_guide", arguments: {} });
  const sent = seen.findLast((r) => r.headers.get("mcp-name") === "dispand_guide")!;
  const headers = new Headers(sent.headers);
  headers.set("mcp-name", "setup_preview");
  const refused = await handleConnectorMcp(new Request(URL_, { method: "POST", headers, body: await sent.text() }), app);
  expect(refused.status).toBe(400);
});

test("the same call answers alike on both revisions", async () => {
  const app = appOf();
  const client = await connect(app);
  const current = await client.callTool({ name: "setup_preview", arguments: { draft } });
  const answer = await legacy(app, "tools/call", { name: "setup_preview", arguments: { draft } });
  expect(answer.status).toBe(200);
  expect(textOf((await messageOf(answer)).result)).toBe(textOf(current));
});

test("the limiter answers a tool error, never a 401, counts a junk bearer, and keeps an address's limit apart from a vendor's range", async () => {
  const app = appOf();
  const call = (ip: string, headers: Record<string, string> = {}) =>
    legacy(app, "tools/call", { name: "dispand_guide", arguments: {} }, { "x-real-ip": ip, ...headers }).then(
      async (r) => [r.status, (await messageOf(r)).result as { isError?: boolean; content: { text: string }[] }] as const,
    );
  // A bearer that names nothing gives nothing: the call is anonymous, and counted against its address.
  for (let i = 0; i < ADDRESS_LIMIT.max; i++) expect((await call("198.51.100.7", { authorization: "Bearer junk" }))[1].isError).toBeUndefined();
  const [status, limited] = await call("198.51.100.7");
  expect(status).toBe(200);
  expect(limited.isError).toBe(true);
  expect(limited.content[0]!.text).toMatch(/^Too many calls to Dispand's preview tools from here: try again in \d+ seconds\.$/);
  // Another address of the same /64 (IPv6) shares its limit; Anthropic's range has its own, larger budget.
  for (let i = 0; i < ADDRESS_LIMIT.max; i++) await call("2001:db8:1:2::1");
  expect((await call("2001:db8:1:2:ffff::9"))[1].isError).toBe(true);
  for (let i = 0; i < ADDRESS_LIMIT.max + 1; i++) expect((await call("160.79.104.10"))[1].isError).toBeUndefined();
  expect(VENDOR_LIMIT.max).toBeGreaterThan(ADDRESS_LIMIT.max);
  // Refused by its own limit, an address takes nothing of the share the others split.
  for (let i = 0; i < OTHERS_LIMIT.max; i++) await call("198.51.100.7");
  expect((await call("198.51.100.8"))[1].isError).toBeUndefined();
});

test("the memory limiter starts a new window once one is past, forgetting the addresses it held", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const storage = memoryRateLimits();
    const rule = { window: 60, max: 1 };
    expect((await storage.consume("a", rule)).allowed).toBe(true);
    expect(await storage.consume("a", rule)).toEqual({ allowed: false, retryAfter: 60 });
    vi.setSystemTime(Date.now() + 61_000);
    expect((await storage.consume("b", rule)).allowed).toBe(true);
    expect((await storage.consume("a", rule)).allowed).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test("setup_preview shows its view: one inline page with no outside domain, at Claude's origin for this install, rendering the server's content", async () => {
  // Claude's own example: https://example.com/mcp's views get this origin.
  expect(claudeViewDomain("https://example.com/mcp")).toBe("c3d80a4ed901ee05b21755a88273b4a4.claudemcpcontent.com");
  const client = await connect(appOf());
  const tool = (await client.listTools()).tools.find((t) => t.name === "setup_preview")!;
  expect(tool._meta).toMatchObject({ ui: { resourceUri: PREVIEW_VIEW_URI } });
  expect((await client.listTools()).tools.filter((t) => t._meta?.ui)).toHaveLength(1);

  const [page] = (await client.readResource({ uri: PREVIEW_VIEW_URI })).contents as { mimeType: string; text: string; _meta: unknown }[];
  expect(page!.mimeType).toBe("text/html;profile=mcp-app");
  expect(page!._meta).toEqual({
    ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] }, domain: claudeViewDomain("https://dispand.test/mcp"), prefersBorder: true },
  });
  // The client inlined, its exports turned into the names the view uses; nothing loaded from elsewhere.
  expect(page!.text.match(/<script\b/g)).toHaveLength(1);
  expect(page!.text).toMatch(/const App=\w+,PostMessageTransport=\w+;/);
  const markup = page!.text.replace(/<script type="module">[\s\S]*<\/script>/, "");
  expect(markup).not.toMatch(/<script|\bsrc=|\bhref=|@import|url\(/);

  const result = await client.callTool({ name: "setup_preview", arguments: { draft } });
  const view = result.structuredContent as SetupView;
  expect(view).toMatchObject({
    business: "Acme Law",
    tables: [{ name: "Clients", fields: ["Name", "Email"], canStartJobs: true }],
    agents: [{ name: "Intake", runs: "Needs an AI model", tables: "Clients", tools: ["Gmail", "case-law.example: an outside service"] }],
    triggers: ["New client starts Intake when a row of Clients is created."],
    connectUrl: "https://dispand.test/login",
  });
  expect(view.consequences.map((c) => c.title)).toContain("Who gains access");
  expect(view.needs).toEqual([
    "A Dispand workspace: hosted, or your own install.",
    "An AI model for Intake.",
    "Your Gmail account.",
    "Access to case-law.example.",
  ]);
  // Copy for Stem: the checked draft, whole, in the prompt Stem deploys.
  const [, json] = /^Deploy this Acme Law setup in this workspace, under the business name "Acme Law"\. The draft, as JSON:\n\n(.*)$/s.exec(view.prompt)!;
  expect(JSON.parse(json!)).toMatchObject(draft);

  const problems = await client.callTool({ name: "setup_preview", arguments: { draft: { business: "Acme Law" } } });
  expect(problems.structuredContent).toBeUndefined();
});
