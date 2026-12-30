// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client.ts";
import type { RunSnapshot } from "../../lib/run-state.ts";
import "../../test/jsdom-shims.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ to, params, search, children }: { to: string; params?: { runId: string }; search?: { item: string }; children: ReactNode }) => (
    <a href={search ? `${to}?item=${search.item}` : to.replace("$runId", params?.runId ?? "")}>{children}</a>
  ),
}));
const { fake } = await import("../../test/fake-api.ts");
const { agentRow, questionRow } = await import("../../test/fixtures.ts");
const { ChatInput, ChatThread, ChatTranscript } = await import("./Thread.tsx");
const { ComposerPrimitive } = await import("@assistant-ui/react");
const { orpc } = await import("../../lib/api.ts");
const { createI18n } = await import("../../lib/i18n.ts");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
const message = (id: string, role: "assistant" | "user" | "tool", text: string, s: number) => ({
  id,
  role,
  text,
  createdAt: at(s),
  stepRunId: "s_chat",
  runId: "run_1",
});
const choice = {
  kind: "choice" as const,
  questions: [{ question: "Who is it for?", header: "Who", options: [{ label: "Me" }, { label: "You" }], multiSelect: false }],
};
const question = (id: string, s: number, extra: Record<string, unknown> = {}) => ({
  id,
  runId: "run_1",
  stepRunId: "s_chat",
  placement: "chat",
  status: "pending",
  createdAt: at(s),
  about: null,
  proposalId: null,
  payload: choice,
  answer: null,
  ...extra,
});
const run = (messages: unknown[], questions: unknown[] = [], step = "running") =>
  ({
    run: { id: "run_1", status: "running", error: null, trigger: { type: "chat" } },
    steps: [{ id: "s_chat", status: step, turnStatus: "unknown", turnId: null, interruptible: false, interactive: true, error: null }],
    messages,
    questions,
  }) as unknown as RunSnapshot;

function mount(snapshot: RunSnapshot | null, client?: QueryClient, person?: string | null) {
  const view = (snap: RunSnapshot | null) => (
    <QueryClientProvider client={client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatThread run={snap} chatStepId="s_chat" canSend onSend={async () => {}} person={person} />
    </QueryClientProvider>
  );
  const rendered = render(view(snapshot));
  return { user: userEvent.setup(), update: (snap: RunSnapshot) => rendered.rerender(view(snap)) };
}

test("the conversation shows in order, each message an item of the list: the owner's words, the agent's, the tools it used", () => {
  mount(
    run([
      message("m1", "user", "Plan my day", 1),
      message("m2", "assistant", "Let me look.", 2),
      message("m3", "tool", "Read", 3),
      message("m4", "assistant", "Done.", 4),
    ]),
  );
  const items = screen.getAllByRole("listitem");
  // The words before the answer and the tool's trace are the turn's work: one line over the answer, in one item.
  expect(items.map((i) => i.textContent)).toEqual(["Plan my day", "Worked for 3 sDone."]);
  expect(screen.queryByText("Say hello to start.")).toBeNull();
});

test("nothing said yet invites to start; a conversation that failed before a word doesn't", () => {
  mount(run([]));
  expect(screen.getByText("Say hello to start.")).toBeTruthy();
  cleanup();
  mount(run([], [], "failed"));
  expect(screen.queryByText("Say hello to start.")).toBeNull();
});

test("a ready-made setup under Stem's greeting fills the message box with its words, unsent", async () => {
  const onSend = vi.fn(async () => {});
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ChatThread
        run={run([])}
        chatStepId="s_chat"
        canSend
        onSend={onSend}
        stem
        composer={
          <ComposerPrimitive.Root>
            <ChatInput aria-label="Message" />
          </ComposerPrimitive.Root>
        }
      />
    </QueryClientProvider>,
  );
  await userEvent.setup().click(screen.getByRole("button", { name: "Triage my inbox" }));
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("Set up the ready-made setup “Triage my inbox” (inbox-triage).");
  expect(onSend).not.toHaveBeenCalled();
});

