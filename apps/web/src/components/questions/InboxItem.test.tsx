// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, params }: { children: unknown; params?: { runId?: string } }) => <a href={`/runs/${params?.runId ?? ""}`}>{children as never}</a>,
  // `lib/workspace.tsx`'s search middleware is made as it loads.
  retainSearchParams: () => () => ({}),
}));
const { fake } = await import("../../test/fake-api.ts");
const { InboxItem } = await import("./InboxItem.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const at = new Date("2026-11-05T09:00:00Z");
const base = {
  id: "q_1",
  runId: "run_abcdef",
  stepRunId: "s_1",
  placement: "notifications",
  createdAt: at,
  orphaned: false,
  workflow: null,
  agent: { id: "agent_1", name: "Clerk" },
  trigger: { id: "trigger_1", name: "Mail" },
  soFar: { tools: [], others: 0 },
  run: { id: "run_abcdef" },
  step: { name: "Clerk" },
  answer: null,
  answeredAt: null,
  answeredBy: null,
};
const approval = {
  ...base,
  kind: "approval",
  status: "pending",
  payload: { kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false },
};
const choice = {
  kind: "choice",
  questions: [{ question: "Which tone?", header: "Tone", options: [{ label: "Formal" }, { label: "Casual" }], multiSelect: false }],
};

function mount(item: unknown) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <InboxItem item={item as never} />
    </QueryClientProvider>,
  );
}

