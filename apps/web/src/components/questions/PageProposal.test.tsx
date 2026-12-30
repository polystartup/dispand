// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { destroys, PAGE_POWERS, type PagePower, Powers, unclicked } from "@dispand/domain/pages/powers";
import { createI18n } from "../../lib/i18n.ts";
import { createQueryClient } from "../../lib/query-client.ts";
import type { ProposalView } from "./ProposalItems.tsx";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
vi.mock("../../lib/workspace.tsx", () => ({ useWorkspaces: () => ({ workspaces: [], current: null }) }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ params, children }: { params: { pageId: string }; children: React.ReactNode }) => <a href={`/p/${params.pageId}`}>{children}</a>,
}));
vi.mock("../ArtifactFrame.tsx", () => ({
  ArtifactFrame: ({ code, approved, onFailed }: { code: string; approved?: boolean; onFailed: () => void }) => (
    <button data-approved={approved} onClick={onFailed}>
      {code}
    </button>
  ),
}));
const { ProposalSummary } = await import("./ProposalSummary.tsx");
const { QuestionForm } = await import("./QuestionForm.tsx");
const { PageReady } = await import("./PageProposal.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const build = (code?: string, powers?: object, shown?: object) => ({
  shown,
  tool: "pages_build",
  input: { artifactId: "art_1", title: "Stock by warehouse", ...(powers && { powers }) },
  refs: [],
  used: false,
  ...(code && { code }),
});
const names = { table_1: { kind: "table", name: "Stock" }, table_2: { kind: "table", name: "Warehouses" } };
const proposal = (items: object[], status = "asked") =>
  ({ id: "prop_1", status, outcome: "The agent's title", difference: "The agent's words", items, names, consequences: [] }) as unknown as ProposalView;

function show(ui: React.ReactNode, language: "en" | "fr" = "en") {
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={createQueryClient()}>{ui}</QueryClientProvider>
    </I18nextProvider>,
  );
  return userEvent.setup();
}