test("Stem's first send: its greeting stays, faded and out of reach, as the message shows, then leaves; the field keeps the focus", async () => {
  const view = (snap: RunSnapshot | null) => (
    <QueryClientProvider client={new QueryClient()}>
      <ChatThread
        run={snap}
        chatStepId="s_chat"
        canSend
        onSend={async () => {}}
        stem
        welcome="Describe your business."
        centeredWelcome
        composer={
          <ComposerPrimitive.Root>
            <ChatInput aria-label="Message" />
          </ComposerPrimitive.Root>
        }
      />
    </QueryClientProvider>
  );
  const rendered = render(view(run([])));
  const user = userEvent.setup();
  const field = screen.getByLabelText("Message");
  expect(document.querySelector('svg[data-stem="idle"]')).toBeTruthy();
  const starter = screen.getByRole("button", { name: "Set up an agent" });
  await user.type(field, "Hello");
  expect(document.querySelector('svg[data-stem="listening"]')).toBeTruthy();
  expect(starter.closest("[inert]")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Set up an agent" })).toBeNull();
  await user.keyboard("{Enter}");
  rendered.rerender(view(run([message("m1", "user", "Hello", 1)])));
  const greeting = screen.getByText("Describe your business.").closest("[inert]")!;
  expect(greeting.getAttribute("aria-hidden")).toBe("true");
  expect(document.activeElement).toBe(field);
  // It leaves once the message's fade ends; jsdom has no AnimationEvent, so React listens for the prefixed name there.
  // Another animation ending (the mark's, the greeting's own shorter fade) is not that one.
  const animationEnd = (el: Element) => act(() => void el.dispatchEvent(new Event("webkitAnimationEnd", { bubbles: true })));
  animationEnd(greeting.querySelector(".stem-mark")!);
  animationEnd(greeting);
  expect(screen.getByText("Describe your business.")).toBeTruthy();
  animationEnd(screen.getAllByRole("listitem")[0]!);
  expect(screen.queryByText("Describe your business.")).toBeNull();
  expect(document.activeElement).toBe(field);
  // A conversation that loads, with no send here: its messages show at once.
  cleanup();
  const loaded = render(view(run([])));
  loaded.rerender(view(run([message("m1", "user", "Hello", 1)])));
  expect(screen.queryByText("Describe your business.")).toBeNull();
});

test("a conversation whose content retention removed says so in place of its messages, and invites nothing", () => {
  const emptied = run([message("m1", "user", "", 1), message("m2", "assistant", "", 2)], [], "succeeded");
  mount({ ...emptied, run: { ...emptied.run, status: "succeeded", contentRemovedAt: new Date(Date.UTC(2026, 3, 1)) } } as unknown as RunSnapshot);
  expect(screen.getByRole("status").textContent).toMatch(/^Retention removed this conversation's content on .*2026.*Start a new conversation to go on\.$/);
  expect(screen.queryAllByRole("listitem")).toEqual([]);
  expect(screen.queryByText("Say hello to start.")).toBeNull();
});

test("a question of the chat is answered in place through questions.answer, and reads as answered once the run says so", async () => {
  fake.questions.answer.mockResolvedValue(undefined);
  const asked = run([message("m1", "user", "Plan my day", 1)], [question("q1", 2)]);
  const { user, update } = mount(asked);
  const item = screen.getAllByRole("listitem")[1]!;
  expect(within(item).getByText("Who is it for?")).toBeTruthy();
  await user.click(within(item).getByRole("radio", { name: /Me/ }));
  await user.click(within(item).getByRole("button", { name: /Answer|Send|Continue/ }));
  await waitFor(() => expect(fake.questions.answer).toHaveBeenCalledTimes(1));
  expect(fake.questions.answer.mock.calls[0]![0]).toMatchObject({ questionId: "q1", answer: { kind: "choice", answers: { "Who is it for?": "Me" } } });
  // Nothing is shown as answered until the run's own state says so.
  update(
    run(
      [message("m1", "user", "Plan my day", 1)],
      [question("q1", 2, { status: "answered", answer: { kind: "choice", answers: { "Who is it for?": "Me" } } })],
    ),
  );
  expect(await screen.findByText("You answered Me")).toBeTruthy();
  expect(screen.queryByText("Who is it for?")).toBeNull();
});

test("a question answered while shown folds into its line; answered before the chat opened, only its line shows; a failed send keeps the form", async () => {
  const answered = question("q1", 1, { status: "answered", answer: { kind: "choice", answers: { "Who is it for?": "Me" } } });
  const { user, update } = mount(run([], [question("q1", 1)]));
  update(run([], [answered]));
  expect(screen.getByText("You answered Me").className).toContain("animate-in");
  cleanup();
  mount(run([], [answered]));
  expect(screen.getByText("You answered Me").className).not.toContain("animate-in");
  expect(screen.queryByRole("radio")).toBeNull();
  cleanup();
  fake.questions.answer.mockRejectedValue(new Error("The runner is offline"));
  mount(run([], [question("q1", 1)]));
  await user.click(screen.getByRole("radio", { name: /Me/ }));
  await user.click(screen.getByRole("button", { name: "Send answer" }));
  expect(await screen.findByText("The runner is offline")).toBeTruthy();
  expect(screen.getByRole("radio", { name: /Me/ })).toBeTruthy();
});

test("a question answered elsewhere first says so instead of taking a second answer", async () => {
  fake.questions.answer.mockRejectedValue(Object.assign(new Error("This question is no longer waiting for an answer"), { code: "CONFLICT" }));
  const { user } = mount(run([], [question("q1", 1)]));
  await user.click(screen.getByRole("radio", { name: /Me/ }));
  await user.click(screen.getByRole("button", { name: /Answer|Send|Continue/ }));
  expect(await screen.findByText("This question was already answered elsewhere.")).toBeTruthy();
});

test.each([
  ["a question", "succeeds"],
  ["a question", "fails"],
  ["a proposal", "succeeds"],
  ["a proposal", "fails"],
])("%s's answer that %s reads the questions once", async (kind, outcome) => {
  fake.questions.list.mockResolvedValue([]);
  if (outcome === "fails") fake.questions.answer.mockRejectedValue(new Error("Offline"));
  else fake.questions.answer.mockResolvedValue(undefined);
  const client = createQueryClient();
  const unsubscribe = new QueryObserver(client, orpc.questions.list.queryOptions({ input: { status: "all" } })).subscribe(() => {});
  const proposal = { id: "prop_1", status: "asked", items: [], names: {} };
  const payload = { kind: "permission", toolName: "request_approval", input: { message: "May I?", proposal: "prop_1" }, canAlwaysAllow: false };
  const { user } = mount(run([], [question("q1", 1, kind === "a proposal" ? { payload, proposalId: "prop_1", proposal } : {})]), client);
  await waitFor(() => expect(fake.questions.list).toHaveBeenCalledTimes(1));
  if (kind === "a question") await user.click(screen.getByRole("radio", { name: /Me/ }));
  await user.click(screen.getByRole("button", { name: kind === "a question" ? /Answer|Send|Continue/ : "Approve" }));
  await waitFor(() => expect(fake.questions.list).toHaveBeenCalledTimes(2));
  // A second read would follow at once.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(fake.questions.list).toHaveBeenCalledTimes(2);
  unsubscribe();
});

test("a proposal sent to someone else is not answered in the chat, which says so and offers no Inbox", () => {
  const payload = { kind: "permission", toolName: "request_approval", input: { message: "May I add a clerk?", proposal: "prop_1" }, canAlwaysAllow: false };
  mount(run([], [question("q1", 1, { payload, proposalId: "prop_1", proposal: null })]));
  expect(screen.getByText("This asks for a proposal to be approved. Only the person it was sent to can read and answer it.")).toBeTruthy();
  expect(screen.queryByRole("link", { name: /Inbox/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
});

test("a proposal shows every item whole, with Approve and Decline and no form of its own", async () => {
  const payload = { kind: "permission", toolName: "request_approval", input: { message: "May I add a clerk?", proposal: "prop_1" }, canAlwaysAllow: false };
  const instructions = Array.from({ length: 400 }, (_, i) => `Rule ${i + 1}: file every letter of a client under its matter.`).join("\n");
  const proposal = {
    id: "prop_1",
    status: "asked",
    items: [{ tool: "agents_create", input: { name: "Clerk", systemPrompt: instructions }, used: false, refs: [] }],
    names: {},
  };
  const { user } = mount(run([], [question("q1", 1, { payload, proposalId: "prop_1", proposal })]));
  const card = screen.getByRole("region", { name: "Proposal" });
  expect(within(card).getByText("Create an agent")).toBeTruthy();
  expect(within(card).getByText("May I add a clerk?")).toBeTruthy();
  expect(card.textContent).toContain(instructions);
  // Nothing in the card clips it: the thread scrolls.
  for (const el of [card, ...card.querySelectorAll("*")]) expect(el.className).not.toMatch(/max-h-|line-clamp|truncate|overflow-hidden/);
  // Changes are asked for by writing in the conversation.
  expect(
    within(card)
      .getAllByRole("button")
      .map((b) => b.textContent)
      .filter((name) => name === "Approve" || name === "Decline" || name === "Request changes"),
  ).toEqual(["Approve", "Decline"]);
  expect(within(card).queryByRole("textbox")).toBeNull();
  fake.questions.answer.mockRejectedValueOnce(new Error("Offline"));
  await user.click(within(card).getByRole("button", { name: "Decline" }));
  expect((await within(card).findByRole("alert")).textContent).toBe("Offline");
  expect(document.activeElement).toBe(card);
  expect(screen.queryByRole("link", { name: /Inbox/ })).toBeNull();
});

test("two proposals waiting at once: each card answers its own, with every item shown", async () => {
  const ask = (id: string, words: string) => ({
    kind: "permission",
    toolName: "request_approval",
    input: { message: words, proposal: id },
    canAlwaysAllow: false,
  });
  const view = (id: string, name: string) => ({ id, status: "asked", items: [{ tool: "agents_create", input: { name }, used: false, refs: [] }], names: {} });
  fake.questions.answer.mockResolvedValue(undefined);
  const { user } = mount(
    run(
      [],
      [
        question("q1", 1, { payload: ask("prop_1", "Add a clerk"), proposalId: "prop_1", proposal: view("prop_1", "Clerk") }),
        question("q2", 2, { payload: ask("prop_2", "Add a typist"), proposalId: "prop_2", proposal: view("prop_2", "Typist") }),
      ],
    ),
  );
  const cards = screen.getAllByRole("region", { name: "Proposal" });
  expect(cards).toHaveLength(2);
  const second = cards.find((card) => card.textContent?.includes("Add a typist"))!;
  expect(within(second).getByText("Typist")).toBeTruthy();
  await user.click(within(second).getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(fake.questions.answer).toHaveBeenCalledTimes(1));
  expect(document.activeElement).toBe(second);
  expect(fake.questions.answer.mock.calls[0]![0]).toMatchObject({ questionId: "q2", answer: { kind: "permission", decision: "allow" } });
  // The Inbox can answer the other question before this card's decision reaches the server.
  fake.questions.answer.mockRejectedValueOnce(Object.assign(new Error("Already answered"), { code: "CONFLICT" }));
  const first = cards.find((card) => card.textContent?.includes("Add a clerk"))!;
  await user.click(within(first).getByRole("button", { name: "Decline" }));
  expect(await within(first).findByText("This question was already answered elsewhere.")).toBeTruthy();
  expect(document.activeElement).toBe(first);
  expect(within(first).getByText("Clerk")).toBeTruthy();
  expect(within(first).queryByRole("button")).toBeNull();
  expect(fake.questions.answer.mock.calls[1]![0]).toMatchObject({ questionId: "q1", answer: { kind: "permission", decision: "deny" } });
});

test("an approval answered by a message says so, and repeats none of it", () => {
  const payload = { kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false };
  const answered = { payload, status: "answered", answer: { kind: "permission", decision: "deny" }, replied: true };
  mount(run([], [question("q1", 1, answered), question("q2", 2, { ...answered, answeredBy: { name: "Ada" } })]));
  expect(screen.getByText("You replied instead of approving")).toBeTruthy();
  expect(screen.getByText("Ada replied instead of approving")).toBeTruthy();
});

test("a proposal answered says approved, or declined with the owner's words", () => {
  const payload = { kind: "permission", toolName: "request_approval", input: { message: "May I add a clerk?", proposal: "prop_1" }, canAlwaysAllow: false };
  mount(
    run(
      [],
      [
        question("q1", 1, {
          payload,
          proposalId: "prop_1",
          proposal: null,
          status: "answered",
          answer: { kind: "permission", decision: "deny", message: "Only on Clients" },
        }),
      ],
    ),
  );
  expect(screen.getByText("You declined it: Only on Clients")).toBeTruthy();
});

test.each(["allow", "deny"])("a proposal answered while visible retains its expanded scope and item outcomes: %s", (decision) => {
  const payload = { kind: "permission", toolName: "request_approval", input: { message: "Add the clerks", proposal: "prop_1" }, canAlwaysAllow: false };
  const instructions = "Keep every original instruction.\n".repeat(100);
  const proposal = {
    id: "prop_1",
    status: "asked",
    items: [
      { tool: "agents_create", input: { name: "Clerk", systemPrompt: instructions }, used: false, refs: [] },
      { tool: "agents_create", input: { name: "Second" }, used: false, refs: [] },
      { tool: "agents_create", input: { name: "Third" }, used: false, refs: [] },
    ],
    names: {},
  };
  const q = question("q1", 1, { payload, proposalId: proposal.id, proposal });
  const { update } = mount(run([], [q]));
  // A decision arriving from another tab leaves focus on the owner's current work.
  const elsewhere = document.createElement("button");
  document.body.append(elsewhere);
  elsewhere.focus();
  update(
    run(
      [],
      [
        {
          ...q,
          status: "answered",
          answer: { kind: "permission", decision, message: "Only on Clients" },
          proposal: {
            ...proposal,
            status: decision === "allow" ? "approved" : "declined",
            items: proposal.items.map((item, i) => ({ ...item, used: decision === "allow" && i < 2, failed: decision === "allow" && i === 1 })),
          },
        },
      ],
    ),
  );
  const card = screen.getByRole("region", { name: "Proposal" });
  expect(document.activeElement).toBe(elsewhere);
  elsewhere.remove();
  expect(card.textContent).toContain(instructions.trim());
  expect(within(card).getByText(decision === "allow" ? "You approved it" : "You declined it: Only on Clients")).toBeTruthy();
  expect(within(card).getAllByRole("button")).toHaveLength(1);
  expect(within(card).getByRole("button", { name: "3 proposed changes", expanded: true })).toBeTruthy();
  expect(within(card).getByText("Third")).toBeTruthy();
  if (decision === "allow") {
    expect(within(card).getByText("done")).toBeTruthy();
    expect(within(card).getByText("refused")).toBeTruthy();
    const last = within(card).getAllByRole("listitem")[2]!;
    expect(last.textContent).not.toMatch(/done|refused/);
  }
  expect(fake.questions.answer).not.toHaveBeenCalled();
});

test.each(["allow", "deny"])("a decided proposal's card keeps the notes of the setup it was made from: %s", (decision) => {
  const payload = { kind: "permission", toolName: "request_approval", input: { proposal: "prop_1" }, canAlwaysAllow: false };
  const notes = ["send_message of Gmail was Off for Intake: set it again"];
  const proposal = { id: "prop_1", status: decision === "allow" ? "approved" : "declined", items: [], names: {}, setupNotes: notes };
  mount(run([], [question("q1", 1, { payload, proposalId: "prop_1", proposal, status: "answered", answer: { kind: "permission", decision } as never })]));
  expect(within(screen.getByRole("region", { name: "Notes from the setup" })).getByRole("listitem").textContent).toBe(notes[0]);
});

test("historical proposal scope expands beneath the decision and leaves item failures visible while closed", async () => {
  const payload = { kind: "permission", toolName: "request_approval", input: { message: "Add the clerk", proposal: "prop_1" }, canAlwaysAllow: false };
  const proposal = {
    id: "prop_1",
    status: "approved",
    items: [{ tool: "agents_create", input: { name: "Clerk" }, used: true, failed: true, refs: [] }],
    names: {},
  };
  const { user } = mount(
    run([], [question("q1", 1, { payload, proposalId: proposal.id, proposal, status: "answered", answer: { kind: "permission", decision: "allow" } })]),
  );
  const card = within(screen.getByRole("region", { name: "Proposal" }));
  expect(card.getByText("You approved it")).toBeTruthy();
  expect(card.getByText("1 change was refused.")).toBeTruthy();
  expect(card.queryByText("Clerk")).toBeNull();
  const toggle = card.getByRole("button", { name: "1 proposed change", expanded: false });
  toggle.focus();
  await user.keyboard("{Enter}");
  expect(card.getByText("Clerk")).toBeTruthy();
  expect(card.getByText("refused")).toBeTruthy();
  expect(document.activeElement).toBe(toggle);
  expect(card.getAllByRole("button")).toHaveLength(1);
  expect(fake.questions.answer).not.toHaveBeenCalled();
});

test("copy actions copy the original message text, never a tool trace or question", async () => {
  const { user, update } = mount(
    run([message("m1", "user", "Hello", 1), message("m3", "tool", "Read", 2), message("m2", "assistant", "A **formatted** reply", 3)], [question("q1", 4)]),
  );
  const copy = vi.spyOn(navigator.clipboard, "writeText");
  const actions = screen.getAllByRole("button", { name: "Copy message" });
  expect(actions).toHaveLength(2);
  await user.click(actions[1]!);
  expect(copy).toHaveBeenCalledWith("A **formatted** reply");
  expect(await screen.findByText("Copied")).toBeTruthy();
  await user.click(actions[0]!);
  expect(copy).toHaveBeenLastCalledWith("Hello");
  // A running Job can be between turns; copy stays available, including after a text delta.
  update(run([message("m1", "user", "Hello", 1), message("m2", "assistant", "A **formatted** reply, continued", 3)]));
  await user.click(screen.getAllByRole("button", { name: "Copy message" })[1]!);
  expect(copy).toHaveBeenLastCalledWith("A **formatted** reply, continued");
});

test("while who answered can't be named, their answer still shows, as no one's in particular", async () => {
  fake.agents.people.mockRejectedValue(new Error("down"));
  mount(
    run(
      [message("m1", "user", "Set up the office", 1)],
      [question("q_choice", 2, { status: "answered", answer: { kind: "choice", answers: { "Who is it for?": "Me" } }, answeredBy: { userId: "mia" } })],
    ),
    undefined,
    null,
  );
  expect(await screen.findByText("someone answered Me")).toBeTruthy();
});

test("a colleague sees a shared conversation's cards whole and decides nothing: who answered is named, and what waits shows no control", async () => {
  fake.agents.people.mockResolvedValue([
    { id: "ada", name: "Ada" },
    { id: "mia", name: "Mia" },
  ] as never);
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_2", name: "Architect" })]);
  const payload = { kind: "permission", toolName: "request_approval", input: { message: "May I add a clerk?", proposal: "prop_1" }, canAlwaysAllow: false };
  const proposal = (id: string, status: string, name: string) => ({
    proposalId: id,
    proposal: { id, status, items: [{ tool: "agents_create", input: { name }, used: false, refs: [] }], names: {} },
    payload,
  });
  const answered = (answer: object, userId = "ada") => ({ status: "answered", answer, answeredBy: { userId } });
  const deny = { kind: "permission", decision: "deny" };
  mount(
    run(
      [message("m1", "user", "Set up the office", 1), message("m2", "user", "With two clerks", 2), message("m3", "assistant", "On it.", 3)],
      [
        question("q_choice", 4, answered({ kind: "choice", answers: { "Who is it for?": "Me" } })),
        question("q_approved", 5, { ...proposal("prop_1", "approved", "Filing clerk"), ...answered({ kind: "permission", decision: "allow" }) }),
        question("q_declined", 6, { ...proposal("prop_2", "declined", "Second clerk"), ...answered({ ...deny, message: "One is enough" }, "mia") }),
        question("q_left", 7, { payload: { kind: "permission", toolName: "Bash", input: {}, canAlwaysAllow: false }, ...answered(deny, "gone") }),
        question("q_consult", 8, {
          status: "answered",
          payload: { kind: "consult", agentId: "agent_2", question: "Which plan?" },
          answer: { kind: "consult", outcome: "answered" },
          consultRunId: "run_2",
        }),
        question("q_waits", 9, { waitsFor: "ada" }),
        question("q_proposal", 10, { ...proposal("prop_3", "asked", "Third clerk"), waitsFor: "ada" }),
      ],
    ),
    undefined,
    "Ada",
  );
  expect(await screen.findByText("Ada answered Me")).toBeTruthy();
  // Once above the person's two messages in a row.
  expect(screen.getAllByText("Ada")).toHaveLength(1);
  expect(screen.getByText("Ada approved it")).toBeTruthy();
  expect(await screen.findByText("Mia declined it: One is enough")).toBeTruthy();
  expect(await screen.findByText("a former member declined it")).toBeTruthy();
  expect(await screen.findByText(/^Consulted Architect/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "See what Architect did" }).getAttribute("href")).toBe("/settings/workflows/runs/run_2");
  // What waits for its person is read whole.
  expect(screen.getByText("Who is it for?")).toBeTruthy();
  expect(screen.getByText("Me")).toBeTruthy();
  expect(screen.getAllByText(/Third clerk/).length).toBeGreaterThan(0);
  expect(screen.queryByRole("radio")).toBeNull();
  expect(screen.queryByRole("button", { name: /Answer|Send|Continue|Approve|Decline|changes|Allow|Deny/ })).toBeNull();
  expect(document.body.textContent).not.toMatch(/\bYou\b (answered|approved|declined)/);
  // Its person alone is told that the runner or the model's address moved.
  expect(fake.runs.moved).not.toHaveBeenCalled();
});

test("the messages of someone who left are a former member's", () => {
  mount(run([message("m1", "user", "Set up the office", 1)]), undefined, null);
  expect(screen.getByText("A former member")).toBeTruthy();
});

test("a consult of a deleted agent names it as its consulted Job kept it", async () => {
  fake.agents.list.mockResolvedValue([]);
  fake.jobs.consults.mockResolvedValue({
    asked: [
      {
        questionId: "q1",
        agentId: "agent_2",
        agent: "Order drafter (Deleted)",
        runId: "run_2",
        state: "answered",
        question: "Which plan?",
        answer: "Plan B.",
        createdAt: at(2),
      },
    ],
    answering: null,
  });
  const consult = question("q1", 2, {
    status: "answered",
    payload: { kind: "consult", agentId: "agent_2", question: "Which plan?" },
    answer: { kind: "consult", outcome: "answered", text: "Plan B." },
  });
  mount(run([message("m1", "user", "Plan my day", 1)], [consult]));
  expect(await screen.findByText("Consulted Order drafter (Deleted)")).toBeTruthy();
  expect(fake.jobs.consults).toHaveBeenCalledWith({ runId: "run_1" }, expect.anything());
});

test("a consult shows as a line naming the agent, with no control to answer it", async () => {
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_2", name: "Architect" })]);
  const consult = (status: string, answer: unknown = null) =>
    question("q1", 2, { status, payload: { kind: "consult", agentId: "agent_2", question: "Which plan?" }, answer });
  const { update } = mount(run([message("m1", "user", "Plan my day", 1)], [consult("pending")]));
  expect(await screen.findByText("Consulting Architect…")).toBeTruthy();
  const item = screen.getAllByRole("listitem")[1]!;
  expect(within(item).queryByRole("button")).toBeNull();
  expect(screen.queryByText("Which plan?")).toBeNull();
  update(run([message("m1", "user", "Plan my day", 1)], [consult("answered", { kind: "consult", outcome: "answered", text: "Plan B." })]));
  expect(await screen.findByText("Consulted Architect")).toBeTruthy();
  update(run([message("m1", "user", "Plan my day", 1)], [consult("answered", { kind: "consult", outcome: "failed", text: "The consulted Job failed" })]));
  expect(await screen.findByText("Architect gave no answer")).toBeTruthy();
});

test("a consult whose Job, or one that works for it, waits for the reader's answer says so and opens the question; another consult doesn't", async () => {
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_2", name: "Architect" }), agentRow({ id: "agent_3", name: "Surveyor" })]);
  fake.questions.list.mockResolvedValue([questionRow({ id: "q_own" }), questionRow({ id: "q_deep", runId: "run_3", consults: ["q_between", "q1"] })]);
  const consult = (id: string, agentId: string, status = "pending") =>
    question(id, 2, {
      status,
      payload: { kind: "consult", agentId, question: "Which plan?" },
      answer: status === "pending" ? null : { kind: "consult", outcome: "answered" },
    });
  const { update } = mount(run([], [consult("q1", "agent_2"), consult("q2", "agent_3")]));
  expect(await screen.findByText(/^Architect is waiting for an answer\./)).toBeTruthy();
  expect(screen.getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["Open the question", "/inbox?item=q_deep"]]);
  expect(screen.getByText("Consulting Surveyor…")).toBeTruthy();
  // Over, it says only how it ended, whatever the last list read held.
  update(run([], [consult("q1", "agent_2", "answered"), consult("q2", "agent_3")]));
  expect(await screen.findByText("Consulted Architect")).toBeTruthy();
  expect(screen.queryByRole("link")).toBeNull();
});

test("the thread is in French: the invitation, a consult, an answer and the copy action", () => {
  fake.agents.list.mockResolvedValue([]);
  const view = (snap: RunSnapshot) => (
    <I18nextProvider i18n={createI18n("fr")}>
      <QueryClientProvider client={new QueryClient()}>
        <ChatThread run={snap} chatStepId="s_chat" canSend onSend={async () => {}} />
      </QueryClientProvider>
    </I18nextProvider>
  );
  const { unmount } = render(view(run([])));
  expect(screen.getByText("Dites bonjour pour commencer.")).toBeTruthy();
  unmount();
  render(
    view(
      run(
        [message("m1", "assistant", "Bonjour", 1)],
        [question("q1", 2, { status: "answered", answer: { kind: "choice", answers: { "Who is it for?": ["Me", "You"] } } })],
      ),
    ),
  );
  expect(screen.getByRole("button", { name: "Copier le message" })).toBeTruthy();
  expect(screen.getByText("Vous avez répondu Me et You")).toBeTruthy();
});

const worked = { name: /^Worked for/ };

test("a turn's work folds into one quiet line; its answer and a question stay outside it", async () => {
  const rows = (answer: string) => [
    message("m0", "user", "Go", 0),
    message("m1", "assistant", "Let me look.", 1),
    message("m2", "tool", "Read", 2),
    message("m3", "tool", "Bash", 3),
    message("m4", "assistant", answer, 74),
  ];
  const { user, update } = mount(run(rows("Here is the result."), [question("q1", 75)]));
  const toggle = screen.getByRole("button", worked);
  expect(toggle.textContent).toBe("Worked for 1 min 14 s");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  // Collapsed: the line only. The answer and the question are always there.
  expect(screen.queryByText("Let me look.")).toBeNull();
  expect(screen.queryByText("Read")).toBeNull();
  expect(screen.getByText("Here is the result.")).toBeTruthy();
  expect(screen.getByText("Who is it for?")).toBeTruthy();
  await user.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("Let me look.")).toBeTruthy();
  expect(screen.getByText("Read 1 file and ran 1 command")).toBeTruthy();
  expect(screen.getByText("Read")).toBeTruthy();
  expect(screen.getByText("Bash")).toBeTruthy();
  // The answer is not part of the disclosure.
  const disclosure = document.getElementById(toggle.getAttribute("aria-controls")!)!;
  expect(disclosure.contains(screen.getByText("Let me look."))).toBe(true);
  expect(disclosure.contains(screen.getByText("Here is the result."))).toBe(false);
  // A later update keeps it open.
  update(run(rows("Here is the result, updated."), [question("q1", 75)]));
  expect(screen.getByRole("button", worked).getAttribute("aria-expanded")).toBe("true");
  await user.click(screen.getByRole("button", worked));
  expect(screen.queryByText("Read")).toBeNull();
  expect(screen.getByText("Here is the result, updated.")).toBeTruthy();
});

test("a call's row opens to what it was given; a long value shows its start, the rest a click away; an older row has nothing to open", async () => {
  const content = "line\n".repeat(20) + "x".repeat(500);
  const { user } = mount(
    run([
      message("m0", "user", "Go", 0),
      {
        ...message("m1", "tool", "Bash", 1),
        args: [
          { name: "command", value: "pnpm test" },
          { name: "description", value: "Run the tests" },
        ],
      },
      {
        ...message("m2", "tool", "Write", 2),
        args: [
          { name: "file_path", value: "/work/notes.md" },
          { name: "content", value: content, cut: true },
        ],
      },
      message("m3", "tool", "Read", 3),
      message("m4", "assistant", "Done.", 74),
    ]),
  );
  await user.click(screen.getByRole("button", worked));
  // Collapsed, each says what it did on its line.
  const bash = screen.getByRole("button", { name: /^Bash\s*pnpm test/ });
  expect(bash.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("Run the tests")).toBeNull();
  await user.click(bash);
  expect(bash.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("description")).toBeTruthy();
  expect(screen.getByText("Run the tests")).toBeTruthy();
  // Rows open on their own.
  await user.click(screen.getByRole("button", { name: /^Write\s*\/work\/notes\.md/ }));
  expect(bash.getAttribute("aria-expanded")).toBe("true");
  const showAll = screen.getByRole("button", { name: "Show all · 600 characters" });
  expect(screen.queryByText("Dispand kept the first 600 characters.")).toBeNull();
  await user.click(showAll);
  expect(showAll.textContent).toBe("Show less");
  expect(document.getElementById(showAll.getAttribute("aria-controls")!)!.textContent).toBe(content);
  expect(screen.getByText("Dispand kept the first 600 characters.")).toBeTruthy();
  // A row from before arguments were kept is its name alone.
  expect(screen.getByText("Read").closest("button")).toBeNull();
});

test("a turn shows when it ended beside its answer's Copy, the full time on hover, and its work runs to that end", async () => {
  const ended = (when: Date) =>
    run([message("m0", "user", "Go", 0), message("m1", "tool", "Bash", 1), { ...message("m2", "assistant", "Done.", 74), endedAt: when }]);
  const { update } = mount(ended(at(80)));
  expect(screen.getByRole("button", worked).textContent).toBe("Worked for 1 min 20 s");
  const time = document.querySelector("time")!;
  expect(time.getAttribute("datetime")).toBe(at(80).toISOString());
  // In the page's time zone, as the reader's clock says it.
  const local = { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" } as const;
  expect(time.textContent).toBe(`Ended ${new Intl.DateTimeFormat("en", local).format(at(80))}`);
  expect(time.getAttribute("title")).toBe(new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "medium" }).format(at(80)));
  // Today: its time alone.
  const now = new Date();
  update(ended(now));
  expect(document.querySelector("time")!.textContent).toBe(`Ended ${new Intl.DateTimeFormat("en", { timeStyle: "short" }).format(now)}`);
  // Not ended yet: nothing.
  update(run([message("m0", "user", "Go", 0), message("m2", "assistant", "Done.", 74)]));
  expect(document.querySelector("time")).toBeNull();
});

test("a skill search's row is whole, never clipped, and opens to every word it sent", async () => {
  const text = 'skills_search: "code review", "release notes"';
  const queries = '[\n  "code review",\n  "release notes"\n]';
  const { user } = mount(
    run([
      message("m0", "user", "Go", 0),
      { ...message("m1", "tool", text, 1), args: [{ name: "queries", value: queries }] },
      message("m2", "assistant", "Done.", 2),
    ]),
  );
  await user.click(screen.getByRole("button", worked));
  // Nor anything around it, up to the page.
  for (let el: HTMLElement | null = screen.getByText(text); el; el = el.parentElement) expect(el.className).not.toMatch(/truncate|line-clamp|overflow-hidden/);
  await user.click(screen.getByText(text).closest("button")!);
  expect(screen.getByText("queries").nextElementSibling!.textContent).toBe(queries);
});

test("words with no work before them have no line", () => {
  mount(run([message("m0", "user", "Hi", 0), message("m1", "assistant", "Hello", 1)]));
  expect(screen.queryByRole("button", worked)).toBeNull();
});

test("while the agent works, a line counts up from the turn's stored start, and is not announced every second", () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    vi.setSystemTime(at(32));
    const live = (...rows: ReturnType<typeof message>[]) =>
      ({
        ...run([message("m0", "user", "Go", 0), ...rows]),
        steps: [{ id: "s_chat", status: "running", turnStatus: "running", startedAt: at(0) }],
      }) as unknown as RunSnapshot;
    const { update } = mount(live());
    // Nothing said yet: the line alone. Its count is for the eyes (hidden from the thread's live region); a word says it started.
    expect(document.querySelector("svg[data-stem]")).toBeNull();
    expect(screen.getByText("Thinking for 32 s").getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByText("Thinking").className).toContain("sr-only");
    expect(screen.queryByRole("button", worked)).toBeNull();
    act(() => void vi.advanceTimersByTime(1000));
    expect(screen.getByText("Thinking for 33 s")).toBeTruthy();
    // The agent's steps show under it as they come, and the minutes follow.
    update(live(message("m1", "tool", "Read", 5)));
    act(() => void vi.advanceTimersByTime(60_000));
    expect(screen.getByText("Thinking for 1 min 33 s")).toBeTruthy();
    expect(screen.getByText("Read")).toBeTruthy();
    // Done: the same turn is a line that stays at the time of its last row.
    update({
      ...live(message("m1", "tool", "Read", 5), message("m2", "assistant", "Done.", 40)),
      steps: [{ id: "s_chat", status: "running", turnStatus: "idle", startedAt: at(0) }],
    } as RunSnapshot);
    expect(screen.queryByText(/^Thinking/)).toBeNull();
    expect(screen.getByRole("button", worked).textContent).toBe("Worked for 40 s");
    expect(screen.getByText("Done.")).toBeTruthy();
    act(() => void vi.advanceTimersByTime(60_000));
    expect(screen.getByRole("button", worked).textContent).toBe("Worked for 40 s");
  } finally {
    vi.useRealTimers();
  }
});

