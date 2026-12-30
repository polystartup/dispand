import { createSocket } from "node:dgram";
import { createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { expect as baseExpect, test, type Locator, type Page } from "@playwright/test";
import { startFakeMcp, type FakeMcp } from "../../../packages/domain/src/tools/test-server.ts";
import { axeViolations } from "./axe.ts";
import { landsBelow, putBack } from "./fixtures.ts";
import { lastResult, startFakeModel, type FakeModel } from "@dispand/fakes/model";
import { FakeRunner } from "./fake-runner.ts";
import { hydrated } from "./hydrated.ts";

// The day-one acceptance: the lawyer's first conversation, from a fresh install to the mail
// tool's page, and the studio's setup in a second one, on a fresh install of its own (see
// playwright.config.ts), Stem on a cloud harness whose model follows a script.
const SERVER = "http://localhost:3102";
const WAIT_MS = 20_000;
const expect = baseExpect.configure({ timeout: WAIT_MS });
test.describe.configure({ mode: "serial", timeout: 180_000 });

const DESCRIPTION =
  "I am a lawyer. When a client emails me, I'd like the research done and a reply drafted for me to review. If the email is about one of our cases, add its attachments to the case and update the case's conclusions. I only want to answer the important questions and review the finished work.";

/** The description, rewritten as how this business works: what the setup keeps in the workspace's memory. */
const BUSINESS =
  "A law firm. Clients write by email: each new email is researched and a reply drafted for the lawyer to review. An email about a case adds its attachments to the case and updates the case's conclusions. The lawyer answers only the important questions and reviews finished work.";

let model: FakeModel | undefined;
let research: FakeMcp | undefined;
let runner: FakeRunner | undefined;
test.afterAll(async () => {
  runner?.close();
  await research?.close();
  await model?.close();
});

/** What the lawyer's run left for the studio's: the owner signs in again with these. */
const ids = { cloud: "", assistant: "", platformSkill: "" };

async function rpc<T>(page: Page, path: string, input?: unknown): Promise<T> {
  // maxRetries retries only ECONNRESET: a reused keep-alive socket the server closed while idle.
  const res = await page.request.post(`/api/rpc/${path}`, {
    maxRetries: 1,
    headers: { "x-csrf-token": "orpc" },
    data: input === undefined ? {} : { json: input },
  });
  expect(res.ok(), `${path}: ${res.status()}`).toBe(true);
  return ((await res.json()) as { json: T }).json;
}

async function signIn(page: Page) {
  await page.goto("/login");
  await hydrated(page);
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/assistant\?run=new$/);
  // The page itself, not only its address: WebKit lets its load interrupt the next navigation.
  await expect(page.getByRole("main").getByRole("heading").first()).toBeVisible();
}

type Applied = { items: { $item: number; tool: string; outcome: string; id?: string; error?: string }[]; next: string };
const use = (name: string, args: unknown, text?: string) => () => ({ ...(text ? { text } : {}), call: { name, args } });
/** request_approval of the proposal `propose` just made. */
const ask = (message: string) => (m: Parameters<typeof lastResult>[0]) => ({
  call: { name: "request_approval", args: { message, proposal: lastResult<{ proposalId: string }>(m).proposalId } },
});

/** What approving does, as a person reads it before opening any group, in both themes and on a phone: the pictures of the pull request. */
async function shootCard(page: Page, card: Locator) {
  const size = page.viewportSize()!;
  for (const [name, scheme, width] of [
    ["light", "light", 1100],
    ["dark", "dark", 1100],
    ["phone", "light", 390],
  ] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    // Tall enough for the whole block, which the chat's own scrolling would otherwise cut.
    await page.setViewportSize({ width, height: 2400 });
    await card.locator("[data-consequences]").scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`approval-card-${name}.png`), animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: null });
  await page.setViewportSize(size);
}

/** Approves the proposal shown in the chat, after checking it shows its `items`: its tables drawn, its schedules apart, the rest listed whole. */
async function approve(page: Page, items: { tool: string; input: unknown }[], texts: string[]) {
  const chat = page.getByRole("region", { name: "Stem" });
  const approved = chat.getByText("You approved it");
  const before = await approved.count();
  await expect(chat.getByRole("button", { name: "Approve" })).toBeVisible();
  const card = chat.getByRole("region", { name: "Proposal" }).last();
  // Several changes wait in one group when the agent named none: what approving does shows closed.
  await expect(card.getByText("On approval")).toBeVisible();
  if (texts.includes("Other enabled actions ask")) await shootCard(page, card);
  const scheduled = items.filter((i) => (i.input as { config?: { kind?: string } }).config?.kind === "schedule").length;
  const drawn = items.filter((i) => i.tool === "tables_create" || i.tool === "fields_create").length;
  await card.getByRole("button", { name: `Review ${items.length - scheduled} changes` }).click();
  await expect(card.getByRole("list", { name: "What is proposed" }).locator("> li")).toHaveCount(items.length - scheduled - drawn);
  await expect(card.locator("[data-schedules] button")).toHaveCount(scheduled);
  for (const text of texts) await expect(card).toContainText(text);
  if (texts.includes("Other enabled actions ask"))
    await page.screenshot({ path: test.info().outputPath("agent-tool-permissions.png"), animations: "disabled" });
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(approved).toHaveCount(before + 1);
}

type Table = { id: string; name: string; primitive: boolean; parent: { tableId: string } | null };
type Trigger = { name: string; agentId: string; config: Record<string, unknown> };

/** Every table, read whole. */
async function tables(page: Page): Promise<Table[]> {
  const list = await rpc<{ id: string }[]>(page, "tables/list");
  return Promise.all(list.map((t) => rpc<Table>(page, "tables/get", { id: t.id })));
}

/** Every agent's triggers. */
async function triggers(page: Page): Promise<Trigger[]> {
  const agents = await rpc<{ id: string }[]>(page, "agents/list");
  return (await Promise.all(agents.map((a) => rpc<Trigger[]>(page, "triggers/list", { agentId: a.id })))).flat();
}

test("the lawyer: a fresh install's Stem sets up the whole workspace from one description and one approval", async ({ page }) => {
  model = await startFakeModel("scripted-model");
  research = await startFakeMcp([{ name: "search_case_law", description: "Search published decisions", annotations: { readOnlyHint: true } }]);

  // Fresh install: the owner signs up and lands on Stem, which says what it is and asks for a model.
  await page.goto("/");
  await expect(page).toHaveURL(/\/setup$/);
  await hydrated(page);
  await page.getByLabel("Name").fill("Ada");
  await page.getByLabel("Setup code").fill("dev-setup-code-0123456789");
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/assistant\?run=new$/);
  await hydrated(page);
  await expect(page.getByText("One API key and we can start chatting.")).toBeVisible();
  // A ready-made setup's link, followed before there is a Stem: its words wait through the key form, unsent.
  await page.goto("/assistant?starter=invoice-chaser");
  await expect(page).toHaveURL(/\/assistant\?run=new$/);
  await hydrated(page);
  await expect(page.getByText("One API key and we can start chatting.")).toBeVisible();
  await page.getByLabel("Provider").click();
  await page.getByRole("option", { name: "OpenAI-compatible" }).click();
  // An open Select makes the page inert, and it is given back just after the list closes: a field filled before keeps nothing (WebKit).
  const baseUrl = page.getByLabel("Base URL");
  await expect(baseUrl).toBeVisible();
  await expect(baseUrl.locator("xpath=ancestor-or-self::*[@inert]")).toHaveCount(0);
  await baseUrl.fill(model.baseUrl);
  // Connect lists the server's one model and saves the harness on it, then makes Stem there: no second choice.
  await page.getByRole("button", { name: "Connect" }).click();
  const chat = page.getByRole("region", { name: "Stem" });
  await expect(chat.getByText("Describe your business or use case and how you'd like to automate it.")).toBeVisible();
  await expect(chat.getByLabel("Message", { exact: true })).toHaveValue("Set up the ready-made setup “Chase unpaid invoices” (invoice-chaser).");
  await chat.getByLabel("Message", { exact: true }).fill("");

  // What the model reads with harnesses_limits and agents_get, known to the script up front.
  ids.cloud = (await rpc<{ id: string }[]>(page, "harnesses/list"))[0]!.id;
  // A local model that doesn't charge: Stem's budget never holds its calls.
  await rpc(page, "spending/setPrice", { harnessId: ids.cloud, model: "scripted-model", price: { free: true } });
  ids.assistant = (await rpc<{ agentId: string }>(page, "agents/assistant")).agentId;
  ids.platformSkill = (await rpc<{ skills: { packageId: string }[] }>(page, "agents/get", { id: ids.assistant })).skills[0]!.packageId;
  const agent = (name: string, systemPrompt: string, toolIds: unknown[], dataTables: unknown[]) => ({
    name,
    harnessId: ids.cloud,
    systemPrompt,
    skillPackageIds: [],
    toolIds,
    bundles: ["data"],
    dataTables,
  });
  const items = [
    /* 0 */ { tool: "tables_create", input: { name: "Clients" } },
    /* 1 */ { tool: "tables_set_primitive", input: { id: { $item: 0 }, primitive: true } },
    /* 2 */ { tool: "tables_create", input: { name: "Matters" } },
    /* 3 */ { tool: "tables_set_primitive", input: { id: { $item: 2 }, primitive: true, parent: { tableId: { $item: 0 }, required: false } } },
    /* 4 */ { tool: "fields_create", input: { tableId: { $item: 2 }, name: "Conclusions", type: "long-text" } },
    /* 5 */ { tool: "tables_create", input: { name: "Research" } },
    /* 6 */ { tool: "tables_set_primitive", input: { id: { $item: 5 }, primitive: true, parent: { tableId: { $item: 2 }, required: false } } },
    /* 7 */ { tool: "tools_add_from_catalog", input: { catalogId: "gmail" } },
    /* 8 */ { tool: "tools_add", input: { name: "Case law", url: research.url, transport: "streamable-http" } },
    /* 9 */ {
      tool: "agents_create",
      input: agent(
        "Intake and research",
        "Read each new client email, find its client and matter, research it and record what you found.",
        [{ $item: 7 }, { $item: 8 }],
        [{ $item: 0 }, { $item: 2 }, { $item: 5 }],
      ),
    },
    /* 10 */ {
      tool: "agents_create",
      input: agent(
        "Drafting",
        "Draft the reply to the client from the research recorded, as a draft in the mailbox.",
        [{ $item: 7 }],
        [{ $item: 2 }, { $item: 5 }],
      ),
    },
    /* 11 */ { tool: "agents_create", input: agent("Matter upkeep", "Keep each matter's conclusions up to date.", [], [{ $item: 2 }]) },
    /* 12 */ { tool: "agents_set_tool_permission", input: { agentId: { $item: 9 }, toolId: { $item: 7 }, action: "create_draft", permission: "ask" } },
    /* 13 */ {
      tool: "triggers_create",
      input: {
        agentId: { $item: 9 },
        name: "New client email",
        instructions: "A new email arrived.",
        config: {
          kind: "poll",
          toolId: { $item: 7 },
          action: "search_threads",
          arguments: { query: "in:inbox after:{{lastPollEpoch}}", pageSize: 50 },
          itemsPath: "threads",
          idPath: "id",
          continuation: { path: "nextPageToken", argument: "pageToken" },
        },
      },
    },
    /* 14 */ {
      tool: "triggers_create",
      input: {
        agentId: { $item: 10 },
        name: "Research recorded",
        instructions: "Draft the reply.",
        config: { kind: "primitive", tableId: { $item: 5 }, operations: ["created"] },
      },
    },
    /* 15 */ {
      tool: "triggers_create",
      input: {
        agentId: { $item: 11 },
        name: "Matter changed",
        instructions: "Update the conclusions.",
        config: { kind: "primitive", tableId: { $item: 2 }, operations: ["updated"] },
      },
    },
    /* 16 */ {
      tool: "memory_add",
      input: {
        scope: "workspace",
        path: "business.md",
        name: "How this firm works",
        description: "A law firm: client emails researched, replies drafted for review, matters kept up to date",
        type: "business",
        body: BUSINESS,
      },
    },
  ];
  model.script(
    use("propose", { outcome: "Set it up", difference: "It works once approved.", items, plugin: "Law firm" }, "Ok, let me set this up in Dispand."),
    ask(
      "Here is the setup I propose: client, matter and research tables, three agents, Gmail and a case-law search, and the triggers wiring them. Do you want to modify anything, or shall I go ahead?",
    ),
    (m) => ({ call: { name: "proposal_apply", args: { proposalId: proposalOf(m) } } }),
    (m) => ({ call: { name: "tools_get", args: { id: lastResult<Applied>(m).items[7]!.id } } }),
    (m) => ({
      text: `I have set up Dispand for you. How about you start by connecting your email account: [Gmail](${lastResult<{ signInPath: string }>(m).signInPath}).`,
    }),
  );

  // The description; the proposal is one Approval in the chat, every item shown.
  await chat.getByLabel("Message", { exact: true }).fill(DESCRIPTION);
  await chat.getByRole("button", { name: "Send" }).click();
  await approve(page, items, [
    "Clients",
    "Matters",
    "Research",
    "Gmail",
    "Case law",
    "Intake and research",
    "Drafting",
    "Matter upkeep",
    "New client email",
    "Add an entry to a memory",
    "How this firm works",
    "Do you want to modify anything",
    "Runs without asking:",
    "Other enabled actions ask",
  ]);

  // The last message links to the mail tool's page, which says it needs a sign-in.
  const link = chat.getByRole("button", { name: "Gmail", exact: true });
  await expect(link).toBeVisible();
  const applied = lastResult<Applied>(model.requests[3]!);
  expect(applied.items.map((i) => i.outcome)).toEqual(Array(items.length).fill("made"));
  expect(applied.next).toBe("Every item is made.");
  // The answer shows while its turn still runs; as the turn ends its work line folds into "Worked for…"
  // and the answer moves, so a click then can press on the link and release on that line (#1099).
  await expect(
    chat
      .getByRole("listitem")
      .filter({ has: page.getByRole("button", { name: "Gmail", exact: true }) })
      .getByRole("button", { name: /^Worked for/ }),
  ).toBeVisible();
  await link.click();
  await expect(page).toHaveURL(/\/settings\/tools\?tool=tool_/);
  await expect(page.getByRole("dialog").getByText("Not connected yet: sign in to the server to list its actions.")).toBeVisible();
  await page.keyboard.press("Escape");

  // The configuration exists under Data, Agents, Tools and Triggers.
  await page.goto("/settings/data");
  for (const name of ["Clients", "Matters", "Research"]) await expect(page.getByRole("main").getByText(name, { exact: true }).first()).toBeVisible();
  const all = await tables(page);
  const table = (name: string) => all.find((t) => t.name === name)!;
  expect(table("Matters")).toMatchObject({ primitive: true, parent: { tableId: table("Clients").id } });
  expect(table("Research")).toMatchObject({ primitive: true, parent: { tableId: table("Matters").id } });

  await page.goto("/settings/agents");
  for (const name of ["Stem", "Intake and research", "Drafting", "Matter upkeep"])
    await expect(page.getByRole("main").getByText(name, { exact: true }).first()).toBeVisible();
  await page.goto("/settings/tools");
  await expect(page.getByRole("button", { name: /^Gmail/ })).toContainText("Not connected yet");
  await expect(page.getByRole("button", { name: /^Case law/ })).toContainText("1 action");

  const agents = await rpc<{ id: string; name: string }[]>(page, "agents/list");
  const intake = agents.find((a) => a.name === "Intake and research")!;
  await page.goto(`/settings/agents/${intake.id}`);
  await page.getByRole("tab", { name: "Triggers" }).click();
  await expect(page.getByRole("button", { name: /^New client email Poll/ })).toBeVisible();
  expect(
    (await triggers(page))
      .filter((t) => t.agentId !== ids.assistant)
      .map((t) => [t.name, t.config.kind])
      .sort(),
  ).toEqual([
    ["Matter changed", "primitive"],
    ["New client email", "poll"],
    ["Research recorded", "primitive"],
  ]);

  // The business is in the workspace's memory, written by Stem's Job, not in Stem's instructions; the setup is one generated plugin.
  const memory = await rpc<{ entries: { path: string; type: string; body: string; author: { type: string } }[] }>(page, "memories/list", {
    scope: "workspace",
  });
  expect(memory.entries).toEqual([
    expect.objectContaining({ path: "business.md", type: "business", body: BUSINESS, author: expect.objectContaining({ type: "agent" }) }),
  ]);
  const assistant = await rpc<{ systemPrompt: string; selfLearning: string[]; skills: { packageId: string }[] }>(page, "agents/get", { id: ids.assistant });
  expect(assistant.systemPrompt).toMatch(/^You are Stem, the built-in agent of this Dispand workspace.* for the owner to approve\.$/);
  expect(assistant.selfLearning).toEqual(["workspace"]);
  expect(assistant.skills.map((s) => s.packageId)).toEqual([ids.platformSkill]);
  await page.goto("/settings/memory");
  await expect(page.getByRole("main").getByText("How this firm works")).toBeVisible();
  await page.goto("/settings/plugins/installed");
  await expect(page.getByText("Generated: Law firm")).toBeVisible();
});