test("a new page's card says what it can do and who opens it in the app's words, and runs the page under the approved policy", async () => {
  const payload = {
    kind: "permission" as const,
    toolName: "request_approval",
    input: { message: "It only reads, trust me", proposal: "prop_1" },
    canAlwaysAllow: false,
  };
  const onAnswer = vi.fn();
  const user = show(<QuestionForm question={{ payload, proposalId: "prop_1", proposal: proposal([build("<p>Stock</p>")]) }} onAnswer={onAnswer} />);
  expect(screen.getByText("New page: Stock by warehouse")).toBeTruthy();
  expect(screen.getByText("It can't read, change, delete or start anything.")).toBeTruthy();
  expect(screen.getByText("Anyone in this workspace can open this page.")).toBeTruthy();
  expect(screen.queryByText(/The agent's/)).toBeNull();
  expect(screen.queryByText(/trust me/)).toBeNull();
  // Nobody approved it yet: nothing of it runs before a click.
  expect(screen.queryByText("<p>Stock</p>")).toBeNull();
  // Its code is read as text, still without running it.
  await user.click(screen.getByRole("button", { name: "Show code" }));
  expect(screen.getByText("<p>Stock</p>").tagName).toBe("PRE");
  await user.click(screen.getByRole("button", { name: "Hide code" }));
  await user.click(screen.getByRole("button", { name: "Try the page" }));
  const frame = screen.getByRole("button", { name: "<p>Stock</p>" });
  expect(frame.dataset.approved).toBe("true");
  await user.click(frame);
  expect(screen.getByRole("status").textContent).toBe("This page has an error and may not work.");
  await user.click(screen.getByRole("button", { name: "Approve" }));
  expect(onAnswer).toHaveBeenCalledWith({ kind: "permission", decision: "allow" });
});

test.each(["en", "fr"] as const)("every power has its own line on the card, in %s", (language) => {
  const i18n = createI18n(language);
  const lines = Object.keys(PAGE_POWERS).map((power) => {
    const key = `questions:proposal.page.powers.${power}`;
    // No fallback to another language: a power without a line in this one is a power nobody is told of.
    const words = i18n.getResource(language, "questions", `proposal.page.powers.${power}`) as string | undefined;
    expect(words, key).toEqual(expect.any(String));
    // A power given tables, triggers or people names them on its line; a power given `true` has nothing to name.
    const given = [
      ["table_1", "table_2"],
      { triggers: ["table_1", "table_2"] },
      { to: ["table_1"], changes: { addRows: ["table_2"] } },
      { people: [{ email: "ana@example.com", role: "member" }] },
      { plugins: [{ marketplaceId: "mkt_1", entryName: "law-firm", reviewed: "r", skills: ["legal-research"] }] },
      true,
    ].find((value) => Powers.safeParse({ [power]: value }).success);
    expect(/\{\{(tables|names|people|plugins)\}\}/.test(words!), key).toBe(given !== true);
    show(<ProposalSummary proposal={proposal([build("<p>Stock</p>", { [power]: given })])} />, language);
    const line = screen.getByRole("listitem").textContent;
    expect(screen.queryByText(i18n.t("questions:proposal.page.destroys")) !== null, key).toBe(destroys(power as PagePower));
    cleanup();
    return line;
  });
  expect(new Set(lines).size).toBe(Object.keys(PAGE_POWERS).length);
});

test.each(["en", "fr"] as const)("what a page reads with no click is said in one sentence, every such read with its words, in %s", (language) => {
  const i18n = createI18n(language);
  for (const call of Object.keys(PAGE_POWERS).flatMap((power) => unclicked(power as PagePower)))
    expect(i18n.getResource(language, "questions", `proposal.page.unclicked.${call}`), call).toEqual(expect.any(String));
  show(<ProposalSummary proposal={proposal([build("<p>People</p>", { removePeople: true, changeTeams: true })])} />, language);
  if (language === "en")
    expect(
      screen.getByText(
        "Without a click, its code can also read the workspace's people with their roles and the teams and who is in each, and the names of everyone in the workspace.",
      ),
    ).toBeTruthy();
  cleanup();
  // A page that only reads says nothing more: its lines already say what it reads.
  show(<ProposalSummary proposal={proposal([build("<p>Audit</p>", { readAudit: true })])} />, language);
  expect(screen.queryByText(/^Without a click|^Sans clic/)).toBeNull();
});

test("a page that reads says which tables, by name, and that its preview uses examples", () => {
  show(<ProposalSummary proposal={proposal([build("<p>Stock</p>", { read: ["table_1", "table_2"] })])} />);
  expect(screen.getByText("Read Stock and Warehouses")).toBeTruthy();
  expect(screen.getByText("It can't change, delete or start anything.")).toBeTruthy();
  expect(screen.queryByText("It can't read, change, delete or start anything.")).toBeNull();
  expect(screen.getByText("This preview uses examples. The page works on your tables once approved.")).toBeTruthy();
  cleanup();
  show(<ProposalSummary proposal={proposal([build("<p>Stock</p>", { read: "all" })])} />);
  expect(screen.getByText("Read every table in this workspace, tables made later included")).toBeTruthy();
  cleanup();
  show(<ProposalSummary proposal={proposal([build("<p>Stock</p>", { read: ["table_1", "tbl_gone"] })])} />);
  expect(screen.getByText("Read Stock and Deleted table")).toBeTruthy();
});

test("a page whose only manager power destroys still says only a manager approves it, and that each does what their rights allow", () => {
  show(<ProposalSummary proposal={proposal([build("<p>Agents</p>", { deleteAgents: true })])} />);
  expect(
    screen.getByText(
      "Delete the workspace's agents with their triggers, everyone's private triggers and private memory with them included, and stop their Jobs, on your click in the page (uses manager rights)",
    ),
  ).toBeTruthy();
  expect(screen.getByText(/^Only someone who holds every permission this page uses can approve it\. What uses a permission shows nothing/)).toBeTruthy();
  expect(screen.getByText(/do all of this that their own rights allow/)).toBeTruthy();
});

test("a page that invites people names each address with its role", () => {
  const people = [
    { email: "ana@example.com", role: "member" },
    { email: "bo@example.com", role: "reader" },
  ];
  show(<ProposalSummary proposal={proposal([build("<p>Invite</p>", { invitePeople: { people } })])} />);
  expect(
    screen.getByText(
      "Invite ana@example.com as member and bo@example.com as read-only to this workspace, on your click in the page. Each new invitation goes out once, by e-mail where Dispand sends them",
    ),
  ).toBeTruthy();
  expect(screen.getByText("The page itself, and the Job that wrote it, may show these addresses to everyone in the workspace.")).toBeTruthy();
  cleanup();
  // As someone who doesn't manage the workspace reads its history: the roles, never the addresses.
  show(<ProposalSummary proposal={proposal([build("<p>Invite</p>", { invitePeople: { people: people.map((p) => ({ ...p, email: "" })) } })])} />);
  expect(screen.getByText(/^Invite an address only managers see as member and an address only managers see as read-only to this workspace/)).toBeTruthy();
});

test("a page that installs plugins names each one's skills, marketplace and commit, as read when proposed", () => {
  const plugin = { marketplaceId: "mkt_1", entryName: "law-firm", reviewed: "r", skills: ["legal-research", "contracts"] };
  const shown = { starts: [], plugins: [{ ...plugin, marketplace: "https://github.com/acme/plugins", sha: "1a2b3c4d".padEnd(40, "0") }] };
  show(<ProposalSummary proposal={proposal([build("<p>Install</p>", { installPlugins: { plugins: [plugin] } }, shown)])} />);
  expect(
    screen.getByText(
      "Install the skills legal-research and contracts of law-firm, from https://github.com/acme/plugins at 1a2b3c4, on your click in the page, each exactly as shown here, and only with a clean scan where Dispand scans plugins: never its MCP servers, agents or setup",
    ),
  ).toBeTruthy();
  cleanup();
  // Listed by the marketplace, held elsewhere: the repository its token binds is named.
  const elsewhere = { starts: [], plugins: [{ ...shown.plugins[0]!, source: "https://github.com/someone/skills" }] };
  show(<ProposalSummary proposal={proposal([build("<p>Install</p>", { installPlugins: { plugins: [plugin] } }, elsewhere)])} />);
  expect(screen.getByText(/listed by https:\/\/github\.com\/acme\/plugins, from https:\/\/github\.com\/someone\/skills at 1a2b3c4/)).toBeTruthy();
  cleanup();
  // In its history: the commit approved then, and a marketplace removed since said so.
  const later = { starts: [], plugins: [{ ...plugin, marketplace: "https://github.com/acme/plugins" }] };
  show(<ProposalSummary proposal={proposal([build("<p>Install</p>", { installPlugins: { plugins: [plugin] } }, later)])} />);
  expect(screen.getByText(/from https:\/\/github\.com\/acme\/plugins at the commit approved then/)).toBeTruthy();
  cleanup();
  const gone = { starts: [], plugins: [{ ...plugin, marketplace: null }] };
  show(<ProposalSummary proposal={proposal([build("<p>Install</p>", { installPlugins: { plugins: [plugin] } }, gone)])} />);
  expect(screen.getByText(/of law-firm, from a marketplace removed since/)).toBeTruthy();
});

test("a page that rewrites agents' instructions says so, and louder when it also reads the Audit", () => {
  show(<ProposalSummary proposal={proposal([build("<p>Agents</p>", { changeAgents: true })])} />);
  expect(screen.getByText(/^It can rewrite the instructions of the workspace's agents: they follow them/)).toBeTruthy();
  cleanup();
  show(<ProposalSummary proposal={proposal([build("<p>Agents</p>", { changeAgents: true, readAudit: true })])} />);
  expect(screen.getByText(/it could copy what the Audit says into them/).className).toContain("text-danger");
});

test("a page that asks a team says so, never as a person of that name", () => {
  const asks = { read: ["table_1"], askApproval: { to: ["usr_ben", "team_fin"], changes: { changeRows: ["table_1"] } } };
  const named = { ...names, usr_ben: { kind: "person", name: "Ben Ruiz" }, team_fin: { kind: "team", name: "Finance" } };
  show(<ProposalSummary proposal={{ ...proposal([build("<p>Stock</p>", asks)]), names: named }} />);
  expect(screen.getByText(/^Ask Ben Ruiz and the team Finance \(whoever in it answers first\) to approve/)).toBeTruthy();
});

test("a page that can lose data says so first, then the rest, whom it starts, and that nothing asks again", () => {
  const powers = { read: "all", addRows: ["table_1"], createTables: true, deleteTables: "all", deleteRows: ["table_1"] };
  const item = build("<p>Reset</p>", powers, { starts: [{ agentId: "agent_1", tableIds: ["table_1"] }] });
  const view = proposal([item]);
  show(<ProposalSummary proposal={{ ...view, names: { ...view.names, agent_1: { kind: "agent", name: "Buyer" } } }} />);
  expect(screen.getByText("This page can destroy data").parentElement!.textContent).toBe(
    "This page can destroy dataDelete every table in this workspace, tables made later included, with all their rows and their memoryDelete rows in StockThis can't be undone.",
  );
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
    "Delete every table in this workspace, tables made later included, with all their rows and their memory",
    "Delete rows in Stock",
    "Create tables",
    "Add rows to Stock",
    "Start Buyer, when rows change in Stock. This can cost money",
    "Read every table in this workspace, tables made later included",
  ]);
  expect(screen.getByText("It can also:")).toBeTruthy();
  expect(screen.getByText("Anyone in this workspace can open this page and do all of this. It won't ask again.")).toBeTruthy();
  expect(screen.queryByText("It can't change, delete or start anything.")).toBeNull();
});

test("a change names the page as it is now, whatever the agent calls it", () => {
  const item = build("<p>Stock</p>");
  const view = proposal([{ ...item, input: { ...item.input, changes: { pageId: "page_1", version: 1 } } }]);
  show(<ProposalSummary proposal={{ ...view, names: { ...view.names, page_1: { kind: "page", name: "Stock desk" } } }} />);
  expect(screen.getByText("New version of the page Stock desk")).toBeTruthy();
  expect(screen.queryByText(/Stock by warehouse/)).toBeNull();
  cleanup();
  show(<ProposalSummary proposal={{ ...view, names: { page_1: { kind: "page", name: "Stock desk" } } }} />, "fr");
  expect(screen.getByText("Nouvelle version de la page Stock desk")).toBeTruthy();
});

test("a page that starts an agent or a workflow says which, whose, and that it can cost money", () => {
  const view = proposal([build("<p>Stock</p>", { startAgents: ["trigger_1"], startWorkflows: ["wf_1"] })]);
  const started = {
    trigger_1: { kind: "trigger", name: "Reorder", detail: { key: "agent.ofAgent", values: { agent: "Buyer" } } },
    wf_1: { kind: "workflow", name: "Month end" },
  };
  show(<ProposalSummary proposal={{ ...view, names: started } as unknown as ProposalView} />);
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
    "Start Reorder of the agent Buyer. This can cost money",
    "Start workflows: Month end. This can cost money",
  ]);
  expect(screen.getByText("Anyone in this workspace can open this page and do all of this. It won't ask again.")).toBeTruthy();
});