test("only a live Stem reply thinks, shows tool activity and settles on the end time, once", () => {
  const request = message("m0", "user", "Go", 0);
  const read = message("m1", "tool", "Read", 5);
  const reply = { ...message("m2", "assistant", "Done.", 10), endedAt: at(11) };
  const client = new QueryClient();
  const view = (turnStatus: "running" | "idle", rows: unknown[], stoppedTurn?: string, status = "running") => {
    const snap = run([request, ...rows], [], status);
    Object.assign(snap.steps[0]!, { turnId: "turn", turnStatus, startedAt: at(0) });
    return (
      <QueryClientProvider client={client}>
        <ChatThread stem run={snap} chatStepId="s_chat" canSend onSend={async () => {}} stoppedTurn={stoppedTurn} />
      </QueryClientProvider>
    );
  };
  const mark = () => document.querySelector("svg[data-stem]");
  const { rerender, unmount } = render(view("running", []));
  expect(mark()?.getAttribute("data-stem")).toBe("thinking");
  expect(screen.getByText("Thinking").className).toContain("sr-only");
  expect(screen.getByText(/^Thinking for/).getAttribute("aria-hidden")).toBe("true");
  rerender(view("running", [read]));
  expect(mark()?.getAttribute("data-stem")).toBe("working");
  expect(screen.getByText("Working").className).toContain("sr-only");
  expect(screen.getByText(/^Working for/).getAttribute("aria-hidden")).toBe("true");
  expect(screen.queryByText(/^Thinking/)).toBeNull();
  rerender(view("idle", [read, reply]));
  expect(screen.queryByText(/^Working/)).toBeNull();
  const done = mark();
  expect(done?.getAttribute("data-stem")).toBe("done");
  rerender(view("idle", [read, reply]));
  expect(mark()).toBe(done);
  rerender(view("idle", [read, reply], undefined, "waiting"));
  rerender(view("idle", [read, reply]));
  expect(mark()).toBeNull();
  unmount();
  const history = render(view("idle", [read, reply]));
  expect(mark()).toBeNull();
  history.rerender(view("running", [read]));
  history.rerender(view("idle", [read, reply], "turn"));
  expect(mark()).toBeNull();
  history.rerender(view("running", [read]));
  history.rerender(view("idle", [read, reply], undefined, "failed"));
  expect(mark()).toBeNull();
});