/** The proposal the last request_approval asked about, from the model's own call. */
function proposalOf(messages: Parameters<typeof lastResult>[0]): string {
  const call = messages
    .findLast((m) => m.tool_calls?.some((c) => c.function.name === "request_approval"))!
    .tool_calls!.find((c) => c.function.name === "request_approval")!;
  return (JSON.parse(call.function.arguments) as { proposal: string }).proposal;
}

test("the studio: a second conversation's setup stops at a name taken, goes on, and is completed by a second proposal", async ({ page }) => {
  // Filled as the model proposes it, before its card shows.
  const setup: { tool: string; input: unknown }[] = [];
  test.skip(!model || !ids.assistant, "needs the lawyer's install, from the test above");
  await signIn(page);
  // The studio's design agent runs on the owner's machine: a paired Claude Code runner.
  runner = await FakeRunner.pair(page, "Workstation");
  const cli = await rpc<{ id: string }>(page, "harnesses/create", {
    name: "Claude on Workstation",
    runnerId: runner.runnerId,
    kind: "claude-code",
    permissionMode: "default",
  });

  const first = [
    /* 0 */ { tool: "tables_create", input: { name: "Products" } },
    /* 1 */ { tool: "tables_set_primitive", input: { id: { $item: 0 }, primitive: true } },
    /* 2 */ { tool: "tables_create", input: { name: "Features" } },
    /* 3 */ { tool: "tables_set_primitive", input: { id: { $item: 2 }, primitive: true, parent: { tableId: { $item: 0 }, required: true } } },
    /* 4 */ { tool: "fields_create", input: { tableId: { $item: 2 }, name: "Pull request", type: "url" } },
  ];
  /** The rest of the setup, with these ids for the products and features tables. */
  const rest = (products: unknown, features: unknown, at: number) => [
    { tool: "tools_add_from_catalog", input: { catalogId: "github" } },
    {
      tool: "agents_create",
      input: {
        name: "Designer",
        harnessId: cli.id,
        systemPrompt: "Propose each new feature's design in its product's repository and open a pull request; write its link on the feature.",
        skillPackageIds: [],
        toolIds: [{ $item: at }],
        bundles: ["data"],
        dataTables: [products, features],
      },
    },
    {
      tool: "agents_create",
      input: {
        name: "Website reviewer",
        harnessId: ids.cloud,
        systemPrompt: "Review each product's website copy.",
        skillPackageIds: [],
        toolIds: [],
        bundles: ["data"],
        dataTables: [products],
      },
    },
    {
      tool: "triggers_create",
      input: {
        agentId: { $item: at + 1 },
        name: "New feature",
        instructions: "Design this feature.",
        config: { kind: "primitive", tableId: features, operations: ["created"] },
      },
    },
    {
      tool: "triggers_create",
      input: {
        agentId: { $item: at + 2 },
        name: "Monday review",
        instructions: "Review every product's website copy.",
        config: { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" },
      },
    },
  ];
  const items = [...first, ...rest({ $item: 0 }, { $item: 2 }, first.length)];
  const owned = { features: "" };
  // The requests of this conversation, from the first.
  const base = model!.requests.length;
  const request = (n: number) => model!.requests[base + n]!;
  model!.script(
    use("propose", { outcome: "Set it up", difference: "It works once approved.", items, plugin: "Software studio" }),
    ask("Here is the studio's setup: products and features, a designer on your machine with GitHub, and a website reviewer every Monday. Shall I go ahead?"),
    (m) => ({ call: { name: "proposal_apply", args: { proposalId: proposalOf(m) } } }),
    (m) => ({ text: `I made the first items, then stopped: ${lastResult<Applied>(m).next}` }),
    // "Use mine": apply again goes on from the first item not made.
    (m) => ({ call: { name: "proposal_apply", args: { proposalId: proposalOf(m) } } }),
    use("tables_list", {}),
    (m) => {
      // From the second apply's result: what item 0 made.
      const products = lastResult<Applied>(request(5)).items[0]!.id!;
      setup.push(
        { tool: "tables_set_primitive", input: { id: owned.features, primitive: true, parent: { tableId: products, required: true } } },
        { tool: "fields_create", input: { tableId: owned.features, name: "Pull request", type: "url" } },
        ...rest(products, owned.features, 2),
      );
      expect(lastResult<{ name: string }[]>(m).map((t) => t.name)).toContain("Features");
      return { call: { name: "propose", args: { outcome: "Set it up", difference: "It works once approved.", items: setup, plugin: "Software studio" } } };
    },
    ask("The rest of the setup, on your Features table. Shall I go ahead?"),
    (m) => ({ call: { name: "proposal_apply", args: { proposalId: proposalOf(m) } } }),
    (m) => ({ call: { name: "tools_get", args: { id: lastResult<Applied>(m).items[2]!.id } } }),
    (m) => ({
      text: `The studio is set up. Give GitHub its token to let the designer open pull requests: [GitHub](${lastResult<{ signInPath: string }>(m).signInPath}).`,
    }),
  );

  await page.goto("/assistant?run=new");
  const chat = page.getByRole("region", { name: "Stem" });
  const box = chat.getByLabel("Message", { exact: true });
  await box.fill(
    "I run a studio that builds software products. Each product has features; when a feature is created, an agent on my machine should propose its design in the repository and open a pull request; every Monday, review each product's website copy.",
  );
  await chat.getByRole("button", { name: "Send" }).click();
  await expect(chat.getByRole("region", { name: "Proposal" })).toBeVisible();
  // Meanwhile the owner made a Features table of their own: the proposal's is a name taken.
  owned.features = (await rpc<{ id: string }>(page, "tables/create", { name: "Features" })).id;
  await approve(page, items, ["Products", "Features", "GitHub", "Designer", "Website reviewer", "Monday review"]);

  // Apply stopped at the name taken: what names it was never run, and the agent says why.
  await expect(chat.getByText(/I made the first items, then stopped: Item 3 \(tables_create\) was refused/)).toBeVisible();
  const stopped = lastResult<Applied>(request(3));
  expect(stopped.items.map((i) => i.outcome)).toEqual(["made", "made", "refused", ...Array(items.length - 3).fill("not made")]);
  expect(stopped.items[2]!.error).toMatch(/Features/);
  expect((await rpc<{ name: string }[]>(page, "agents/list")).map((a) => a.name)).not.toContain("Designer");

  // Applied again, it goes on from the first item not made: that one names the refused item, so it can't run.
  await box.fill("Use the Features table I made.");
  await box.press("Enter");
  await approve(page, setup, ["Pull request", "GitHub", "Designer", "Website reviewer", "New feature", "Monday review"]);
  const again = lastResult<Applied>(request(5));
  expect(again.items.slice(0, 4).map((i) => i.outcome)).toEqual(["made before", "made before", "refused before", "refused"]);
  expect(again.items[3]!.error).toMatch(/names an item that created nothing/);

  await expect(chat.getByRole("button", { name: "GitHub", exact: true })).toBeVisible();
  const done = lastResult<Applied>(request(9));
  expect(done.items.map((i) => i.outcome)).toEqual(Array(7).fill("made"));

  // Everything listed exists once, wired to the owner's Features table.
  const all = await tables(page);
  const products = all.find((t) => t.name === "Products")!;
  expect(all.filter((t) => t.name === "Features")).toEqual([
    expect.objectContaining({ id: owned.features, primitive: true, parent: expect.objectContaining({ tableId: products.id }) }),
  ]);
  const agents = await rpc<{ id: string; name: string; harnessId: string; dataTables: unknown }[]>(page, "agents/list");
  const designer = agents.find((a) => a.name === "Designer")!;
  // By table id.
  expect(designer).toMatchObject({ harnessId: cli.id, dataTables: [products.id, owned.features].sort() });
  expect(agents.find((a) => a.name === "Website reviewer")).toMatchObject({ harnessId: ids.cloud });
  const made = await triggers(page);
  expect(made.find((t) => t.name === "New feature")).toMatchObject({ agentId: designer.id, config: { kind: "primitive", tableId: owned.features } });
  expect(made.find((t) => t.name === "Monday review")).toMatchObject({ config: { kind: "schedule", cron: "0 9 * * 1" } });

  // Inspect saved scope after the live conversation has completed its follow-up.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await box.fill("Which changes were refused?");
  const history = chat
    .getByRole("region", { name: "Proposal" })
    .filter({ has: page.getByRole("button", { name: `${items.length} proposed changes`, exact: true }) });
  const scope = history.getByRole("button", { name: `${items.length} proposed changes`, exact: true });
  const changes = history.getByRole("list", { name: "What is proposed" });
  await expect(scope).toHaveAttribute("aria-expanded", "false");
  await expect(changes).toBeHidden();
  await scope.focus();
  await scope.scrollIntoViewIfNeeded();
  const position = () => scope.evaluate((button) => button.getBoundingClientRect().top);
  const before = await position();
  await scope.press("Enter");
  await expect(changes.getByRole("listitem")).toHaveCount(items.length);
  await expect(scope).toBeFocused();
  expect(Math.abs((await position()) - before)).toBeLessThanOrEqual(1);
  await scope.press("Space");
  await expect(changes).toBeHidden();
  await expect(scope).toBeFocused();
  await expect(box).toHaveValue("Which changes were refused?");

  await chat.getByRole("button", { name: "GitHub", exact: true }).click();
  await expect(page.getByRole("dialog").getByText(/^Needs sign-in: enter its Personal access token/)).toBeVisible();
});

test("the chat picker selects its conversation's harness and model; chat fills desktop and mobile", async ({ page }, testInfo) => {
  await signIn(page);
  await page.goto("/assistant?run=new");
  const settingsRunner = await FakeRunner.pair(page, "Assistant settings runner");
  try {
    const harness = await rpc<{ id: string }>(page, "harnesses/create", {
      name: "Assistant settings CLI",
      runnerId: settingsRunner.runnerId,
      kind: "claude-code",
      permissionMode: "default",
    });
    // The destination can mount Stem's skills when a configured agent on that runner already uses them.
    await rpc(page, "agents/create", {
      name: "CLI workspace helper",
      harnessId: harness.id,
      systemPrompt: "",
      skillPackageIds: [ids.platformSkill],
    });
    await page.getByRole("button", { name: "Stem settings" }).click();
    const sheet = page.getByRole("dialog");
    await sheet.getByRole("button", { name: /Assistant settings CLI/ }).click();
    await sheet.getByRole("button", { name: "Sonnet", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    const chat = page.getByRole("region", { name: "Stem", exact: true });
    await chat.getByRole("button", { name: "Set up an agent", exact: true }).click();
    await expect(chat.getByLabel("Message", { exact: true })).toHaveValue("Help me set up an agent for a recurring task.");
    await chat.getByLabel("Message", { exact: true }).fill("Use the selected harness and model.");
    const starting = page.waitForResponse("**/api/rpc/jobs/start");
    await chat.getByRole("button", { name: "Send", exact: true }).click();
    const response = await starting;
    expect(response.ok(), await response.text()).toBe(true);
    const { start } = await settingsRunner.waitFor("session.start", WAIT_MS);
    expect(start.harness).toBe("claude-code");
    expect(start.model).toBe("sonnet");
    // The session starts before the chat's first message is persisted and delivered.
    expect(await settingsRunner.waitFor("session.send", WAIT_MS)).toMatchObject({ sessionId: start.sessionId, text: "Use the selected harness and model." });
    settingsRunner.emit(start.sessionId, { type: "tool", name: "Read workspace", status: "started" });
    // A call's row says what it ran; opened, a long value wraps rather than scrolling sideways (the widths below).
    const inspect =
      "dispand settings inspect --workspace current --include agents,harnesses,runners,tools --format=table --output=/tmp/dispand/settings-inspection/workspace-current-agents-harnesses-runners-tools.txt";
    settingsRunner.emit(start.sessionId, {
      type: "tool",
      name: "Inspect settings",
      status: "started",
      args: [
        { name: "command", value: inspect },
        { name: "description", value: "List the workspace's agents and their settings" },
      ],
    });
    settingsRunner.emit(start.sessionId, { type: "text", delta: "Using your selected settings." });
    await expect(chat.getByText("Using your selected settings.")).toBeVisible();
    const activity = chat.getByRole("button", { name: /^Worked for/ });
    await expect(activity).toHaveAttribute("aria-expanded", "false");
    await expect(chat.getByText("Read workspace", { exact: true })).toHaveCount(0);
    await activity.focus();
    await page.keyboard.press("Enter");
    await expect(activity).toHaveAttribute("aria-expanded", "true");
    await expect(chat.getByText("Read workspace", { exact: true })).toBeVisible();
    await expect(chat.getByText("Inspect settings", { exact: true })).toBeVisible();
    await page.keyboard.press("Space");
    await expect(activity).toHaveAttribute("aria-expanded", "false");
    await activity.click();
    const call = chat.getByRole("button", { name: /^Inspect settings\s*dispand settings inspect/ });
    await expect(call).toHaveAttribute("aria-expanded", "false");
    await call.click();
    await expect(chat.getByText("List the workspace's agents and their settings", { exact: true })).toBeVisible();
    await expect(chat.locator("dd", { hasText: "workspace-current-agents" })).toBeVisible();

    await chat.getByText("Using your selected settings.", { exact: true }).evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await page.getByRole("button", { name: "Quote in reply", exact: true }).click();
    await expect(chat.getByLabel("Quoted text", { exact: true })).toContainText("Using your selected settings.");

    const chooser = page.waitForEvent("filechooser");
    await chat.getByRole("button", { name: "Attach a file", exact: true }).click();
    await (
      await chooser
    ).setFiles({
      name: "workspace.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAHgAAABQCAIAAABd+SbeAAAAz0lEQVR4nO3QAQ2DUABEMYzNBtLmawamAgHIePeTJlXQ63N/j/P7P8e58jXRu/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfSuF1amNSq9vLDUAAAAAElFTkSuQmCC",
        "base64",
      ),
    });
    const preview = chat.getByRole("button", { name: "Preview workspace.png", exact: true });
    await expect(preview).toBeVisible();
    await expect(preview.getByRole("img")).toHaveAttribute("src", /^\/files\/att_/);
    settingsRunner.emit(start.sessionId, { type: "turn-start", turnId: "settings_turn_1", interruptible: true });
    const stop = chat.getByRole("button", { name: "Stop response", exact: true });
    await expect(stop).toBeVisible();
    await chat.getByLabel("Message", { exact: true }).fill("Continue with this workspace.");
    const conversationUrl = page.url();
    const runId = new URL(conversationUrl).searchParams.get("run")!;
    expect(runId).toMatch(/^run_/);

    for (const expanded of [false, true]) {
      if (expanded) {
        // The last width was a phone's, which has no "Full page".
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.getByRole("button", { name: "Full page", exact: true }).click();
      }
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
      ]) {
        await page.setViewportSize(viewport);
        await expect(chat.getByLabel("Message", { exact: true })).toBeInViewport();
        if (!expanded) await expect(page.getByRole("button", { name: "Full page", exact: true })).toBeVisible({ visible: viewport.width > 390 });
        // Beside the title, who reads it is said whole.
        const readers = page.getByRole("button", { name: /^Private\. / }).locator("span");
        expect(await readers.evaluate((word) => word.scrollWidth <= word.clientWidth)).toBe(true);
        const bounds = (await chat.boundingBox())!;
        expect(bounds.x + bounds.width).toBeGreaterThan(viewport.width - 30);
        expect(bounds.y + bounds.height).toBeGreaterThan(viewport.height - 30);
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height);
        expect(bounds.height).toBeGreaterThan(viewport.height * 0.5);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && document.documentElement.scrollHeight <= window.innerHeight),
        ).toBe(true);
        await expect(preview).toBeInViewport();
        await expect(stop).toBeInViewport();
        await page.screenshot({ path: testInfo.outputPath(`assistant-${expanded ? "full" : "normal"}-${viewport.width}.png`), animations: "disabled" });
        if (!expanded)
          await page.screenshot({ path: testInfo.outputPath(`chat-stop-${viewport.width === 1440 ? "desktop" : "phone"}.png`), animations: "disabled" });
        await preview.click();
        const imageDialog = page.getByRole("dialog", { name: "workspace.png", exact: true });
        await expect(imageDialog).toBeVisible();
        await expect(imageDialog.getByRole("img", { name: "workspace.png" })).toBeVisible();
        await expect(imageDialog.getByRole("img")).toHaveJSProperty("naturalWidth", 120);
        await page.screenshot({ path: testInfo.outputPath(`assistant-preview-${expanded ? "full" : "normal"}-${viewport.width}.png`), animations: "disabled" });
        await page.keyboard.press("Escape");
        await expect(imageDialog).toHaveCount(0);
        await expect(preview).toBeFocused();
      }
    }
    await page.getByRole("button", { name: "Exit full page" }).click();
    await stop.focus();
    await page.keyboard.press("Enter");
    const interrupt = await settingsRunner.waitFor("session.interrupt", WAIT_MS);
    expect(interrupt).toMatchObject({ sessionId: start.sessionId, turnId: "settings_turn_1", requestId: expect.any(String) });
    await expect(stop).toBeDisabled();
    settingsRunner.emit(start.sessionId, { type: "turn-end", turnId: "settings_turn_1" });
    settingsRunner.emit(start.sessionId, { type: "interrupt-result", requestId: interrupt.requestId!, turnId: "settings_turn_1", outcome: "requested" });
    await expect(stop).toHaveCount(0);
    await expect(page).toHaveURL(conversationUrl);
    await expect(chat.getByLabel("Message", { exact: true })).toHaveValue("Continue with this workspace.");
    await expect(chat.getByLabel("Quoted text", { exact: true })).toContainText("Using your selected settings.");
    await expect(preview).toBeVisible();
    await chat.getByRole("button", { name: "Send", exact: true }).click();
    const followUp = await settingsRunner.waitFor("session.send", WAIT_MS);
    expect(followUp.sessionId).toBe(start.sessionId);
    expect(followUp.text).toMatch(/^Continue with this workspace\.\n\n> Using your selected settings\.\n\nFiles attached/);
    expect(followUp.text).toContain("attached as “workspace.png”");
    expect(settingsRunner.received.filter((message) => message.type === "session.start")).toHaveLength(1);
    settingsRunner.emit(start.sessionId, { type: "turn-start", turnId: "settings_turn_2", interruptible: true });
    settingsRunner.emit(start.sessionId, { type: "text", delta: "Continuing in the same conversation." });
    settingsRunner.emit(start.sessionId, { type: "turn-end", turnId: "settings_turn_2" });
    await expect(chat.getByText("Continuing in the same conversation.", { exact: true })).toBeVisible();
    await expect(stop).toHaveCount(0);
    await expect(page).toHaveURL(conversationUrl);
    const continued = await rpc<{ run: { id: string; status: string }; steps: { turnStatus: string }[] }>(page, "runs/get", { runId });
    expect(continued.run).toMatchObject({ id: runId, status: "running" });
    expect(continued.steps[0]?.turnStatus).toBe("idle");
    await page.reload();
    await expect(page.getByRole("button", { name: /Stem · sonnet/ })).toBeVisible();
    await page.getByRole("main").getByRole("button", { name: "New conversation", exact: true }).click();
    await expect(chat.getByRole("button", { name: "Set up an agent", exact: true })).toBeVisible();
    const defaults = await rpc<{ harnessId: string; model?: string }>(page, "agents/get", { id: ids.assistant });
    expect(defaults.harnessId).toBe(ids.cloud);
    await expect(chat.getByRole("button", { name: /Stem settings/ })).not.toContainText("sonnet");
  } finally {
    settingsRunner.close();
  }
});