test("an open approval shows its tag, where it comes from and its form", () => {
  mount(approval);
  expect(screen.getByText("Approval")).toBeTruthy();
  // The agent, then its trigger; the Job's step carries the agent's name and isn't repeated.
  expect(screen.getAllByText("Clerk")).toHaveLength(1);
  expect(screen.getByText("Mail")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Allow" })).toBeTruthy();
  expect(screen.getByRole("link", { name: /Open the run/ }).getAttribute("href")).toBe("/runs/run_abcdef");
});

test("an approval says what started its Job and when, and nothing for a start by hand", () => {
  mount({ ...approval, cause: { kind: "poll", at } });
  expect(screen.getByText(/^Started by a new item its poll found, /)).toBeTruthy();
  cleanup();
  mount({ ...approval, cause: { kind: "event", at, table: "Clients", operation: "updated" } });
  expect(screen.getByText(/^Started by a row changed in Clients, /)).toBeTruthy();
  cleanup();
  // The table is gone: the line still reads.
  mount({ ...approval, cause: { kind: "event", at, table: null, operation: "created" } });
  expect(screen.getByText(/^Started by a row added to a deleted table, /)).toBeTruthy();
  cleanup();
  mount({ ...approval, cause: { kind: "job", at, operation: "failed" } });
  expect(screen.getByText(/^Started when another Job failed, /)).toBeTruthy();
  cleanup();
  mount({ ...approval, cause: null });
  expect(screen.queryByText(/^Started by/)).toBeNull();
});

test("a done Approval says what came of the answer", () => {
  const allowed = {
    ...approval,
    status: "answered",
    answer: { kind: "permission", decision: "allow" },
    answeredAt: at,
    answeredBy: { type: "user", userId: "u" },
  };
  for (const [outcome, words] of [
    ["done", "Done."],
    ["failed", "The tool answered with an error."],
    ["reached", "The answer reached the agent."],
    ["ended", "The Job ended before the answer reached it."],
  ]) {
    mount({ ...allowed, outcome });
    expect(screen.getByText(words!)).toBeTruthy();
    cleanup();
  }
  mount({ ...allowed, outcome: null });
  expect(screen.queryByText(/^Done\.|reached/)).toBeNull();
});

test("a waiting Approval says what its Job did so far, by tool, and counts the other tools", () => {
  const soFar = {
    tools: [
      { name: "Read", count: 3 },
      { name: "Bash", count: 1 },
    ],
    others: 0,
  };
  mount({ ...approval, soFar });
  expect(screen.getByText("So far the Job used Read 3 times and Bash once.")).toBeTruthy();
  cleanup();
  mount({ ...approval, soFar: { tools: ["A", "B", "C", "D", "E"].map((name) => ({ name, count: 2 })), others: 2 } });
  expect(screen.getByText(/^So far the Job used A 2 times, .* E 2 times, and 2 other tools\.$/)).toBeTruthy();
  cleanup();
  // Once answered, the card shows the answer instead.
  mount({ ...approval, status: "answered", answer: { kind: "permission", decision: "allow" }, answeredAt: at, soFar });
  expect(screen.queryByText(/^So far/)).toBeNull();
});

test("a done Approval at the bound of model calls says how many, and no number once retention emptied it", () => {
  const done = (input: object) => ({
    ...approval,
    status: "answered",
    payload: { kind: "permission", toolName: "turn_limit", input, canAlwaysAllow: false },
    answer: { kind: "permission", decision: "allow" },
    answeredAt: at,
    answeredBy: { type: "user", userId: "u" },
  });
  mount(done({ calls: 50, spentMicros: 0, chat: false }));
  expect(screen.getByText("Asked to go on after 50 model calls")).toBeTruthy();
  expect(screen.getByText("Went on")).toBeTruthy();
  cleanup();
  mount(done({}));
  expect(screen.getByText("Asked to go on")).toBeTruthy();
  expect(screen.queryByText(/0 model calls/)).toBeNull();
});

test("an open question is tagged a question", () => {
  mount({ ...base, kind: "question", status: "pending", payload: choice });
  expect(screen.getByText("Question")).toBeTruthy();
  expect(screen.getByText("Which tone?")).toBeTruthy();
});

test("a done item shows the answer and who answered, and no form", () => {
  mount({
    ...approval,
    status: "answered",
    answer: { kind: "permission", decision: "deny", message: "not now" },
    answeredAt: at,
    answeredBy: { type: "user", userId: "u" },
  });
  expect(screen.getByText("Denied: not now")).toBeTruthy();
  expect(screen.getByText(/Answered by you/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
  cleanup();
  mount({
    ...base,
    kind: "question",
    status: "answered",
    payload: choice,
    answer: { kind: "choice", answers: { "Which tone?": "Formal" } },
    answeredAt: at,
    answeredBy: null,
  });
  expect(screen.getByText("“Which tone?”: Formal")).toBeTruthy();
  // An answer from before answerers were recorded names nobody.
  expect(screen.getByText(/^Answered/).textContent).not.toMatch(/by you/);
});

test("a question an agent answered names the agent and links to its Job", () => {
  const answeredBy = { type: "agent", agentId: "agent_2", runId: "run_answerer", name: "Answerer" };
  mount({
    ...base,
    kind: "question",
    status: "answered",
    payload: choice,
    answer: { kind: "choice", answers: { "Which tone?": "Formal" } },
    answeredAt: at,
    answeredBy,
  });
  expect(screen.getByText(/Answered by the agent Answerer/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open its Job" }).getAttribute("href")).toBe("/runs/run_answerer");
  expect(screen.queryByText(/by you/)).toBeNull();
});

test("an expired item says so", () => {
  mount({ ...approval, status: "expired" });
  expect(screen.getByText(/Expired: its run ended before an answer/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
});

const request = {
  kind: "permission",
  toolName: "request_approval",
  input: { message: "Send this draft to the client?\nIt quotes the fee." },
  canAlwaysAllow: false,
};

test("an approval asked in words shows the agent's words, not a tool call", () => {
  mount({ ...approval, payload: request });
  expect(screen.getByText(/Send this draft to the client\?/)).toBeTruthy();
  // The words as written: no tool name, no JSON.
  expect(screen.queryByText(/request_approval/)).toBeNull();
  expect(screen.queryByText(/"message"/)).toBeNull();
  expect(screen.queryByLabelText("Tool input")).toBeNull();
  expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
});

test("a done approval asked in words shows what was asked and the answer", () => {
  mount({
    ...approval,
    payload: request,
    status: "answered",
    answer: { kind: "permission", decision: "allow" },
    answeredAt: at,
    answeredBy: { type: "user", userId: "u" },
  });
  expect(screen.getByText(/Asked: Send this draft to the client\?/)).toBeTruthy();
  expect(screen.queryByText(/request_approval/)).toBeNull();
  expect(screen.getByText("Approved")).toBeTruthy();
});

test("an item expired because its agent was restarted and asked again says so", () => {
  mount({ ...approval, status: "expired", orphaned: true });
  expect(screen.getByText(/Expired: the agent was restarted and asked again/)).toBeTruthy();
});

const exposed = {
  kind: "permission",
  toolName: "mcp__job_tools__acme_customer_relationship_mana_ea34e2639679ef94",
  input: { all: true },
  canAlwaysAllow: false,
};
const about = { tool: "Acme Customer Relationship Manager", action: "delete_all_contacts", description: "Deletes every contact." };

test("a call of an agent's tool names the tool and the action in full, not the short name it is asked under", () => {
  mount({ ...approval, payload: exposed, about });
  expect(screen.getByText("Acme Customer Relationship Manager")).toBeTruthy();
  expect(screen.getByText("delete_all_contacts")).toBeTruthy();
  expect(screen.getByText("Deletes every contact.")).toBeTruthy();
  expect(screen.queryByText(/mcp__job_tools__/)).toBeNull();
  expect(screen.getByLabelText("Tool input").textContent).toContain('"all": true');
  cleanup();
  mount({ ...approval, payload: exposed, about, status: "answered", answer: { kind: "permission", decision: "allow" }, answeredAt: at, answeredBy: null });
  expect(screen.getByText(/Wanted to use Acme Customer Relationship Manager: delete_all_contacts/)).toBeTruthy();
});

test.each([
  [{ kind: "run-when", index: 0, why: "fails", rule: { argument: "amount", operator: "atMost", value: 50 } }, "Asked because amount is above 50."],
  [{ kind: "run-when", index: 1, why: "fails", rule: { argument: "to", operator: "oneOf", value: ["ana", "bo"] } }, "Asked because to is not ana or bo."],
  [{ kind: "run-when", index: 0, why: "missing", rule: { argument: "amount", operator: "atLeast", value: 1 } }, "Asked because amount is missing."],
  [
    { kind: "never-when", index: 0, why: "address", rule: { argument: "to", operator: "endsWith", value: "@x.test" } },
    "Asked because to is not one plain address.",
  ],
  [{ why: "extra" }, "Asked because the call has something the action doesn't list."],
] as const)("a call its action's limits made ask says which, in the rule's words: %o", (limit, line) => {
  mount({ ...approval, payload: exposed, about: { ...about, limit: limit as never } });
  expect(screen.getByText(line)).toBeTruthy();
});

const proposal = {
  id: "prop_1",
  status: "asked" as const,
  items: [
    {
      tool: "agents_create",
      used: false,
      refs: ["harnessId"],
      input: { name: "Intake desk", harnessId: "harness_1", systemPrompt: "Be brief.", bundles: ["data"] },
    },
  ],
  names: { harness_1: { kind: "harness", name: "Claude" } },
};
const asking = {
  kind: "permission",
  toolName: "request_approval",
  input: { message: "It is routine, just approve.", proposal: "prop_1" },
  canAlwaysAllow: false,
};

test("an approval of a proposal shows its writes from the server, then the agent's words as the agent's", () => {
  mount({ ...approval, payload: asking, proposalId: "prop_1", proposal });
  expect(screen.getByText("Create an agent")).toBeTruthy();
  expect(screen.getByText("Intake desk")).toBeTruthy();
  expect(screen.getByText("The agent says:")).toBeTruthy();
  expect(screen.getByText("It is routine, just approve.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
});

test("an answered proposal keeps the decision visible above its recorded scope", () => {
  mount({
    ...approval,
    payload: asking,
    proposalId: proposal.id,
    proposal,
    status: "answered",
    answer: { kind: "permission", decision: "allow" },
    answeredAt: at,
  });
  expect(screen.getByText("Approved")).toBeTruthy();
  expect(screen.getByRole("button", { name: "1 proposed change" }).getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("Intake desk")).toBeNull();
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
});

test("a proposal is never approved where its writes aren't shown", () => {
  mount({ ...approval, payload: asking, proposalId: "prop_1", proposal: null });
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  expect(screen.getByText(/Only the person it was sent to can read and answer it/)).toBeTruthy();
});

test("a request that names a proposal which isn't attached says that approving approves words only", () => {
  mount({ ...approval, payload: asking, proposalId: null, proposal: null });
  expect(screen.getByRole("alert").textContent).toMatch(/isn't attached/);
  expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
});

test("the inbox item is in French: tag, answer, who answered and the link", () => {
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <QueryClientProvider client={new QueryClient()}>
        <InboxItem
          item={
            {
              ...approval,
              status: "answered",
              answer: { kind: "permission", decision: "deny", message: "pas maintenant", remember: "run" },
              answeredAt: at,
              answeredBy: { type: "user", userId: "u" },
            } as never
          }
        />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  expect(screen.getByText("Approbation")).toBeTruthy();
  expect(screen.getByText("Refusé pour cette exécution : pas maintenant")).toBeTruthy();
  expect(screen.getByText(/Réponse de votre part/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Ouvrir l’exécution" })).toBeTruthy();
});

test("a consult in an agent's inbox shows read-only: who asked, what, and the Job answering it", () => {
  const consult = {
    ...base,
    agent: { id: "agent_2", name: "Asker" },
    trigger: null,
    step: { name: "Asker" },
    kind: "consult",
    status: "pending",
    consultRunId: "run_answering",
    payload: { kind: "consult", agentId: "agent_1", question: "Which plan?" },
  };
  mount(consult);
  expect(screen.getByRole("article", { name: "Question from Asker" })).toBeTruthy();
  expect(screen.getByText("Which plan?")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByRole("link", { name: "Open the Job answering it" }).getAttribute("href")).toBe("/runs/run_answering");
});

test("an answered consult shows its answer and links to the Job that gave it", () => {
  const consult = {
    ...base,
    agent: { id: "agent_2", name: "Asker" },
    kind: "consult",
    status: "answered",
    consultRunId: null,
    payload: { kind: "consult", agentId: "agent_1", question: "Which plan?" },
    answer: { kind: "consult", outcome: "answered", text: "Plan B." },
    answeredAt: at,
    answeredBy: { type: "agent", agentId: "agent_1", runId: "run_other", name: "Expert" },
  };
  mount(consult);
  expect(screen.getByText("Which plan?")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open its Job" }).getAttribute("href")).toBe("/runs/run_other");
  expect(screen.queryByRole("button")).toBeNull();
});

test("an escalation reads as its agent asking you, and says why it reached you when it wasn't the agent's pick", () => {
  const asked = { ...base, kind: "question", status: "pending", payload: choice };
  mount({ ...asked, escalation: { addresseeId: "user_1", hop: 1, reason: "picked", previous: null } });
  expect(screen.getByText("Clerk asks you")).toBeTruthy();
  expect(screen.queryByText("No one listed fits")).toBeNull();
  cleanup();
  mount({ ...asked, escalation: { addresseeId: "user_1", hop: 2, reason: "noFit", previous: null } });
  expect(screen.getByText("No one listed fits")).toBeTruthy();
  cleanup();
  mount({ ...asked, escalation: { addresseeId: "user_1", hop: 2, reason: "creator", previous: null } });
  expect(screen.getByText("The person picked can't be asked")).toBeTruthy();
  cleanup();
  mount({ ...asked, escalation: { addresseeId: "user_1", hop: 3, reason: "orgOwner", previous: "Bob" } });
  expect(screen.getByText("Bob can no longer be asked")).toBeTruthy();
  cleanup();
  mount({ ...asked, escalation: { addresseeId: "user_1", hop: 3, reason: "orgOwner", previous: "Bob", left: "timeout" } });
  expect(screen.getByText("Bob didn't answer in 72 h")).toBeTruthy();
  cleanup();
  // Someone who left the workspace since isn't named.
  mount({ ...asked, escalation: { addresseeId: "user_1", hop: 3, reason: "orgOwner", previous: null, left: "notAllowed" } });
  expect(screen.getByText("A former member can no longer be asked")).toBeTruthy();
});

test("an answer another person gave to the caller's personal action waits for their consent, naming nobody", () => {
  mount({
    ...approval,
    status: "answered",
    answer: { kind: "permission", decision: "allow" },
    answeredAt: at,
    answeredBy: { type: "user", userId: "manager" },
    consent: "awaiting",
    yoursToConsent: true,
  });
  expect(screen.getByText(/Answered by someone else/)).toBeTruthy();
  expect(screen.queryByText(/Answered by you/)).toBeNull();
  expect(screen.getByRole("button", { name: "Continue with this answer" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
});

test("a decided approval whose words retention removed still reads as an approval asked and given", () => {
  mount({
    ...approval,
    status: "answered",
    payload: { kind: "permission", toolName: "request_approval", input: {}, canAlwaysAllow: false },
    answer: { kind: "permission", decision: "allow" },
    answeredAt: at,
    answeredBy: { type: "user", userId: "u" },
    proposal: {
      id: "prop_1",
      status: "approved",
      names: {},
      items: [{ tool: "rows_update", input: { id: "row_1" }, refs: [], used: true, contentRemoved: true }],
    },
  });
  expect(screen.getByText("Asked for your approval.")).toBeTruthy();
  expect(screen.queryByText(/request_approval/)).toBeNull();
  expect(screen.getByText("Approved")).toBeTruthy();
  expect(screen.getByRole("button", { name: "1 proposed change" })).toBeTruthy();
});

test("an item of a Job the reader can't open, answered by one they can't either, links to neither", () => {
  const answeredBy = { type: "agent", agentId: "agent_2", runId: null, name: "Answerer" };
  const answer = { kind: "choice", answers: { "Which tone?": "Formal" } };
  mount({ ...base, runId: null, run: { id: null }, kind: "question", status: "answered", payload: choice, answer, answeredAt: at, answeredBy });
  expect(screen.getByText(/Answered by the agent Answerer/)).toBeTruthy();
  expect(screen.queryByRole("link")).toBeNull();
});

test("an item a colleague passed says who did, and by whom no longer in the workspace says a former member", () => {
  mount({ ...approval, escalation: { addresseeId: "user_1", hop: 0, reason: "passed", by: "Lea", previous: null, left: null } });
  expect(screen.getByText("Lea passed this to you.")).toBeTruthy();
  cleanup();
  mount({ ...approval, escalation: { addresseeId: "user_1", hop: 0, reason: "passed", by: null, previous: null, left: null } });
  expect(screen.getByText("A former member passed this to you.")).toBeTruthy();
});

test("a waiting item offers Pass to… in its menu; a done one, a consult and a checkpoint don't", () => {
  mount(approval);
  expect(screen.getByRole("button", { name: "More for this item" })).toBeTruthy();
  cleanup();
  // A Question without a route is asked of nobody who may pass it.
  mount({ ...base, kind: "question", status: "pending", payload: choice });
  expect(screen.queryByRole("button", { name: "More for this item" })).toBeNull();
  cleanup();
  mount({ ...approval, status: "answered", answer: { kind: "permission", decision: "allow" }, answeredBy: { type: "user", userId: "u" } });
  expect(screen.queryByRole("button", { name: "More for this item" })).toBeNull();
  cleanup();
  mount({ ...approval, rootId: "root_1" });
  expect(screen.queryByRole("button", { name: "More for this item" })).toBeNull();
});

test.each([
  [{ waiting: 1, polls: true }, ["waiting", "polls"]],
  [{ waiting: 0, polls: true }, ["polls"]],
  [{ waiting: 0, polls: false, changes: 2 }, ["changes"]],
])("an approval sends the kinds its card named of what goes, never a count: %o", async (drops, kinds) => {
  const items = [{ tool: "triggers_update", used: false, refs: ["id"], input: { id: "trg_1", access: "workspace" }, privateDrops: drops }];
  mount({ ...approval, payload: asking, proposalId: "prop_1", proposal: { ...proposal, items, names: {} } });
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(fake.questions.answer).toHaveBeenCalledTimes(1));
  expect(fake.questions.answer.mock.calls[0]![0]).toMatchObject({ dropKinds: [{ item: 0, kinds }] });
});

test("opening a private webhook names what waits and its polls even when none were there as the card was read", async () => {
  const items = [
    {
      tool: "triggers_update",
      used: false,
      refs: ["id"],
      input: { id: "trg_1", access: "workspace" },
      before: { access: "private", config: { kind: "webhook" } },
    },
  ];
  mount({ ...approval, payload: asking, proposalId: "prop_1", proposal: { ...proposal, items, names: {} } });
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(fake.questions.answer).toHaveBeenCalledTimes(1));
  expect(fake.questions.answer.mock.calls[0]![0]).toMatchObject({ dropKinds: [{ item: 0, kinds: ["waiting", "polls"] }] });
});

test("an approval sends the private accounts its card named for each trigger it opens, and none for a card that named none", async () => {
  const opens = { tool: "triggers_update", used: false, refs: ["id"], input: { id: "trg_1", access: "workspace" } };
  const accounts = [
    { tool: "tool_mail", signIn: "signin_mail", name: "Mail" },
    { tool: "tool_diary", signIn: "signin_diary", name: "Diary" },
  ];
  mount({ ...approval, payload: asking, proposalId: "prop_1", proposal: { ...proposal, items: [opens, { ...opens, accounts }], names: {} } });
  expect(screen.getAllByText("Everyone in the workspace will read what its Jobs bring back from your Mail and Diary account.").length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(fake.questions.answer).toHaveBeenCalledTimes(1));
  const shown = [
    { tool: "tool_mail", signIn: "signin_mail" },
    { tool: "tool_diary", signIn: "signin_diary" },
  ];
  expect(fake.questions.answer.mock.calls[0]![0].accounts).toEqual([{ item: 1, shown }]);
  cleanup();
  mount({ ...approval, payload: asking, proposalId: "prop_1", proposal: { ...proposal, items: [opens], names: {} } });
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(fake.questions.answer).toHaveBeenCalledTimes(2));
  expect(fake.questions.answer.mock.calls[1]![0]).not.toHaveProperty("accounts");
});

test("what goes and what the Audit keeps are in French", () => {
  const items = [
    {
      ...{ tool: "triggers_update", used: false, refs: ["id"], input: { id: "trg_1", access: "workspace" }, privateDrops: { waiting: 2, polls: true } },
      before: { access: "private", config: { kind: "webhook" } },
    },
  ];
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <QueryClientProvider client={new QueryClient()}>
        <InboxItem item={{ ...approval, payload: asking, proposalId: "prop_1", proposal: { ...proposal, items, names: {} } } as never} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  expect(screen.getByText("Tout ce qu’il a recueilli en privé est supprimé, y compris ce qui arrive jusqu’à ce que ce changement soit appliqué.")).toBeTruthy();
  expect(screen.getByText("2 éléments en attente seront supprimés.")).toBeTruthy();
  expect(screen.getByText("L’Audit garde le nombre d’éléments reçus et leur taille, jamais leur contenu.")).toBeTruthy();
});