test("a call's row opened while the agent works stays open, focused, when the turn ends; untouched work folds away", async () => {
  const bash = { ...message("m1", "tool", "Bash", 5), args: [{ name: "command", value: "pnpm test" }] };
  const live = (turnStatus: string, ...rows: unknown[]) =>
    ({
      ...run([message("m0", "user", "Go", 0), bash, ...rows]),
      steps: [{ id: "s_chat", status: "running", turnStatus, startedAt: at(0) }],
    }) as unknown as RunSnapshot;
  const { user, update } = mount(live("running"));
  const row = screen.getByRole("button", { name: /^Bash\s*pnpm test/ });
  await user.click(row);
  expect(document.activeElement).toBe(row);
  update(live("idle", message("m2", "assistant", "Done.", 40)));
  expect(screen.getByRole("button", worked).getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(row);
  expect(row.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("command")).toBeTruthy();
  // The same turn, nobody in its steps: folded, as before.
  cleanup();
  mount(live("running")).update(live("idle", message("m2", "assistant", "Done.", 40)));
  expect(screen.getByRole("button", worked).getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("button", { name: /^Bash/ })).toBeNull();
});

test("work under the pointer as its turn ends folds once the pointer leaves its message, so the answer stays where it is aimed at", () => {
  const live = (turnStatus: string, ...rows: unknown[]) =>
    ({
      ...run([message("m0", "user", "Go", 0), message("m1", "tool", "Read", 5), ...rows]),
      steps: [{ id: "s_chat", status: "running", turnStatus, startedAt: at(0) }],
    }) as unknown as RunSnapshot;
  const { update } = mount(live("running", message("m2", "assistant", "Done.", 40)));
  const message_ = screen.getByText("Done.").closest("[data-message-id]")!;
  const matches = Element.prototype.matches;
  const hover = vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
    return selector === ":hover" ? this === message_ : matches.call(this, selector);
  });
  try {
    update(live("idle", message("m2", "assistant", "Done.", 40)));
    expect(screen.getByRole("button", worked).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Read")).toBeTruthy();
    act(() => void message_.dispatchEvent(new Event("pointerleave")));
    expect(screen.getByRole("button", worked).getAttribute("aria-expanded")).toBe("false");
    // A turn ended long before, under the pointer as it shows: folded.
    cleanup();
    mount(live("idle", message("m2", "assistant", "Done.", 40)));
    expect(screen.getByRole("button", worked).getAttribute("aria-expanded")).toBe("false");
  } finally {
    hover.mockRestore();
  }
  // A finger down on the answer, which a touch screen may not call `:hover` but `:active`: held until the tap is over.
  cleanup();
  const touch = mount(live("running", message("m2", "assistant", "Done.", 40)));
  const tapped = screen.getByText("Done.").closest("[data-message-id]")!;
  const active = vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
    return selector === ":active" ? this === tapped : matches.call(this, selector);
  });
  try {
    touch.update(live("idle", message("m2", "assistant", "Done.", 40)));
    expect(screen.getByRole("button", worked).getAttribute("aria-expanded")).toBe("true");
    act(() => void tapped.dispatchEvent(new Event("pointerleave")));
    expect(screen.getByRole("button", worked).getAttribute("aria-expanded")).toBe("false");
  } finally {
    active.mockRestore();
  }
});