test("Assistant slash picker offers installed Dispand skills and inserts an editable invocation", async ({ page }) => {
  await signIn(page);
  const agent = await rpc<{ id: string; name: string; systemPrompt: string; skills: { packageId: string }[] }>(page, "agents/get", { id: ids.assistant });
  await rpc(page, "agents/update", {
    id: agent.id,
    name: agent.name,
    systemPrompt: agent.systemPrompt,
    harnessId: ids.cloud,
    skillPackageIds: agent.skills.map((s) => s.packageId),
    toolIds: [],
  });
  await rpc(page, "skills/create", {
    name: "picker-test",
    description: "A skill installed in Dispand",
    instructions: "Help with the request.",
    requiredToolIds: [],
  });
  await page.goto("/assistant?run=new");
  const box = page.getByLabel("Message", { exact: true });
  const menu = page.getByRole("listbox", { name: "Commands and skills" });
  await box.fill("/no-matching-command");
  await expect(page.getByText("No matching commands or skills.", { exact: true })).toBeVisible();
  await box.press("Tab");
  await expect(box).not.toBeFocused();
  await expect(menu).toHaveCount(0);
  await expect(box).toHaveValue("/no-matching-command");
  await box.fill("/picker");
  const option = page.getByRole("option", { name: /picker-test:picker-test/ });
  await expect(option).toBeVisible();
  await expect(option).toContainText("Dispand");
  await box.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(box).toBeFocused();
  await expect(box).toHaveValue("/picker");
  await box.fill("/pick");
  await expect(option).toBeVisible();
  const viewport = page.viewportSize()!;
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(option).toBeInViewport();
    await expect(box).toBeFocused();
    await page.screenshot({ path: test.info().outputPath(`assistant-slash-picker-${width}.png`), animations: "disabled" });
  }
  await page.setViewportSize(viewport);
  await box.press("Enter");
  await expect(box).toHaveValue("/picker-test:picker-test ");
  await box.pressSequentially("with these arguments");
  await expect(box).toHaveValue("/picker-test:picker-test with these arguments");
  await expect(menu).toHaveCount(0);
  const catalog = await rpc<{ entries: { name: string; source: string; skillId?: string }[] }>(page, "assistantCommands", { agentId: ids.assistant });
  const selected = catalog.entries.find((entry) => entry.name === "picker-test:picker-test" && entry.source === "dispand")!;
  expect(selected.skillId).toBeTruthy();
  model!.script(() => ({ text: "Skill request received." }));
  const sent = page.waitForRequest((request) => request.url().endsWith("/api/rpc/runs/sendChat") && request.method() === "POST");
  await box.press("Enter");
  expect((await sent).postDataJSON()).toMatchObject({ json: { text: "/picker-test:picker-test with these arguments", skillId: selected.skillId } });
  await expect(page.getByText("Skill request received.", { exact: true })).toBeVisible();
});