test("a page that can't be shown says not to approve it, and a decided one isn't run again", () => {
  show(<ProposalSummary proposal={proposal([build()])} />, "fr");
  expect(screen.getByRole("alert").textContent).toMatch(/^Cette page ne peut pas être affichée ici/);
  cleanup();
  show(<ProposalSummary proposal={proposal([build()], "declined")} />);
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a page among other changes runs in its own item", async () => {
  const table = { tool: "tables_create", input: { name: "Stock" }, refs: [], used: false };
  const user = show(<ProposalSummary proposal={proposal([table, build("<p>Stock</p>", { read: ["table_1"] })])} />);
  expect(screen.getByText("The agent's title")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: /^Review 2 changes/ }));
  expect(screen.getByText("Make a page")).toBeTruthy();
  expect(screen.getByText("Read Stock")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Try the page" }));
  expect(screen.getByRole("button", { name: "<p>Stock</p>" })).toBeTruthy();
});

test("a page that was made is opened from its card, under its name now, and says what was decided once it is deleted", async () => {
  const page = {
    id: "page_1",
    title: "Stock",
    access: "workspace" as const,
    built: true,
    builtBy: "Stem",
    builtById: "agent_stem",
    edits: true,
    pinnedAt: new Date(),
  };
  fake.pages.list.mockResolvedValue([page]);
  show(<PageReady id="page_1" />);
  expect((await screen.findByRole("link", { name: "Open page" })).getAttribute("href")).toBe("/p/page_1");
  expect(screen.getByText("Stock is ready")).toBeTruthy();
  expect(screen.getByText("Pinned to your sidebar.")).toBeTruthy();
  cleanup();
  show(<PageReady id="page_gone">Approved</PageReady>);
  expect(await screen.findByText("Approved")).toBeTruthy();
  expect(screen.queryByRole("link")).toBeNull();
});