test("a failed consult remains visible between separate turns of work", async () => {
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_2", name: "Architect" })]);
  mount(
    run(
      [message("m1", "tool", "Read", 1), message("m2", "tool", "Search", 2), message("m3", "tool", "Write", 4), message("m4", "tool", "Inspect", 5)],
      [
        question("q1", 3, {
          status: "answered",
          payload: { kind: "consult", agentId: "agent_2", question: "Which plan?" },
          answer: { kind: "consult", outcome: "failed", text: "The consulted Job failed" },
        }),
      ],
    ),
  );
  expect(await screen.findByText("Architect gave no answer")).toBeTruthy();
  expect(screen.getAllByRole("button", worked)).toHaveLength(2);
});

test("saved record results stay visible between routine traces and render untrusted values as text", async () => {
  const saved = {
    ...message("record", "tool", "rows_get", 3),
    result: {
      toolCallId: "call_1",
      turnId: "turn_1",
      args: { id: "row_1" },
      record: {
        kind: "record",
        tableId: "table_1",
        rowId: "row_1",
        fields: [
          { id: "name", name: "<img src=x onerror=alert(1)>", type: "text", value: "<script>alert(1)</script>" },
          { id: "link", name: "Website", type: "url", value: "javascript:alert(1)" },
          { id: "count", name: "Count", type: "number", value: 0 },
          { id: "active", name: "Active", type: "checkbox", value: false },
          { id: "missing", name: "Related record", type: "reference", value: null },
          { id: "files", name: "Files", type: "attachment", value: ["report.pdf", "notes.txt"] },
        ],
      },
    },
  };
  const snap = run([
    message("t1", "tool", "Read", 1),
    message("t2", "tool", "Search", 2),
    saved,
    message("t3", "tool", "Inspect", 4),
    message("t4", "tool", "Check", 5),
  ]);
  const { user } = mount(snap);
  expect(screen.getAllByRole("button", worked)).toHaveLength(2);
  const toggle = screen.getByRole("button", { name: "Record result" });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("<script>alert(1)</script>")).toBeTruthy();
  expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeTruthy();
  expect(screen.getByText("javascript:alert(1)")).toBeTruthy();
  expect(screen.getByText("0")).toBeTruthy();
  expect(screen.getByText("No")).toBeTruthy();
  expect(screen.getByText("Empty")).toBeTruthy();
  expect(screen.getByText(/report.pdf/).textContent).toBe("report.pdf\nnotes.txt");
  expect(document.querySelector("script, img, a[href]")).toBeNull();
  toggle.focus();
  await user.keyboard("{Enter}");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await user.keyboard(" ");
  expect(screen.getByText("<script>alert(1)</script>")).toBeTruthy();
  cleanup();
  render(<ChatTranscript messages={snap.messages} />);
  expect(screen.getByText("<script>alert(1)</script>")).toBeTruthy();
  expect(fake.questions.answer).not.toHaveBeenCalled();
  expect(fake.agents.list).not.toHaveBeenCalled();
  expect(fake.jobs.consults).not.toHaveBeenCalled();
});