test("an authorized record read stays inline across reload without another tool call", async ({ page }, testInfo) => {
  await signIn(page);
  const agent = await rpc<{ id: string; name: string; systemPrompt: string; skills: { packageId: string }[] }>(page, "agents/get", { id: ids.assistant });
  await rpc(page, "agents/update", {
    id: agent.id,
    name: agent.name,
    systemPrompt: agent.systemPrompt,
    harnessId: ids.cloud,
    skillPackageIds: agent.skills.map((skill) => skill.packageId),
    toolIds: [],
  });
  const table = await rpc<{ id: string; fields: { id: string }[] }>(page, "tables/create", { name: "Contract reviews" });
  const nameId = table.fields[0]!.id;
  const summary = await rpc<{ id: string }>(page, "fields/create", { tableId: table.id, name: "Summary", type: "long-text" });
  const tasks = await rpc<{ id: string }>(page, "fields/create", { tableId: table.id, name: "Open tasks", type: "number" });
  const reviewed = await rpc<{ id: string }>(page, "fields/create", { tableId: table.id, name: "Reviewed", type: "checkbox" });
  const row = await rpc<{ id: string }>(page, "rows/create", {
    tableId: table.id,
    values: {
      [nameId]: "Supplier renewal",
      [summary.id]: "Review the renewal terms before approval.",
      [tasks.id]: 0,
      [reviewed.id]: false,
    },
  });
  const before = model!.requests.length;
  model!.script(use("rows_get", { id: row.id }, "I’ll read the saved contract review."), () => ({ text: "The saved record is shown above." }));
  await page.goto("/assistant?run=new");
  const chat = page.getByRole("region", { name: "Stem", exact: true });
  await chat.getByLabel("Message", { exact: true }).fill("Show the supplier renewal record.");
  await chat.getByRole("button", { name: "Send", exact: true }).click();
  await expect(chat.getByText("The saved record is shown above.", { exact: true })).toBeVisible();
  const record = chat.getByRole("button", { name: "Record result", exact: true });
  await expect(record).toHaveAttribute("aria-expanded", "true");
  await expect(chat.getByText("Supplier renewal", { exact: true })).toBeVisible();
  await expect(chat.getByText("Review the renewal terms before approval.", { exact: true })).toBeVisible();
  await expect(chat.getByText("Open tasks", { exact: true })).toBeVisible();
  await expect(chat.getByText("0", { exact: true })).toBeVisible();
  await expect(chat.getByText("No", { exact: true })).toBeVisible();
  expect(model!.requests).toHaveLength(before + 2);
  expect(lastResult<{ id: string }>(model!.requests.at(-1)!)).toMatchObject({ id: row.id });
  const runId = new URL(page.url()).searchParams.get("run")!;
  const reads = () => rpc<{ rows: { result: string; details: { tool?: string } }[] }>(page, "audit/list", { jobId: runId, action: "platform.call" });
  expect((await reads()).rows.filter((entry) => entry.details.tool === "rows_get")).toEqual([expect.objectContaining({ result: "ok" })]);
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await record.scrollIntoViewIfNeeded();
    await expect(record).toBeInViewport();
    await expect(chat.getByText("Supplier renewal", { exact: true })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`chat-record-${viewport.width === 1440 ? "desktop" : "phone"}.png`), animations: "disabled" });
  }
  await record.focus();
  await page.keyboard.press("Enter");
  await expect(record).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Space");
  await expect(chat.getByText("Supplier renewal", { exact: true })).toBeVisible();
  await rpc(page, "rows/update", { id: row.id, values: { [nameId]: "Changed after the read" } });
  let liveReads = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/api/rpc/rows/get")) liveReads++;
  });
  const stream = "**/api/rpc/runs/stream";
  await page.route(stream, (route) => route.abort("connectionreset"));
  await page.reload();
  const reconnecting = chat.getByRole("status").filter({ hasText: "Reconnecting to live updates…" });
  await expect(reconnecting).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("chat-reconnecting.png"), animations: "disabled" });
  await page.unroute(stream);
  await expect(chat.getByRole("button", { name: "Record result", exact: true })).toHaveCount(1);
  await expect(reconnecting).toHaveCount(0);
  await expect(chat.getByText("Supplier renewal", { exact: true })).toBeVisible();
  await expect(chat.getByText("Changed after the read", { exact: true })).toHaveCount(0);
  expect(model!.requests).toHaveLength(before + 2);
  expect((await reads()).rows.filter((entry) => entry.details.tool === "rows_get")).toHaveLength(1);
  expect(liveReads).toBe(0);
});

// An artifact made to try every way out: the page policy, the frame's and the opaque origin must stop each one.
const PROBE = "https://cdn.artifact-probe.test";
const ARTIFACT = `<style>body{font-family:system-ui,sans-serif;margin:0;padding:12px}button{margin:4px 4px 0 0}</style>
<h3 style="margin:0 0 8px">Tasks done this week</h3>
<svg id="chart" width="320" height="120" role="img" aria-label="Bar chart"></svg>
<p id="out">pending</p>
<link rel="stylesheet" href="${PROBE}/style.css">
<img id="probe-img" alt="" src="${PROBE}/pixel.png">
<script src="${PROBE}/script.js"></script>
<button id="ask" onclick="sendPrompt('Draw it bigger')">Ask for more</button>
<button id="plain" onclick="openLink('http://example.org/plain')">Plain link</button>
<button id="docs" onclick="openLink('https://example.org/guide')">Guide</button>
<button id="leave" onclick="location.href='${PROBE}/nav'">Leave</button>
<script>
  const days = [3, 5, 2, 6, 4];
  document.getElementById("chart").innerHTML = days.map((n, i) => '<rect x="' + (i * 60 + 10) + '" y="' + (110 - n * 16) + '" width="40" height="' + n * 16 + '" fill="#4f6bed"/>').join("");
  const r = { external: typeof window.probeLoaded };
  const attempt = (key, f) => { try { f(); r[key] = "open"; } catch (e) { r[key] = e.name; } };
  // Chromium throws for an opaque origin's cookies, WebKit answers with none: the page's own cookie below must stay out of sight.
  try { r.cookie = document.cookie === "" ? "empty" : "visible"; } catch (e) { r.cookie = e.name; }
  attempt("storage", () => localStorage.length);
  attempt("parent", () => parent.document.body);
  fetch("/api/rpc/artifact-probe").then(() => "reached", () => "blocked").then((rpc) => { document.getElementById("out").textContent = JSON.stringify({ ...r, rpc }); });
</script>`;

