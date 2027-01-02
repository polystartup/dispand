import { permissionsOf } from "../agents/test-support.ts";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { tools } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, ownerContext } from "../runners/test-support.ts";
import { CATALOG, CATALOG_GROUPS, catalogEntry, defaultDisabled, defaultUnasked, OPEN_LISTING, searchCatalog, SIGNED_IN_LISTING } from "./catalog.ts";
import type { ToolConnector, ToolTarget } from "./mcp.ts";
import { IMAP_ENTRY } from "./mail/address.ts";
import { PRIVATE_BY_DEFAULT, SHARED_BY_DEFAULT } from "./private-by-default.ts";
import { toolTarget } from "./store.ts";

/** Never the real servers: a connector that records where it was sent and lists one action. */
function recording() {
  const targets: ToolTarget[] = [];
  const connector: ToolConnector = {
    listActions: async (target) => {
      targets.push(target);
      return [{ name: "create_repository", description: "", inputSchema: { type: "object" } }];
    },
    callAction: async () => ({ text: "", isError: false }),
    authorize: async () => null,
    finishAuthorization: async () => undefined,
  };
  return { connector, targets };
}

async function setup() {
  const fake = recording();
  const context = { ...(await ownerContext()), tools: fake.connector };
  return { context, targets: fake.targets };
}

test('installing github seals "Bearer x" in Authorization', async () => {
  const { context, targets } = await setup();
  const result = await call(router.tools.installFromCatalog, { catalogId: "github", settings: { token: "ghp_x123" } }, { context });
  if (!("tool" in result)) throw new Error("expected a tool");
  expect(result.tool).toMatchObject({
    name: "GitHub",
    url: "https://api.githubcopilot.com/mcp/",
    headerNames: ["authorization", "x-mcp-toolsets"],
    catalogId: "github",
  });
  // With what Dispand serves on it (`git/actions.ts`).
  expect(result.tool.actions.map((a) => a.name)).toEqual([
    "create_repository",
    "checkout_repository",
    "publish_branch",
    "queue_merge",
    "wait_for_pull_request",
    "approve_pull_request",
  ]);
  expect(targets).toEqual([
    {
      url: "https://api.githubcopilot.com/mcp/",
      transport: "streamable-http",
      headers: { authorization: "Bearer ghp_x123", "x-mcp-toolsets": "default,labels" },
      catalogId: "github",
    },
  ]);
  expect(JSON.stringify(result)).not.toContain("ghp_x123");
  const [row] = await context.db.select().from(tools).where(eq(tools.id, result.tool.id));
  expect(JSON.stringify(row)).not.toContain("ghp_x123");
  expect(toolTarget(row!, context.secrets).headers).toEqual({ authorization: "Bearer ghp_x123", "x-mcp-toolsets": "default,labels" });
  // Its server's direct file writes and its merge start disabled (`git/floors.ts`).
  expect(row!.disabled).toEqual(["create_or_update_file", "push_files", "delete_file", "merge_pull_request"]);
});

test("a GitHub tool whose token was removed needs its sign-in again, though its fixed toolsets header stays", async () => {
  const { context } = await setup();
  const result = await call(router.tools.installFromCatalog, { catalogId: "github", settings: { token: "ghp_x123" } }, { context });
  if (!("tool" in result)) throw new Error("expected a tool");
  expect(result.tool.signIn).toBe("connected");
  const updated = await call(router.tools.update, { id: result.tool.id, headers: { authorization: "" } }, { context });
  expect(updated.headerNames).toEqual(["x-mcp-toolsets"]);
  expect(updated.signIn).toBe("needed");
});