test("old rows_get traces remain readable and an empty saved record is explicit", () => {
  mount(
    run([
      message("old", "tool", "rows_get", 1),
      {
        ...message("new", "tool", "rows_get", 2),
        result: {
          toolCallId: "call_1",
          turnId: "turn_1",
          args: { id: "row_1" },
          record: { kind: "record", tableId: "table_1", rowId: "row_1", fields: [] },
        },
      },
    ]),
  );
  expect(screen.getByRole("button", worked)).toBeTruthy();
  expect(screen.getByText("This record has no saved fields.")).toBeTruthy();
});

test("read-only transcripts use the same work disclosure", async () => {
  const user = userEvent.setup();
  render(
    <ChatTranscript
      messages={[message("m1", "tool", "Read", 1), message("m2", "tool", "Search", 2), message("m3", "assistant", "The result.", 3)] as RunSnapshot["messages"]}
    />,
  );
  expect(screen.getByText("The result.")).toBeTruthy();
  expect(screen.queryByText("Search")).toBeNull();
  await user.click(screen.getByRole("button", worked));
  expect(screen.getByText("Read")).toBeTruthy();
  expect(screen.getByText("Search")).toBeTruthy();
});

test("a press keeps what it pressed under the pointer while the thread changes, until it ends", async () => {
  mount(run([message("m0", "user", "Go", 0), message("m1", "assistant", "Done.", 5)]));
  const pressed = screen.getByText("Done.");
  const thread = pressed.closest<HTMLElement>("[aria-live=polite]")!;
  const jump = screen.getByRole("button", { name: "Jump to latest message", hidden: true });
  let top = 100;
  vi.spyOn(pressed, "getBoundingClientRect").mockImplementation(() => ({ top }) as DOMRect);
  const pointer = (type: string, init: { clientX?: number; clientY?: number } = {}) => {
    const event = new MouseEvent(type, { bubbles: true, button: 0, ...init });
    Object.defineProperty(event, "isPrimary", { value: true });
    return event;
  };
  const press = () => act(() => void pressed.dispatchEvent(pointer("pointerdown", { clientX: 10, clientY: 10 })));
  // What the thread shows changes: moved 30 px down, it scrolls 30 px to bring it back.
  const changes = async (by: number) => {
    top += by;
    thread.append(document.createElement("p"));
    await act(async () => {});
  };

  press();
  expect(jump.className).toContain("invisible");
  await changes(30);
  expect(thread.scrollTop).toBe(30);
  top -= 30;
  // A move of the pointer past a few pixels is a drag: the thread lets go.
  act(() => void window.dispatchEvent(pointer("pointermove", { clientX: 30, clientY: 10 })));
  expect(jump.className).not.toContain("invisible");
  await changes(20);
  expect(thread.scrollTop).toBe(30);
  top -= 20;

  // A wheel, the window's focus leaving, the page hidden, a cancelled pointer: each ends the press.
  for (const end of [
    () => thread.dispatchEvent(new Event("wheel")),
    () => window.dispatchEvent(new Event("blur")),
    () => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValueOnce("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    },
    () => window.dispatchEvent(pointer("pointercancel")),
  ]) {
    press();
    act(end);
    expect(jump.className).not.toContain("invisible");
  }

  // Released, it lets go once the click is through.
  press();
  act(() => void window.dispatchEvent(pointer("pointerup")));
  expect(jump.className).toContain("invisible");
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(jump.className).not.toContain("invisible");

  // Held on, it lets go after a second.
  press();
  await act(() => new Promise((resolve) => setTimeout(resolve, 1100)));
  expect(jump.className).not.toContain("invisible");
});

test("a mouse's release on the control it pressed is that control's click, even when the browser drops it", async () => {
  mount(run([message("m0", "user", "Go", 0), message("m1", "assistant", "Done.", 5)]));
  const control = screen.getAllByRole("button", { name: "Copy message" }).at(-1)!;
  const clicks = vi.spyOn(control, "click").mockImplementation(() => {});
  const pointer = (type: string, pointerType = "mouse") => {
    const event = new MouseEvent(type, { bubbles: true, button: 0 });
    Object.defineProperties(event, { isPrimary: { value: true }, pointerType: { value: pointerType } });
    return event;
  };
  const release = async (pointerType?: string, click = false) => {
    act(() => void control.dispatchEvent(pointer("pointerdown")));
    act(() => void control.dispatchEvent(pointer("pointerup", pointerType)));
    if (click) act(() => void control.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  };

  // Its click dropped (what holds it was taken out and put back meanwhile): the control is clicked once.
  await release();
  expect(clicks).toHaveBeenCalledTimes(1);
  // Its click came: never a second one.
  await release("mouse", true);
  expect(clicks).toHaveBeenCalledTimes(1);
  // A touch's click comes from its tap, later: it isn't made here.
  await release("touch");
  expect(clicks).toHaveBeenCalledTimes(1);
});