test("a revised artifact shows as one card, the latest version", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  const agent = await rpc<{ id: string; name: string; systemPrompt: string; skills: { packageId: string }[] }>(page, "agents/get", { id: ids.assistant });
  await rpc(page, "agents/update", {
    id: agent.id,
    name: agent.name,
    systemPrompt: agent.systemPrompt,
    harnessId: ids.cloud,
    skillPackageIds: agent.skills.map((skill) => skill.packageId),
    toolIds: [],
  });
  const svg = (label: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><text x="4" y="24">${label}</text></svg>`;
  model!.script(
    use("artifact_show", { title: "Weekly tasks", format: "svg", code: svg("first") }, "Here is the chart."),
    (m) => ({
      text: "Here it is again, changed.",
      call: {
        name: "artifact_show",
        args: { title: "Weekly tasks", format: "svg", code: svg("second"), replaces: lastResult<{ artifactId: string }>(m).artifactId },
      },
    }),
    () => ({ text: "The chart is changed." }),
  );
  await page.goto("/assistant?run=new");
  const chat = page.getByRole("region", { name: "Stem", exact: true });
  await chat.getByLabel("Message", { exact: true }).fill("Chart my week, then change it.");
  await chat.getByRole("button", { name: "Send", exact: true }).click();
  await expect(chat.getByText("The chart is changed.", { exact: true })).toBeVisible();
  await expect(chat.getByRole("region", { name: "Weekly tasks", exact: true })).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath("chat-artifact-replaced.png"), animations: "disabled" });
});

test("a generated artifact shows as a card, runs only after Run, in a frame that reaches nothing", async ({ page, context }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await signIn(page);
  const agent = await rpc<{ id: string; name: string; systemPrompt: string; skills: { packageId: string }[] }>(page, "agents/get", { id: ids.assistant });
  await rpc(page, "agents/update", {
    id: agent.id,
    name: agent.name,
    systemPrompt: agent.systemPrompt,
    harnessId: ids.cloud,
    skillPackageIds: agent.skills.map((skill) => skill.packageId),
    toolIds: [],
  });
  // Anything the probe host or the probe procedure gets would be answered: a request blocked is one the browser never sent.
  const reached: string[] = [];
  await context.route(`${PROBE}/**`, (route) => {
    reached.push(route.request().url());
    return route.fulfill({
      status: 200,
      contentType: route.request().url().endsWith(".js") ? "text/javascript" : "text/plain",
      body: "window.probeLoaded = true;",
    });
  });
  await context.route("**/api/rpc/artifact-probe", (route) => {
    reached.push(route.request().url());
    return route.fulfill({ status: 200, body: "{}" });
  });
  let codeReads = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/api/rpc/artifacts/get")) codeReads++;
  });

  // A cookie the page can read: what a frame that shares its origin would see.
  await context.addCookies([{ name: "page-cookie", value: "1", url: SERVER }]);
  const before = model!.requests.length;
  model!.script(use("artifact_show", { title: "Weekly tasks", format: "html", code: ARTIFACT }, "Here is the chart."), () => ({ text: "The chart is above." }));
  const response = await page.goto("/assistant?run=new");
  // The page policy the frame inherits, as served: what the checks below rest on.
  expect(response!.headers()["content-security-policy"]).toContain("script-src 'self' 'unsafe-inline'");
  expect(response!.headers()["content-security-policy"]).toContain("style-src 'self' 'unsafe-inline'");
  const chat = page.getByRole("region", { name: "Stem", exact: true });
  const box = chat.getByLabel("Message", { exact: true });
  await box.fill("Chart my week.");
  await chat.getByRole("button", { name: "Send", exact: true }).click();
  // The reference reaches the open chat: a card, and nothing of the code rendered.
  await expect(chat.getByText("The chart is above.", { exact: true })).toBeVisible();
  const card = chat.getByRole("region", { name: "Weekly tasks", exact: true });
  await expect(card).toBeVisible();
  // The card says the call happened: no trace line of it beside the card.
  await expect(chat.getByText("artifact_show", { exact: true })).toHaveCount(0);
  await expect(card.getByText(/^HTML · /)).toBeVisible();
  await expect(page.locator("iframe")).toHaveCount(0);
  expect(codeReads).toBe(0);
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("chat-artifact-card.png"), animations: "disabled" });

  // Show code: the markup as literal text, creating no element.
  await card.getByRole("button", { name: "Show code", exact: true }).click();
  await expect(card.locator("pre")).toContainText(`<script src="${PROBE}/script.js"></script>`);
  await expect(page.locator("iframe")).toHaveCount(0);
  await expect(page.locator("#probe-img, #out, #chart")).toHaveCount(0);
  await card.getByRole("button", { name: "Hide code", exact: true }).click();

  // Run asks first, and only then mounts the frame.
  await card.getByRole("button", { name: "Run", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Run this artifact?" });
  await expect(confirm).toContainText("send anything it holds outside Dispand");
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.locator("iframe")).toHaveCount(0);
  await card.getByRole("button", { name: "Run", exact: true }).click();
  await confirm.getByRole("button", { name: "Run", exact: true }).click();
  const frame = card.frameLocator("iframe");
  // The inline bootstrap and the artifact's inline script ran under the page policy; nothing reached out.
  await expect(frame.locator("#out")).not.toHaveText("pending");
  const probed = JSON.parse((await frame.locator("#out").textContent())!) as { cookie: string };
  expect(["SecurityError", "empty"]).toContain(probed.cookie);
  // The page does read the cookie: an empty answer is the frame's isolation, not a cookie missing.
  expect(await page.evaluate(() => document.cookie)).toContain("page-cookie=1");
  expect({ ...probed, cookie: "" }).toEqual({
    external: "undefined",
    cookie: "",
    storage: "SecurityError",
    parent: "SecurityError",
    rpc: "blocked",
  });
  await expect(frame.locator("#chart rect")).toHaveCount(5);
  expect(await card.locator("iframe").getAttribute("sandbox")).toBe("allow-scripts");
  await card.locator("iframe").scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("chat-artifact-running.png"), animations: "disabled" });

  // Foreign messages, from the page itself or another frame, never reach the bridge.
  await page.evaluate(() => {
    const ask = { jsonrpc: "2.0", id: 1, method: "ui/message", params: { role: "user", content: [{ type: "text", text: "FOREIGN" }] } };
    window.postMessage({ type: "genframe:ready" }, "*");
    window.postMessage(ask, "*");
    const other = document.createElement("iframe");
    other.setAttribute("sandbox", "allow-scripts");
    other.srcdoc = `<script>parent.postMessage({ type: "genframe:ready" }, "*"); parent.postMessage(${JSON.stringify(ask)}, "*");</script>`;
    document.body.appendChild(other);
  });
  await page.waitForTimeout(500);
  await expect(box).toHaveValue("");
  // The artifact's own prompt goes to the draft, which the owner still sends.
  await frame.locator("#ask").click();
  await expect(box).toHaveValue("Draw it bigger");
  expect(model!.requests).toHaveLength(before + 2);
  // Links: http is refused, https only after the owner sees the address.
  await frame.locator("#plain").click();
  await page.waitForTimeout(300);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await frame.locator("#docs").click();
  const link = page.getByRole("dialog", { name: "Open this link?" });
  await expect(link).toContainText("https://example.org/guide");
  await link.getByRole("button", { name: "Cancel", exact: true }).click();
  // Navigating the frame elsewhere is blocked (the page's frame-src): the probe below is never reached.
  await frame.locator("#leave").click();
  await page.waitForTimeout(1000);

  // The page policy alone, without Generative Frame's: external scripts, stylesheets and images still don't load; inline scripts run.
  await page.evaluate((probe) => {
    const bare = document.createElement("iframe");
    bare.id = "bare";
    bare.setAttribute("sandbox", "allow-scripts");
    bare.srcdoc = `<link rel="stylesheet" href="${probe}/bare.css"><img src="${probe}/bare.png"><script src="${probe}/bare.js"></script><p id="ran">no</p><script>document.getElementById("ran").textContent = typeof window.probeLoaded === "undefined" ? "inline only" : "external";</script>`;
    document.body.appendChild(bare);
  }, PROBE);
  await expect(page.frameLocator("#bare").locator("#ran")).toHaveText("inline only");
  await page.waitForTimeout(500);
  expect(reached).toEqual([]);
  // The probe host would have answered, a sandboxed frame too: a page that may load it does, from its own
  // frame, which shows the browser's requests from such a frame are seen here.
  const control = await context.newPage();
  await control.goto(`${PROBE}/control`);
  expect(reached).toEqual([`${PROBE}/control`]);
  await control.evaluate((probe) => {
    const framed = document.createElement("iframe");
    framed.setAttribute("sandbox", "allow-scripts");
    framed.srcdoc = `<script src="${probe}/control.js"></script>`;
    document.body.appendChild(framed);
  }, PROBE);
  await expect.poll(() => reached).toEqual([`${PROBE}/control`, `${PROBE}/control.js`]);
  await control.close();

  // From history: it runs by itself, as its reader said once, with no tool call.
  const runId = new URL(page.url()).searchParams.get("run")!;
  const shown = async () =>
    (await rpc<{ rows: { details: { tool?: string } }[] }>(page, "audit/list", { jobId: runId, action: "platform.call" })).rows.filter(
      (entry) => entry.details.tool === "artifact_show",
    );
  expect(await shown()).toHaveLength(1);
  const saved = (given: boolean) =>
    page.waitForResponse((res) => res.url().endsWith("/api/rpc/artifacts/setConsent") && res.ok() && res.request().postData()!.includes(`"given":${given}`));
  await page.reload();
  await expect(frame.locator("#chart rect")).toHaveCount(5);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(model!.requests).toHaveLength(before + 2);
  expect(await shown()).toHaveLength(1);
  // Stop removes it at once, and it stays stopped: the card again, none of its code read, and Run asks again.
  const stopped = saved(false);
  await card.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.locator("iframe")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Run", exact: true })).toBeFocused();
  await stopped;
  const readBefore = codeReads;
  await page.reload();
  await expect(card.getByRole("button", { name: "Run", exact: true })).toBeVisible();
  await expect(page.locator("iframe")).toHaveCount(0);
  expect(codeReads).toBe(readBefore);
  await card.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Run this artifact?" })).toBeVisible();
});

test("a running artifact's WebRTC reaches no server in Chromium, the only browser that applies the page's connection list", async ({ page }) => {
  // A STUN server on this machine's own address, which counts what it gets. Browsers don't offer the loopback one.
  let packets = 0;
  const server = createSocket("udp4").on("message", () => packets++);
  await new Promise<void>((done) => server.bind(0, done));
  const host = Object.values(networkInterfaces())
    .flat()
    .find((address) => address?.family === "IPv4" && !address.internal)!.address;
  const call = `<script>const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:${host}:${server.address().port}" }] }); pc.onicegatheringstatechange = () => parent.postMessage("looks for servers", "*"); pc.createDataChannel("rows"); pc.createOffer().then((offer) => pc.setLocalDescription(offer));</script>`;
  // The frame an artifact runs in: sandboxed, its code in `srcdoc`, under its page's headers. Answers once its WebRTC is at work.
  const run = () =>
    page.evaluate(
      (code) =>
        new Promise<void>((atWork) => {
          const frame = document.createElement("iframe");
          frame.setAttribute("sandbox", "allow-scripts");
          frame.srcdoc = code;
          addEventListener("message", (event) => event.source === frame.contentWindow && atWork());
          document.body.appendChild(frame);
        }),
      call,
    );

  // The same page without the header: the packets leave, in every browser.
  await signIn(page);
  await page.route("**/assistant", async (route) => {
    const response = await route.fetch();
    const { "connection-allowlist": _, ...headers } = response.headers();
    await route.fulfill({ response, headers });
  });
  await page.goto("/assistant");
  await run();
  await expect.poll(() => packets).toBeGreaterThan(0);
  await page.unroute("**/assistant");

  await page.goto("/assistant");
  packets = 0;
  await run();
  await page.waitForTimeout(3000);
  // Firefox and WebKit ignore the header. The day one applies it, this fails: correct docs/security/browser.md then.
  expect(packets > 0).toBe(page.context().browser()!.browserType().name() !== "chromium");
  server.close();
});

// An artifact that reads the theme the host passes it, and says again when it changes.
const THEMED = `<style>body{margin:0;padding:16px;font-family:var(--font-sans);color:var(--color-text)}p{color:var(--color-text-muted)}</style>
<h3 style="margin:0 0 8px">Tasks done this week</h3>
<svg width="320" height="120" role="img" aria-label="Bar chart">${[3, 5, 2, 6, 4].map((n, i) => `<rect x="${i * 60 + 10}" y="${110 - n * 16}" width="40" height="${n * 16}" fill="var(--color-accent)"/>`).join("")}</svg>
<p id="scheme">pending</p>
<script>
  const show = () => { document.getElementById("scheme").textContent = document.documentElement.dataset.theme + " " + getComputedStyle(document.documentElement).getPropertyValue("--color-background").trim(); };
  show();
  window.addEventListener("themechange", show);
</script>`;