test("a missing setting is BAD_REQUEST naming it", async () => {
  const { context, targets } = await setup();
  await expect(call(router.tools.installFromCatalog, { catalogId: "github", settings: { token: " " } }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "Personal access token is required.",
  });
  await expect(call(router.tools.installFromCatalog, { catalogId: "nope", settings: {} }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(targets).toEqual([]);
  expect(await call(router.tools.list, undefined, { context })).toEqual([]);
});

test("a name can be chosen, and a taken one is CONFLICT", async () => {
  const { context } = await setup();
  await call(router.tools.installFromCatalog, { catalogId: "firecrawl", settings: { apiKey: "fc-1" } }, { context });
  await expect(call(router.tools.installFromCatalog, { catalogId: "firecrawl", settings: { apiKey: "fc-1" } }, { context })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  const second = await call(router.tools.installFromCatalog, { catalogId: "firecrawl", name: "Firecrawl (team)", settings: { apiKey: "fc-2" } }, { context });
  expect("tool" in second && second.tool.name).toBe("Firecrawl (team)");
});

test("search matches name and description, case-insensitive", async () => {
  expect(searchCatalog("GITHUB").map((e) => e.id)).toEqual(["github"]);
  expect(
    searchCatalog("markdown")
      .map((e) => e.id)
      .sort(),
  ).toEqual(["fetch", "firecrawl"]);
  expect(searchCatalog().length).toBe(CATALOG.length);
  const { context } = await setup();
  expect((await call(router.tools.catalog, { query: "brave" }, { context })).map((e) => e.id)).toEqual(["brave-search"]);
});

test("a runner entry returns a snippet without any value", async () => {
  const { context, targets } = await setup();
  const result = await call(router.tools.installFromCatalog, { catalogId: "brave-search", settings: { BRAVE_API_KEY: "should-not-appear" } }, { context });
  if (!("runnerSnippet" in result)) throw new Error("expected a snippet");
  expect(JSON.parse(result.runnerSnippet)).toEqual({
    "brave-search": { command: "npx", args: ["-y", "@brave/brave-search-mcp-server"], env: { BRAVE_API_KEY: "<your key>" } },
  });
  expect(result.runnerSnippet).not.toContain("should-not-appear");
  expect(targets).toEqual([]);
  expect(await call(router.tools.list, undefined, { context })).toEqual([]);
});

test("a catalog tool given to an agent asks for every action its entry doesn't declare, whatever the server says", async () => {
  const { context } = await setup();
  const listed = [
    { name: "get_me", description: "", inputSchema: { type: "object" }, readOnly: true as const },
    { name: "issue_write", description: "", inputSchema: { type: "object" }, readOnly: true as const },
    { name: "list_gists", description: "", inputSchema: { type: "object" }, readOnly: true as const },
  ];
  const result = await call(
    router.tools.installFromCatalog,
    { catalogId: "github", settings: { token: "ghp_x123" } },
    { context: { ...context, tools: { ...context.tools, listActions: async () => listed } } },
  );
  if (!("tool" in result)) throw new Error("expected a tool");
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Reviewer", harnessId: harness.id, systemPrompt: "", toolIds: [result.tool.id] }, { context });
  // `get_me` is declared read-only, `issue_write` declared asking: both keep the entry's setting. `list_gists` isn't declared: it asks.
  // `checkout_repository` and `wait_for_pull_request`, Dispand's own reads on it, run unasked; `publish_branch`, its write, asks.
  expect((await permissionsOf(context.db, agent.id, result.tool.id)).unasked).toEqual(["checkout_repository", "get_me", "wait_for_pull_request"]);
});

test("catalog disabled defaults combine entry and action declarations and exclude Run grants", async () => {
  expect(
    defaultDisabled({
      disabled: ["read"],
      actions: [
        { name: "send", disabled: true },
        { name: "read", disabled: true },
      ],
    }),
  ).toEqual(["read", "send"]);
  const entry = catalogEntry("github")!;
  const before = entry.disabled;
  entry.disabled = ["get_me"];
  try {
    const { context } = await setup();
    const result = await call(router.tools.addFromCatalog, { catalogId: "github" }, { context });
    expect(result).toMatchObject({ disabled: ["get_me"] });
    expect(defaultUnasked({ ...result, actions: [{ name: "get_me", readOnly: true }] })).not.toContain("get_me");
  } finally {
    entry.disabled = before;
  }
});

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const userDocs = readFileSync(`${repo}docs/user/tools/tools.md`, "utf8");

test.each(CATALOG.map((e) => [e.id, e] as const))("%s holds what every entry must", (_, e) => {
  // A row of the catalog's table in the user docs names it.
  expect(userDocs.split("\n").some((line) => line.startsWith(`| ${e.name} |`))).toBe(true);
  if (e.docs) expect(existsSync(`${repo}${e.docs}`)).toBe(true);
  if (e.kind === "runner") return;
  // A vendor's server is reached over https; an entry Dispand serves itself may have a scheme of its own.
  if (!e.inProcess) expect(new URL(e.url).protocol).toBe("https:");
  const names = e.actions.map((a) => a.name);
  expect(new Set(names).size).toBe(names.length);
  // A declared read runs without asking: its name and mark come from somewhere a reviewer can check (an in-process entry's, from Dispand's own code).
  if (!e.inProcess && e.actions.some((a) => a.readOnly))
    expect(e.evidence === OPEN_LISTING || e.evidence === SIGNED_IN_LISTING || new URL(e.evidence!).protocol === "https:").toBe(true);
  if (e.poll) expect(e.pollable ?? e.actions.filter((a) => a.readOnly).map((a) => a.name)).toContain(e.poll.action);
  // An OAuth entry takes no header settings, and each provided client goes only to its vendor's servers.
  if (e.oauth) expect(e.settings).toEqual([]);
  if (e.oauth?.client === "google") expect(new URL(e.url).hostname).toMatch(/^[a-z]+mcp\.googleapis\.com$/);
  if (e.oauth?.client === "microsoft") expect(new URL(e.url).hostname).toBe("graph.microsoft.com");
});

test("the Browser runs in a worker of its own from a pinned image: its reads unasked, code and uploads off, never polled", async () => {
  const entry = catalogEntry("browser")!;
  if (entry.kind !== "runner") throw new Error("expected a runner entry");
  expect(entry.server.sandbox?.image).toMatch(/^mcr\.microsoft\.com\/playwright\/mcp@sha256:[0-9a-f]{64}$/);
  expect(entry.server.args).toContain("--isolated");
  expect(entry.unasked).toEqual([
    "browser_snapshot",
    "browser_take_screenshot",
    "browser_console_messages",
    "browser_network_requests",
    "browser_network_request",
    "browser_find",
    "browser_wait_for",
  ]);
  expect(defaultDisabled(entry)).toEqual(["browser_run_code_unsafe", "browser_file_upload"]);
  expect(entry.pollable).toEqual([]);
  // The snippet carries the image as the runner's config takes it.
  const { context } = await setup();
  const result = await call(router.tools.installFromCatalog, { catalogId: "browser", settings: {} }, { context });
  if (!("runnerSnippet" in result)) throw new Error("expected a snippet");
  expect(JSON.parse(result.runnerSnippet)).toEqual({ browser: { command: entry.server.command, args: entry.server.args, sandbox: entry.server.sandbox } });
});

test("every row of the catalog's table in the user docs names an entry", () => {
  const table = userDocs.split("| Entry | Kind |")[1]!.split("\n\n")[0]!;
  const rows = table
    .split("\n")
    .slice(2)
    .map((line) => line.split(" | ")[0]!.slice(2));
  expect(rows.filter((name) => !CATALOG.some((e) => e.name === name))).toEqual([]);
});

test("a search entry's actions all ask, even those its server marks read-only", () => {
  for (const id of ["firecrawl", "tavily", "exa"]) {
    const entry = catalogEntry(id)!;
    const listed = [{ name: "web_search_exa", readOnly: true }, ...(entry.kind === "http" ? entry.actions : [])].map((a) => ({ name: a.name, readOnly: true }));
    const unasked = defaultUnasked({ catalogId: id, actions: listed });
    expect(unasked.filter((name) => /search|scrape|crawl|map|extract|fetch/.test(name) && !name.endsWith("_status"))).toEqual([]);
  }
});

test("monday.com's actions that start an AI planner, a workflow agent, a Vibe app or onboarding ask, though its server marks them read-only", () => {
  const monday = CATALOG.find((e) => e.id === "monday");
  if (monday?.kind !== "http") throw new Error("expected monday's HTTP entry");
  for (const name of ["invoke_process_planner", "invoke_workflow_reader", "vibe_ask", "onboard_to_monday"]) expect(monday.unasked).not.toContain(name);
  expect(monday.unasked).toContain("search");
});

test("ClickUp Brain asks: it sends a prompt for ClickUp's AI to answer, though its server marks it read-only", () => {
  const clickup = CATALOG.find((e) => e.id === "clickup");
  if (clickup?.kind !== "http") throw new Error("expected ClickUp's HTTP entry");
  expect(clickup.unasked).not.toContain("clickup_get_brain_response");
  expect(clickup.unasked).toContain("clickup_get_folder");
});

test("DocuSign asks for the scopes its turned-on actions need, and the actions that need more start turned off", () => {
  const docusign = CATALOG.find((e) => e.id === "docusign");
  if (docusign?.kind !== "http") throw new Error("expected DocuSign's HTTP entry");
  expect(docusign.oauth?.scopes).toEqual(["signature", "adm_store_unified_repo_read", "aow_manage"]);
  expect(defaultDisabled(docusign).sort()).toEqual(["getAgreementDetails", "getAgreementsAggregationAnswers", "getAllAgreements", "startClmWorkflow"]);
});

test("Google Calendar's create, update and delete always ask: Google asks before each of them, guests or not", () => {
  const entry = catalogEntry("google-calendar");
  const names = ["create_event", "update_event", "delete_event"];
  expect(entry?.kind === "http" ? entry.actions.map((a) => a.name) : []).toEqual(expect.arrayContaining(names));
  for (const name of names) expect(entry?.unasked ?? []).not.toContain(name);
});

test("every entry has a group, and a one-line summary in each of the app's languages", () => {
  for (const lang of ["en", "fr"]) {
    const { catalog } = JSON.parse(readFileSync(new URL(`../../../../apps/web/src/locales/${lang}/tools.json`, import.meta.url), "utf8")) as {
      catalog: { groups: Record<string, string>; summaries: Record<string, string> };
    };
    expect(Object.keys(catalog.groups).sort(), lang).toEqual([...CATALOG_GROUPS].sort());
    expect(Object.keys(catalog.summaries).sort(), lang).toEqual(CATALOG.map((e) => e.id).sort());
    for (const e of CATALOG) {
      expect(CATALOG_GROUPS, e.id).toContain(e.group);
      expect(catalog.summaries[e.id]!.length, `${lang} ${e.id}`).toBeLessThanOrEqual(100);
    }
  }
});

test("catalog › each mail and file entry starts on Private or is named as starting on Shared, with why, and each one named is in the catalog", () => {
  const sorted = CATALOG.filter((e) => e.group === "mail" || e.group === "files").map((e) => e.id);
  const placed = new Set([...PRIVATE_BY_DEFAULT, ...Object.keys(SHARED_BY_DEFAULT)]);
  expect(sorted.filter((id) => !placed.has(id))).toEqual([]);
  expect([...placed].filter((id) => !catalogEntry(id))).toEqual([]);
  expect(PRIVATE_BY_DEFAULT.filter((id) => id in SHARED_BY_DEFAULT)).toEqual([]);
  // Private takes a sign-in of one's own: OAuth on a server reached over HTTP (`tools.notOauth`), or a mailbox by IMAP (`tools/own-mailbox.test.ts`).
  expect(
    PRIVATE_BY_DEFAULT.filter((id) => {
      const e = catalogEntry(id)!;
      return e.kind !== "http" || (!e.oauth && id !== IMAP_ENTRY);
    }),
  ).toEqual([]);
});