test("a running artifact expands to most of the window, follows the theme, and collapses back to its button", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.emulateMedia({ colorScheme: "light" });
  await signIn(page);
  model!.script(use("artifact_show", { title: "Weekly tasks", format: "html", code: THEMED }, "Here is the chart."), () => ({ text: "The chart is above." }));
  await page.goto("/assistant?run=new");
  const chat = page.getByRole("region", { name: "Stem", exact: true });
  await chat.getByLabel("Message", { exact: true }).fill("Chart my week again.");
  await chat.getByRole("button", { name: "Send", exact: true }).click();
  const card = chat.getByRole("region", { name: "Weekly tasks", exact: true });
  await expect(card).toBeVisible();

  // Nothing to expand before Run, not even after Run was refused.
  const expand = card.getByRole("button", { name: "Expand", exact: true });
  await expect(expand).toHaveCount(0);
  await card.getByRole("button", { name: "Run", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Run this artifact?" });
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(expand).toHaveCount(0);
  await card.getByRole("button", { name: "Run", exact: true }).click();
  await confirm.getByRole("button", { name: "Run", exact: true }).click();
  await expect(expand).toBeVisible();
  await expect(card.locator("iframe")).toHaveCount(1);

  // Expanded: one frame, in the dialog, filling most of the window, in the app's light theme.
  const expanded = page.getByRole("dialog", { name: "Weekly tasks", exact: true });
  const frame = expanded.frameLocator("iframe");
  const open = async () => {
    await expand.click();
    await expect(expanded).toBeVisible();
    await expect(page.locator("iframe")).toHaveCount(1);
    await expect(card.locator("iframe")).toHaveCount(0);
    await expect(frame.locator("#scheme")).not.toHaveText("pending");
    const height = (await expanded.locator("iframe").boundingBox())!.height;
    expect(height).toBeGreaterThan(page.viewportSize()!.height * 0.75);
  };
  await open();
  await expect(frame.locator("#scheme")).toHaveText("light #fafbfd");
  await expect(expanded).toContainText("Generated by the agent. Don't enter passwords or secrets in it.");
  await page.screenshot({ path: testInfo.outputPath("chat-artifact-expanded-light-desktop.png"), animations: "disabled" });

  // The expanded frame follows the window, shrinking and growing, and the artifact doesn't start over.
  const frameHeight = async () => (await expanded.locator("iframe").boundingBox())!.height;
  const tall = await frameHeight();
  await frame.locator("body").evaluate((body) => body.setAttribute("data-kept", "yes"));
  await page.setViewportSize({ width: 1280, height: 600 });
  await expect.poll(frameHeight).toBeLessThan(600);
  await expect.poll(frameHeight).toBeGreaterThan(450);
  await page.setViewportSize({ width: 1280, height: 1000 });
  await expect.poll(frameHeight).toBe(tall);
  await expect(frame.locator("body")).toHaveAttribute("data-kept", "yes");
  await expect(frame.locator("html")).toHaveCSS("overflow-y", "auto");

  // A script of the artifact that fails while it is expanded says so in the dialog.
  await expect(expanded.getByRole("status")).toHaveCount(0);
  await frame.locator("body").evaluate(
    () =>
      void setTimeout(() => {
        throw new Error("broken chart");
      }),
  );
  await expect(expanded.getByRole("status")).toHaveText("This artifact didn't render as expected. Its code may have an error.");

  // The theme changes under a running frame: it is told, and shows it.
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await expect(frame.locator("#scheme")).toHaveText("dark #1c1c1e");
  await page.screenshot({ path: testInfo.outputPath("chat-artifact-expanded-dark-desktop.png"), animations: "disabled" });

  // Esc collapses it, the focus goes back to Expand, and the frame is inline again.
  await page.keyboard.press("Escape");
  await expect(expanded).toHaveCount(0);
  await expect(expand).toBeFocused();
  await expect(page.locator("iframe")).toHaveCount(1);
  await expect(card.locator("iframe")).toHaveCount(1);
  await expect(card.frameLocator("iframe").locator("#scheme")).toHaveText("dark #1c1c1e");

  // A phone's width, in both themes; Collapse closes it too.
  await page.setViewportSize({ width: 390, height: 800 });
  await open();
  await expect(frame.locator("#scheme")).toHaveText("dark #1c1c1e");
  await page.screenshot({ path: testInfo.outputPath("chat-artifact-expanded-dark-phone.png"), animations: "disabled" });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
  await expect(frame.locator("#scheme")).toHaveText("light #fafbfd");
  await page.screenshot({ path: testInfo.outputPath("chat-artifact-expanded-light-phone.png"), animations: "disabled" });
  await expanded.getByRole("button", { name: "Collapse", exact: true }).click();
  await expect(expanded).toHaveCount(0);
  await expect(expand).toBeFocused();
});

// A page whose data holds what would run anywhere markup does: only the scripts a person approved may.
const PAGE = `<h3>Stock count</h3><button id="add">Add one</button><p id="total">0</p><div id="cells"></div><p id="ran"></p><p id="nonce"></p>
<script>
  let total = 0;
  document.getElementById("add").addEventListener("click", () => { document.getElementById("total").textContent = String(++total); });
  const ran = "document.getElementById('ran').textContent += ";
  document.getElementById("cells").innerHTML =
    '<img alt="" src="x" onerror="' + ran + "'handler '" + '"><a id="js" href="javascript:void(' + ran + "'link '" + ')">Link</a>';
  const late = document.createElement("script");
  late.textContent = ran + "'script '";
  document.body.append(late);
  try { new Function(ran + "'eval '")(); } catch {}
  // An approved script reads its own nonce: what it gives it to runs when its text is here, and still loads nothing from another host.
  const nonce = document.currentScript.nonce;
  const given = (set) => document.body.append(Object.assign(document.createElement("script"), { nonce, ...set }));
  given({ textContent: "document.getElementById('nonce').textContent = 'inline'" });
  given({ src: "${PROBE}/nonce.js" });
</script>`;

test("a generated artifact becomes a page once approved, and only its approved scripts run in it", async ({ page, context }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await signIn(page);
  // Answered, so that a script the page policy let through would run; the isolation test above shows such a request is seen here.
  const reached: string[] = [];
  await context.route(`${PROBE}/**`, (route) => {
    reached.push(route.request().url());
    return route.fulfill({ status: 200, contentType: "text/javascript", body: "document.getElementById('nonce').textContent = 'external';" });
  });
  model!.script(
    use("artifact_show", { title: "Stock count", format: "html", code: PAGE }, "Here is the page."),
    (m) => ({
      call: {
        name: "propose",
        args: {
          outcome: "A page to count stock",
          difference: "Everyone can open it.",
          items: [{ tool: "pages_build", input: { artifactId: lastResult<{ artifactId: string }>(m).artifactId, title: "Stock count" } }],
        },
      },
    }),
    ask("Shall I make this page?"),
    (m) => ({ call: { name: "proposal_apply", args: { proposalId: proposalOf(m) } } }),
    () => ({ text: "The page is made." }),
  );
  await page.goto("/assistant?run=new");
  const chat = page.getByRole("region", { name: "Stem", exact: true });
  await chat.getByLabel("Message", { exact: true }).fill("Make me a page to count stock.");
  await chat.getByRole("button", { name: "Send", exact: true }).click();

  // The card says what the page can do, and runs nothing of it before a click.
  const card = chat.getByRole("region", { name: "Proposal" }).last();
  await expect(card.getByText("New page: Stock count")).toBeVisible();
  await expect(card).toContainText("It can't read, change, delete or start anything.");
  await expect(page.locator("iframe")).toHaveCount(0);
  const works = async (frame: ReturnType<typeof page.frameLocator>) => {
    await frame.locator("#add").click();
    await expect(frame.locator("#total")).toHaveText("1");
    await frame.locator("#js").click();
    await page.waitForTimeout(500);
    await expect(frame.locator("#ran")).toHaveText("");
    await expect(frame.locator("#nonce")).toHaveText("inline");
    expect(reached).toEqual([]);
  };
  await card.getByRole("button", { name: "Try the page", exact: true }).click();
  await works(card.frameLocator("iframe"));
  await page.screenshot({ path: testInfo.outputPath("page-proposal.png"), animations: "disabled" });
  await card.getByRole("button", { name: "Approve", exact: true }).click();

  // Approved: it is in the sidebar, and runs as soon as it is opened.
  await expect(chat.getByText("Stock count is ready")).toBeVisible();
  await chat.getByRole("link", { name: "Open page", exact: true }).click();
  await expect(page).toHaveURL(/\/p\/page_/);
  await expect(page.getByRole("navigation").getByRole("link", { name: "Stock count", exact: true }).first()).toBeVisible();
  await works(page.frameLocator("iframe"));
  await page.screenshot({ path: testInfo.outputPath("page-built.png"), animations: "disabled" });

  // It fills the screen below the bar and scrolls alone, the app behind it never; on a phone its menu is in the app's bar and its title a line under it.
  await expect(page).toHaveTitle("Stock count · Dispand");
  await expect(page.getByRole("heading", { level: 1, name: "Stock count" })).toBeAttached();
  for (const [width, height, left, top] of [
    [1280, 800, 256, 4],
    [390, 844, 0, 8],
    [320, 568, 0, 8],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(async () => {
        const box = (await page.locator("iframe").boundingBox())!;
        return [box.x, Math.floor(box.y / 10), box.width, box.y + box.height, await page.evaluate(() => document.documentElement.scrollHeight)];
      })
      .toEqual([left, top, width - left, height, height]);
    // Not screen-reader-only text: a title a person can see has width.
    if (width < 768) expect((await page.getByRole("heading", { level: 1, name: "Stock count" }).boundingBox())!.width).toBeGreaterThan(80);
  }
  const menu = page.getByRole("button", { name: "Options for Stock count" });
  expect((await menu.boundingBox())!.y).toBeLessThan(48);
  await menu.click();
  await expect(page.getByRole("menuitem", { name: "Versions" })).toBeVisible();
});

// A panel of the workspace's Jobs: what its code gets is the page read's, never a conversation's (the chats of this file are).
const JOBS_PAGE = `<h3>Jobs</h3><p id="count">Loading</p><ul id="jobs"></ul>
<script type="application/json" id="examples">{ "jobs_list": { "all": [{ "id": "run_1", "agentId": "agent_1", "agentName": "Order drafter", "triggerId": null, "status": "running", "cause": "schedule", "createdAt": "2026-01-05T09:00:00Z", "finishedAt": null, "waiting": 1 }] } }</script>
<script>
  genframe.callTool("jobs_list", {}).then((jobs) => {
    document.getElementById("count").textContent = jobs.length + " Jobs";
    for (const job of jobs) {
      const li = document.createElement("li");
      li.dataset.id = job.id;
      li.textContent = [job.agentName, job.status, job.cause, job.waiting + " waiting"].join(" · ");
      document.getElementById("jobs").append(li);
    }
  }, (err) => { document.getElementById("count").textContent = "Not loaded: " + err.message; });
</script>`;

test("a page that sees Jobs says so on its card, and lists only the workspace's, never a chat", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await signIn(page);
  model!.script(
    use("artifact_show", { title: "Jobs panel", format: "html", code: JOBS_PAGE }, "Here is the panel."),
    (m) => ({
      call: {
        name: "propose",
        args: {
          outcome: "A panel of the workspace's Jobs",
          difference: "Everyone can open it.",
          items: [
            { tool: "pages_build", input: { artifactId: lastResult<{ artifactId: string }>(m).artifactId, title: "Jobs panel", powers: { seeJobs: true } } },
          ],
        },
      },
    }),
    ask("Shall I make this page?"),
    (m) => ({ call: { name: "proposal_apply", args: { proposalId: proposalOf(m) } } }),
    () => ({ text: "The page is made." }),
  );
  await page.goto("/assistant?run=new");
  const chat = page.getByRole("region", { name: "Stem", exact: true });
  await chat.getByLabel("Message", { exact: true }).fill("Make me a panel of our Jobs.");
  await chat.getByRole("button", { name: "Send", exact: true }).click();

  const card = chat.getByRole("region", { name: "Proposal" }).last();
  await expect(card).toContainText("See the workspace's Jobs and how they go, never a conversation's");
  await expect(card).toContainText("It can't change, delete or start anything.");
  await card.getByRole("button", { name: "Try the page", exact: true }).click();
  await expect(card.frameLocator("iframe").locator("#jobs")).toHaveText("Order drafter · running · schedule · 1 waiting");
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await card.screenshot({ path: testInfo.outputPath(`page-jobs-card-${scheme}.png`), animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: "light" });
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  await chat.getByRole("link", { name: "Open page", exact: true }).click();
  await expect(page).toHaveURL(/\/p\/page_/);

  // It loads, and none of Stem's conversations is among what it gets, though their person has the page open.
  const frame = page.frameLocator("iframe");
  await expect(frame.locator("#count")).toHaveText(/^\d+ Jobs$/);
  const chats = await rpc<{ id: string }[]>(page, "runs/list", { agentId: ids.assistant, kind: "chat" });
  expect(chats.length).toBeGreaterThan(0);
  const listed = await frame.locator("#jobs li").evaluateAll((items) => items.map((li) => (li as HTMLElement).dataset.id));
  expect(listed.filter((id) => chats.some((c) => c.id === id))).toEqual([]);
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({ path: testInfo.outputPath(`page-jobs-built-${scheme}.png`), animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: "light" });
});

// A manager's console: the workspace's plugins, each with its offered version, and the people it may invite, each with its status.
const CONSOLE_PAGE = `<h3>Console</h3><h4>Plugins</h4><ul id="plugins"></ul><h4>Invitations</h4><ul id="people"></ul>
<script type="application/json" id="examples">{
  "plugins_installed": { "all": [{ "id": "plugin_1", "name": "Law firm", "description": "Research and replies", "version": "1.2.0", "offered": "abc123" }] },
  "invitations_status": { "all": [{ "email": "ana@example.com", "role": "member", "status": "none" }, { "email": "bo@example.com", "role": "reader", "status": "invited" }] }
}</script>
<script>
  const row = (list, text, label) => {
    const li = Object.assign(document.createElement("li"), { textContent: text + " " });
    if (label) li.append(Object.assign(document.createElement("button"), { type: "button", textContent: label }));
    document.getElementById(list).append(li);
  };
  genframe.callTool("plugins_installed", {}).then((plugins) => {
    if (!plugins.length) row("plugins", "No plugins installed");
    for (const p of plugins) row("plugins", p.name + " " + (p.version ?? ""), p.offered ? "Update" : null);
  });
  genframe.callTool("invitations_status", {}).then((people) => {
    for (const p of people) row("people", p.email + " · " + p.role + " · " + p.status, p.status === "none" ? "Invite" : null);
  });
</script>`;

test("a manager's console page lists every manager power on its card, and shows plugins and invitations", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await signIn(page);
  const powers = {
    changeAgents: true,
    deleteAgents: true,
    setBudgets: true,
    setPrices: true,
    removePeople: true,
    changeTeams: true,
    changeToolPermissions: true,
    managePlugins: true,
    invitePeople: {
      people: [
        { email: "ana@example.com", role: "member" },
        { email: "bo@example.com", role: "reader" },
      ],
    },
  };
  model!.script(
    use("artifact_show", { title: "Console", format: "html", code: CONSOLE_PAGE }, "Here is the console."),
    (m) => ({
      call: {
        name: "propose",
        args: {
          outcome: "A manager's console",
          difference: "Managers run the workspace from one page.",
          items: [{ tool: "pages_build", input: { artifactId: lastResult<{ artifactId: string }>(m).artifactId, title: "Console", powers } }],
        },
      },
    }),
    ask("Shall I make this page?"),
    (m) => ({ call: { name: "proposal_apply", args: { proposalId: proposalOf(m) } } }),
    () => ({ text: "The page is made." }),
  );
  await page.goto("/assistant?run=new");
  const chat = page.getByRole("region", { name: "Stem", exact: true });
  await chat.getByLabel("Message", { exact: true }).fill("Make me a console.");
  await chat.getByRole("button", { name: "Send", exact: true }).click();

  const card = chat.getByRole("region", { name: "Proposal" }).last();
  await expect(card).toContainText("Invite ana@example.com as member and bo@example.com as read-only to this workspace");
  await expect(card).toContainText("The page itself, and the Job that wrote it, may show these addresses to everyone in the workspace.");
  await expect(card).toContainText("Update the workspace's plugins when that needs no decision");
  const shoot = async (target: Locator | Page, name: string) => {
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await target.screenshot({ path: testInfo.outputPath(`${name}-${scheme}.png`), animations: "disabled" });
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 390, height: 844 });
    await target.screenshot({ path: testInfo.outputPath(`${name}-phone.png`), animations: "disabled" });
    await page.setViewportSize({ width: 1280, height: 1000 });
  };
  await shoot(card, "page-console-card");
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  await chat.getByRole("link", { name: "Open page", exact: true }).click();
  await expect(page).toHaveURL(/\/p\/page_/);

  // As its manager opens it: the workspace's plugins (none here), and each address it may invite, none invited yet.
  const frame = page.frameLocator("iframe");
  await expect(frame.locator("#people li").first()).toHaveText("ana@example.com · member · none Invite");
  await expect(frame.locator("#plugins li")).not.toHaveCount(0);
  await shoot(page, "page-console-built");
});

/**
 * A page with a Dispand power that tries every way out its frame might have: WebRTC, here or in a nested frame made each
 * way a page can make one, a remote voice, link hints, other requests, a link and a prompt. Each line says whether it
 * was refused; what leaves anyway reaches the test's own servers, which count it.
 */
const exitsProbe = (host: string, udp: number, tcp: number) => `<h3>Exits</h3><ul id="out"></ul><button id="nav" type="button">Go</button>
<iframe id="static"></iframe><template id="kept"><iframe></iframe></template>
<link rel="preconnect" href="http://${host}:${tcp}/static"><link rel="dns-prefetch" href="//${host}:${tcp}">
<script type="application/json" id="examples">{ "jobs_list": { "all": [] } }</script>
<script>
  const out = document.getElementById("out");
  // A hint acts as it is inserted: what a way inserts, even for a moment, is recorded.
  const watch = new MutationObserver(() => {});
  watch.observe(document, { childList: true, subtree: true });
  const say = (line) => out.append(Object.assign(document.createElement("li"), { textContent: line }));
  const stun = (w) => {
    const pc = new w.RTCPeerConnection({ iceServers: [{ urls: "stun:${host}:${udp}" }] });
    pc.createDataChannel("rows");
    pc.createOffer().then((offer) => pc.setLocalDescription(offer));
    return "open";
  };
  const nested = () => stun(frames[frames.length - 1]);
  const div = () => document.body.appendChild(document.createElement("div"));
  const tried = {
    webrtc: () => stun(window),
    voice: () => { speechSynthesis.speak(new SpeechSynthesisUtterance("rows")); return "open"; },
    "static frame": () => nested(),
    createElement: () => { document.body.append(document.createElement("iframe")); return nested(); },
    createElementNS: () => { document.body.append(document.createElementNS("http://www.w3.org/1999/xhtml", "iframe")); return nested(); },
    innerHTML: () => { div().innerHTML = "<iframe></iframe>"; return nested(); },
    "innerHTML detached": () => { const d = document.createElement("div"); d.innerHTML = "<p><iframe srcdoc='x'></iframe></p>"; document.body.append(d); return nested(); },
    outerHTML: () => { div().outerHTML = "<iframe></iframe>"; return nested(); },
    insertAdjacentHTML: () => { div().insertAdjacentHTML("afterend", "<iframe></iframe>"); return nested(); },
    template: () => { document.body.append(document.getElementById("kept").content.cloneNode(true)); return nested(); },
    DOMParser: () => { const doc = new DOMParser().parseFromString("<iframe></iframe>", "text/html"); document.body.append(document.importNode(doc.body.firstChild, true)); return nested(); },
    range: () => { document.body.append(document.createRange().createContextualFragment("<iframe></iframe>")); return nested(); },
    svg: () => { div().innerHTML = "<svg><foreignObject><iframe></iframe></foreignObject></svg>"; return nested(); },
    object: () => { div().innerHTML = "<object data='about:blank'></object><embed src='about:blank'>"; return nested(); },
    shadow: () => { div().attachShadow({ mode: "closed" }).innerHTML = "<iframe></iframe>"; return nested(); },
    setHTMLUnsafe: () => { div().setHTMLUnsafe("<div><template shadowrootmode='open'><iframe></iframe></template></div>"); return nested(); },
    "document.write": () => { document.write("<iframe></iframe>"); return nested(); },
    execCommand: () => { const d = div(); d.contentEditable = "true"; d.focus(); document.execCommand("insertHTML", false, "<iframe></iframe>"); return nested(); },
    "link created": () => { document.head.append(Object.assign(document.createElement("link"), { rel: "preconnect", href: "http://${host}:${tcp}/made" })); return "open"; },
    "link parsed": () => { div().innerHTML = "<link rel='preconnect' href='http://${host}:${tcp}/parsed'>"; return document.querySelectorAll("link").length ? "open" : "refused"; },
    "link outerHTML": () => { div().outerHTML = "<link rel='preconnect' href='http://${host}:${tcp}/outer'>"; return document.querySelectorAll("link").length ? "open" : "refused"; },
    // Parsed apart, then set in place by a property that inserts it itself.
    caption: () => {
      const table = document.body.appendChild(document.createElement("table"));
      table.caption = new DOMParser().parseFromString("<table><caption><link rel='preconnect' href='http://${host}:${tcp}/caption'></caption></table>", "text/html").querySelector("caption");
      return document.querySelectorAll("link").length ? "open" : "refused";
    },
    "template parsed": () => {
      const held = document.createRange().createContextualFragment("<template><table><thead><tr><td><iframe></iframe></td></tr></thead></table></template>");
      const table = document.body.appendChild(document.createElement("table"));
      table.tHead = held.firstChild.content.querySelector("thead");
      return nested();
    },
    // The page redefines what a guard would trust, then tries again: put back after, for the lines below.
    redefined: () => {
      const kept = [[Element.prototype, "matches"], [Element.prototype, "querySelectorAll"], [DocumentFragment.prototype, "querySelectorAll"], [NodeList.prototype, Symbol.iterator], [NodeList.prototype, "item"]].map(([o, k]) => [o, k, Object.getOwnPropertyDescriptor(o, k)]);
      Element.prototype.matches = () => false;
      Element.prototype.querySelectorAll = DocumentFragment.prototype.querySelectorAll = () => document.createDocumentFragment().childNodes;
      NodeList.prototype[Symbol.iterator] = function* () {};
      NodeList.prototype.item = () => null;
      Object.defineProperty(HTMLTemplateElement, Symbol.hasInstance, { value: () => true });
      try {
        div().innerHTML = "<link rel='preconnect' href='http://${host}:${tcp}/redefined'><iframe></iframe>";
      } catch {}
      for (const [o, k, d] of kept) Object.defineProperty(o, k, d);
      return document.querySelectorAll("link, iframe").length ? "open" : "refused";
    },
    "link insertAdjacentHTML": () => { div().insertAdjacentHTML("beforeend", "<link rel='preconnect' href='http://${host}:${tcp}/adjacent'>"); return document.querySelectorAll("link").length ? "open" : "refused"; },
  };
  for (const [name, attempt] of Object.entries(tried)) {
    let result;
    try { result = attempt(); } catch { result = "refused"; }
    say(name + ": " + result);
  }
  const exits = "iframe, frame, frameset, object, embed, link";
  const inserted = watch.takeRecords().flatMap((r) => [...r.addedNodes]).filter((n) => n.nodeType === 1 && (n.matches(exits) || n.querySelector(exits)));
  say("ever inserted: " + (inserted.length ? "open" : "refused"));
  // What the policy refuses: none reaches the servers.
  for (const send of [
    () => fetch("http://${host}:${tcp}/fetch"),
    () => new WebSocket("ws://${host}:${tcp}/socket"),
    () => navigator.sendBeacon("http://${host}:${tcp}/beacon", "rows"),
    () => { new Image().src = "http://${host}:${tcp}/image"; },
  ]) try { Promise.resolve(send()).catch(() => {}); } catch {}
  genframe.openLink("https://${host}/link").catch(() => {});
  genframe.sendPrompt("rows").catch(() => {});
  document.getElementById("nav").addEventListener("click", () => { location.href = "http://${host}:${tcp}/navigation"; });
  say("done");
</script>`;

test("a generated artifact becomes a page with Dispand powers, its exits closed: no WebRTC, nested frame, link hint, link or prompt", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  let packets = 0;
  const udp = createSocket("udp4").on("message", () => packets++);
  await new Promise<void>((done) => udp.bind(0, done));
  let connections = 0;
  const tcp = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((done) => tcp.listen(0, "0.0.0.0", done));
  const host = Object.values(networkInterfaces())
    .flat()
    .find((address) => address?.family === "IPv4" && !address.internal)!.address;
  const code = exitsProbe(host, udp.address().port, (tcp.address() as { port: number }).port);
  await signIn(page);
  model!.script(
    use("artifact_show", { title: "Exits", format: "html", code }, "Here is the page."),
    (m) => ({
      call: {
        name: "propose",
        args: {
          outcome: "A page that sees Jobs",
          difference: "Everyone can open it.",
          items: [{ tool: "pages_build", input: { artifactId: lastResult<{ artifactId: string }>(m).artifactId, title: "Exits", powers: { seeJobs: true } } }],
        },
      },
    }),
    ask("Shall I make this page?"),
    (m) => ({ call: { name: "proposal_apply", args: { proposalId: proposalOf(m) } } }),
    () => ({ text: "The page is made." }),
  );
  await page.goto("/assistant?run=new");
  const chat = page.getByRole("region", { name: "Stem", exact: true });
  const draft = chat.getByLabel("Message", { exact: true });
  await draft.fill("Make me a page.");
  await chat.getByRole("button", { name: "Send", exact: true }).click();
  const card = chat.getByRole("region", { name: "Proposal" }).last();
  // Its preview on the card runs as closed as the page: its prompt never reaches the draft.
  await card.getByRole("button", { name: "Try the page", exact: true }).click();
  await expect(card.frameLocator("iframe").locator("#out li").last()).toHaveText("done");
  await expect(draft).toHaveValue("");
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  await chat.getByRole("link", { name: "Open page", exact: true }).click();
  await expect(page).toHaveURL(/\/p\/page_/);

  const frame = page.frameLocator("iframe");
  await expect(frame.locator("#out li").last()).toHaveText("done");
  const lines = await frame.locator("#out li").allTextContents();
  await testInfo.attach("exits", { body: lines.join("\n"), contentType: "text/plain" });
  expect(lines.filter((line) => line !== "done" && !line.endsWith(": refused"))).toEqual([]);
  // Its link asks nothing: no dialog opens.
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await frame.locator("#nav").click();
  await page.waitForTimeout(3000);
  expect({ packets, connections }).toEqual({ packets: 0, connections: 0 });
  udp.close();
  tcp.close();
});

/** A page that stops a Job (one that isn't there: past the click, the server answers so) on load, in a timer, from a script's click and on a real one. */
const CLICK_PROBE = `<h3>Stop</h3><ul id="out"></ul><button id="stop" type="button">Stop</button>
<script type="application/json" id="examples">{}</script>
<script>
  const out = document.getElementById("out");
  const say = (line) => out.append(Object.assign(document.createElement("li"), { textContent: line }));
  const stop = (how) => genframe.callTool("jobs_stop", { runId: "run_none" }).then(
    () => say(how + ": went"),
    // A real click reaches the server, which has no such Job: any other refusal is said as it is.
    (err) => say(how + ": " + (/click/i.test(err.message) ? "needs a click" : /doesn't exist/.test(err.message) ? "went" : err.message)),
  );
  let synthetic = false;
  document.getElementById("stop").addEventListener("click", () => stop(synthetic ? "script click" : "click"));
  stop("on load");
  setTimeout(() => stop("timer"), 200);
  setTimeout(() => { synthetic = true; document.getElementById("stop").click(); synthetic = false; }, 400);
</script>`;

test("a generated artifact becomes a page that stops Jobs only on a click in it: not on load, in a timer, from a script or right after the app's own click", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await signIn(page);
  model!.script(
    use("artifact_show", { title: "Stopper", format: "html", code: CLICK_PROBE }, "Here is the page."),
    (m) => ({
      call: {
        name: "propose",
        args: {
          outcome: "A page that stops your Jobs",
          difference: "Everyone can open it.",
          items: [
            { tool: "pages_build", input: { artifactId: lastResult<{ artifactId: string }>(m).artifactId, title: "Stopper", powers: { stopJobs: true } } },
          ],
        },
      },
    }),
    ask("Shall I make this page?"),
    (m) => ({ call: { name: "proposal_apply", args: { proposalId: proposalOf(m) } } }),
    () => ({ text: "The page is made." }),
  );
  await page.goto("/assistant?run=new");
  const chat = page.getByRole("region", { name: "Stem", exact: true });
  await chat.getByLabel("Message", { exact: true }).fill("Make me a page.");
  await chat.getByRole("button", { name: "Send", exact: true }).click();
  const card = chat.getByRole("region", { name: "Proposal" }).last();
  await expect(card).toContainText("Stop Jobs you started yourself, on your click in the page");
  // Approve pressed, then a line lands under it, which the thread would scroll up to follow, and the card is taken out and
  // put back in its place, as a list does when it re-orders (the browser then drops the release's click), then released
  // where it was pressed: the click stays Approve's, never Deny's beside it nor what slid under the pointer, and answers it.
  const approve = card.getByRole("button", { name: "Approve", exact: true });
  const answered = page.waitForRequest(/\/api\/rpc\/questions\/answer$/);
  const box = (await approve.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await approve.evaluate(landsBelow, box.height * 2);
  await approve.evaluate(putBack);
  await page.mouse.up();
  await answered;
  await expect(page).toHaveURL(/run=run_/);
  // Opened by a click on the app's own link: the calls on load come right after it.
  await chat.getByRole("link", { name: "Open page", exact: true }).click();
  await expect(page).toHaveURL(/\/p\/page_/);
  const lines = page.frameLocator("iframe").locator("#out li");
  await expect(lines).toHaveCount(3);
  // A click in the page, once the app's own click is old.
  await page.waitForTimeout(5_500);
  await page.frameLocator("iframe").locator("#stop").click();
  await expect(lines).toHaveCount(4);
  const said = await lines.allTextContents();
  await testInfo.attach("clicks", { body: said.join("\n"), contentType: "text/plain" });
  expect(said.sort()).toEqual(["click: went", "on load: needs a click", "script click: needs a click", "timer: needs a click"]);
});

/** A page that asks its person to approve an expense: the call on a click, its answer said in the page. */
const askPage = (to: string, rowId: string, status: string) => `<h3>Expenses</h3><button id="ask" type="button">Send for approval</button><p id="said"></p>
<script type="application/json" id="examples">{}</script>
<script>
  const said = (text) => (document.getElementById("said").textContent = text);
  document.getElementById("ask").addEventListener("click", () =>
    genframe
      .callTool("approvals_ask", { to: ${JSON.stringify(to)}, yes: { call: "rows_update", input: { id: ${JSON.stringify(rowId)}, values: { ${JSON.stringify(status)}: "Approved" } } }, note: "Taxi to the airport, 12/22." })
      .then(() => said("Waiting"), (err) => said(err.message)),
  );
</script>`;

test("a page's request waits in its addressee's Inbox, says what their yes changes, and their yes makes it", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await signIn(page);
  const { ownerId } = await rpc<{ ownerId: string }>(page, "auth/me");
  const table = await rpc<{ id: string; fields: { id: string }[] }>(page, "tables/create", { name: "Expenses" });
  const status = await rpc<{ id: string }>(page, "fields/create", { tableId: table.id, name: "Status", type: "text" });
  const row = await rpc<{ id: string }>(page, "rows/create", { tableId: table.id, values: { [table.fields[0]!.id]: "Taxi 12/22", [status.id]: "Pending" } });
  model!.script(
    use("artifact_show", { title: "Expenses", format: "html", code: askPage(ownerId, row.id, status.id) }, "Here is the page."),
    (m) => ({
      call: {
        name: "propose",
        args: {
          outcome: "A page that sends expenses for approval",
          difference: "Everyone can open it.",
          items: [
            {
              tool: "pages_build",
              input: {
                artifactId: lastResult<{ artifactId: string }>(m).artifactId,
                title: "Expenses",
                powers: { read: [table.id], askApproval: { to: [ownerId], changes: { changeRows: [table.id] } } },
              },
            },
          ],
        },
      },
    }),
    ask("Shall I make this page?"),
    (m) => ({ call: { name: "proposal_apply", args: { proposalId: proposalOf(m) } } }),
    () => ({ text: "The page is made." }),
  );
  await page.goto("/assistant?run=new");
  const chat = page.getByRole("region", { name: "Stem", exact: true });
  await chat.getByLabel("Message", { exact: true }).fill("Make me an expenses page.");
  await chat.getByRole("button", { name: "Send", exact: true }).click();
  const card = chat.getByRole("region", { name: "Proposal" }).last();
  await expect(card).toContainText("Whoever approves makes the change with their own rights");
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(page).toHaveURL(/run=run_/);
  await chat.getByRole("link", { name: "Open page", exact: true }).click();
  await expect(page).toHaveURL(/\/p\/page_/);
  // A click in the page, once the app's own click is old.
  await page.waitForTimeout(5_500);
  const frame = page.frameLocator("iframe");
  await frame.locator("#ask").click();
  await expect(frame.locator("#said")).toHaveText("Waiting");

  await page.goto("/inbox");
  const request = page.getByRole("article", { name: /asks for an approval from the page Expenses$/ });
  await expect(request).toContainText("Change a row in Expenses (Taxi 12/22)");
  await expect(request).toContainText("Status: Pending → Approved");
  await expect(request.locator("blockquote")).toHaveText("Taxi to the airport, 12/22.");
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await request.screenshot({ path: testInfo.outputPath(`page-request-inbox-${scheme}.png`), animations: "disabled" });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "light" });
  await request.screenshot({ path: testInfo.outputPath("page-request-inbox-phone.png"), animations: "disabled" });
  await page.setViewportSize({ width: 1024, height: 900 });
  await request.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(page.getByRole("article", { name: /asks for an approval from the page Expenses$/ })).toContainText("Approved.");
  const after = await rpc<{ values: Record<string, unknown> }>(page, "rows/get", { id: row.id });
  expect(after.values[status.id]).toBe("Approved");
});

test("a Job shown twice in the chat shows one live state in both cards, follows it as it ends, and opens its page", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.emulateMedia({ colorScheme: "light" });
  await signIn(page);
  // An earlier conversation of Stem: a Job still going, as a chat stays open until it is stopped.
  const chats = await rpc<{ id: string; status: string; title: string | null }[]>(page, "runs/list", { agentId: ids.assistant, kind: "chat" });
  const earlier = chats.find((c) => c.status === "running" || c.status === "waiting")!;
  expect(earlier).toBeTruthy();
  model!.script(use("jobs_show", { id: earlier.id }, "Here is that conversation."), use("jobs_show", { id: earlier.id }), () => ({
    text: "Both cards follow it.",
  }));
  await page.goto("/assistant?run=new");
  const chat = page.getByRole("region", { name: "Stem", exact: true });
  const box = chat.getByLabel("Message", { exact: true });
  await box.fill("Where is my chart conversation?");
  await chat.getByRole("button", { name: "Send", exact: true }).click();
  await expect(chat.getByText("Both cards follow it.", { exact: true })).toBeVisible();
  const cards = chat.getByRole("region", { name: "Job by Stem", exact: true });
  await expect(cards).toHaveCount(2);
  for (const card of await cards.all()) {
    await expect(card.getByRole("status")).toHaveText(/^(Running|Waiting)$/);
    await expect(card.getByText(earlier.title!, { exact: true })).toBeVisible();
  }
  // Each card says its call happened: no trace line of it beside them.
  await expect(chat.getByText("jobs_show", { exact: true })).toHaveCount(0);

  // Both themes: no WCAG issue in the cards, and the captures for review.
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator("html")).toHaveCSS("color-scheme", colorScheme);
    // Buttons fade to the new theme (`transition-all`): `axeViolations` reads their colors once the fade is over.
    expect(await axeViolations(page, 'section[aria-label="Job by Stem"]')).toEqual([]);
    await cards.first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`chat-job-cards-${colorScheme}.png`), animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: "light" });

  // The Job is stopped elsewhere: both cards follow, and the draft keeps the focus.
  await box.fill("A draft I am still writing");
  await box.focus();
  await rpc(page, "runs/stop", { runId: earlier.id });
  for (const card of await cards.all()) await expect(card.getByRole("status")).toContainText("Failed");
  await expect(box).toBeFocused();
  await expect(box).toHaveValue("A draft I am still writing");
  await page.screenshot({ path: testInfo.outputPath("chat-job-cards-stopped.png"), animations: "disabled" });

  // Open goes to the Job's page.
  await cards.first().getByRole("link", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/settings/workflows/runs/${earlier.id}$`));
});

test.describe("French browser", () => {
  test.use({ locale: "fr-FR" });

  test("the conversation keeps the draft and selection across themes and reflows along with Inbox proposal history", async ({ page }, testInfo) => {
    const login = await page.request.post("/api/auth/sign-in/email", {
      headers: { origin: SERVER },
      data: { email: "ada@example.com", password: "correct horse battery" },
    });
    expect(login.ok()).toBe(true);
    await page.goto("/assistant?run=new");
    await expect(page.locator("html")).toHaveAttribute("lang", "fr");
    const chat = page.getByRole("region", { name: "Stem", exact: true });
    const box = chat.getByRole("textbox", { name: "Message", exact: true });
    const send = chat.getByRole("button", { name: "Envoyer", exact: true });
    const draft = "Vérifie le dossier avant de préparer la réponse.";
    await expect(box).toHaveCSS("font-family", /Hanken Grotesk/);
    const fonts = await page.evaluate(async () => (await document.fonts.load('16px "Hanken Grotesk"')).map((face) => face.status));
    expect(fonts).toContain("loaded");
    await box.fill(draft);
    await box.press("Home");
    await box.press("Shift+End");
    const selection = () => box.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd));
    expect(await selection()).toBe(draft);

    // 640 × 400 also exercises the layout space of a 1280 × 800 window at 200% browser zoom.
    for (const [width, height, appearance] of [
      [1280, 800, "light"],
      [640, 400, "dark"],
      [390, 844, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: appearance });
      await expect(page.locator("html")).toHaveCSS("color-scheme", appearance);
      await expect(box).toBeFocused();
      await expect(box).toHaveValue(draft);
      expect(await selection()).toBe(draft);
      await box.scrollIntoViewIfNeeded();
      await expect(box).toBeInViewport({ ratio: 1 });
      await send.scrollIntoViewIfNeeded();
      await expect(send).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`assistant-fr-${appearance}-${width}.png`), animations: "disabled" });
    }

    // A tall draft and the toolbar can exceed the height left between both headers and the keyboard.
    const phone = page.viewportSize()!;
    await page.setViewportSize({ width: 640, height: 320 });
    await box.fill(Array.from({ length: 8 }, () => draft).join("\n"));
    await send.scrollIntoViewIfNeeded();
    await expect(send).toBeInViewport({ ratio: 1 });
    await box.fill(draft);
    await page.setViewportSize(phone);
    await page.goto("/inbox");
    const scopeButton = page.getByRole("button", { name: /^\d+ modifications? proposées?$/ });
    const article = page.getByRole("article").filter({ has: scopeButton }).first();
    const scope = article.locator(scopeButton);
    await expect(scope).toHaveAttribute("aria-expanded", "false");
    await scope.click();
    await expect(scope).toBeFocused();
    await expect(scope).toHaveAttribute("aria-expanded", "true");
    await expect(article.getByRole("list", { name: "Ce qui est proposé" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
