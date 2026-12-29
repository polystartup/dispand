// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
type Question = import("../../test/fake-api.ts").Outputs["questions"]["list"][number];
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: () => unknown }) => ({ options, useSearch: () => ({}), useNavigate: () => vi.fn() }),
  Link: ({ children }: { children: unknown }) => <a href="/">{children as string}</a>,
  retainSearchParams: () => () => ({}),
}));
const { Route } = await import("../../routes/_app.inbox.tsx");

/** What the page watches, and the browser's word that it is on screen. */
let watched: { target: Element; tell: (entries: unknown[]) => void }[] = [];
const scrollTo = (el: Element) =>
  act(() => {
    for (const { target, tell } of watched.filter((w) => el.contains(w.target))) tell([{ target, isIntersecting: true }]);
  });

beforeEach(() => {
  watched = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private tell: (entries: unknown[]) => void) {}
      observe(target: Element) {
        watched.push({ target, tell: this.tell });
      }
      disconnect() {
        watched = watched.filter((w) => w.tell !== this.tell);
      }
    },
  );
  fake.agents.list.mockResolvedValue([]);
  fake.runs.failures.mockResolvedValue([]);
  fake.questions.notices.mockResolvedValue([]);
  fake.questions.setups.mockResolvedValue([]);
  fake.questions.pageRequests.mockResolvedValue([]);
  fake.questions.stuck.mockResolvedValue({ signIns: [], runners: [], polls: [] });
  fake.notes.list.mockResolvedValue([]);
  fake.push.list.mockResolvedValue({ devices: [] } as never);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

const approval = (n: number, over: Partial<Question> = {}): Question => ({
  id: `q_${n}`,
  runId: `run_${n}`,
  stepRunId: `s_${n}`,
  placement: "notifications",
  // The first is the newest.
  createdAt: new Date(Date.UTC(2026, 11, 20, 12, 59 - n)),
  orphaned: false,
  workflow: null,
  agent: { id: "agent_support", name: "Support agent" },
  trigger: null,
  cause: null,
  outcome: null,
  soFar: { tools: [], others: 0 },
  run: { id: `run_${n}` },
  step: { name: "Support agent" },
  kind: "approval",
  status: "pending",
  payload: { kind: "permission", toolName: "mcp__gmail__send_message", input: { to: `person${n}@example.com` }, canAlwaysAllow: false },
  answer: null,
  answeredAt: null,
  answeredBy: null,
  proposal: null,
  escalation: null,
  consultRunId: null,
  consults: [],
  about: { tool: "Gmail", action: "send_message", description: "Sends a message.", toolId: "tool_gmail" },
  proposalId: null,
  publish: null,
  rootId: null,
  update: null,
  trial: false,
  ...over,
});
const several = (n: number) => Array.from({ length: n }, (_, i) => approval(i + 1));

function mount(...lists: Question[][]) {
  for (const list of lists.slice(0, -1)) fake.questions.list.mockResolvedValueOnce(list);
  fake.questions.list.mockResolvedValue(lists.at(-1)!);
  const Page = (Route as unknown as { options: { component: () => React.JSX.Element } }).options.component;
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
  return client;
}
const group = (name: string) => screen.findByRole("group", { name });
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });

test("waiting Approvals of the same agent and action wait under one heading, each still its full card", async () => {
  mount(several(4));
  const g = await group("4 waiting: Gmail send_message, by Support agent");
  const cards = within(g).getAllByRole("article");
  expect(cards).toHaveLength(4);
  for (const [i, card] of cards.entries()) {
    expect(within(card).getByLabelText("Tool input").textContent).toContain(`person${i + 1}@example.com`);
    expect(within(card).getByRole("button", { name: "Allow" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Deny" })).toBeTruthy();
  }
  // The group's buttons come right after its title, before any card's.
  expect(
    within(g)
      .getAllByRole("button")
      .slice(0, 2)
      .map((b) => b.textContent),
  ).toEqual(["Allow these 4", "Decline these 4"]);
});

test("another agent's, another action's, and what is no installed tool's call are never grouped", async () => {
  const words = { kind: "permission" as const, toolName: "request_approval", input: { message: "Go on?" }, canAlwaysAllow: false };
  const bash = { kind: "permission" as const, toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false };
  const proposal = { id: "prop_1", status: "asked" as const, items: [], names: {} } as unknown as Question["proposal"];
  mount([
    approval(1),
    approval(2, { agent: { id: "agent_sales", name: "Sales agent" } }),
    approval(3, { about: { tool: "Gmail", action: "delete_message", description: "", toolId: "tool_gmail" } }),
    // Two of each: an agent's request in its words, a proposal, a CLI's own tool, a checkpoint.
    ...[4, 5].map((n) => approval(n, { about: null, payload: words })),
    ...[6, 7].map((n) => approval(n, { about: null, payload: words, proposalId: "prop_1", proposal })),
    ...[8, 9].map((n) => approval(n, { about: null, payload: bash })),
    ...[10, 11].map((n) => approval(n, { about: null, rootId: "root_1", payload: { ...words, toolName: "checkpoint" } })),
    // Two of a trial, whose cards say that a yes is for real.
    ...[14, 15].map((n) => approval(n, { trial: true })),
    // Two publish_branch calls whose pushes are gone, which offer only Deny.
    ...[16, 17].map((n) =>
      approval(n, { about: { tool: "GitHub", action: "publish_branch", description: "", toolId: "tool_github" }, publish: { gone: true } }),
    ),
    // One of an agent the reader can't open, and one already answered.
    approval(12, { agent: { id: null, name: "Support agent" } }),
    approval(13, { status: "answered", answer: { kind: "permission", decision: "allow" }, answeredAt: new Date(), yoursToConsent: true }),
  ]);
  expect(await screen.findAllByRole("article")).toHaveLength(17);
  expect(screen.queryByRole("group", { name: /waiting/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /these/ })).toBeNull();
});

test("the group's buttons wait until every card was on screen, top and bottom", async () => {
  mount(several(2));
  const g = await group("2 waiting: Gmail send_message, by Support agent");
  expect(button("Allow these 2").disabled).toBe(true);
  expect(button("Decline these 2").disabled).toBe(true);
  expect(within(g).getByText("Look at all 2 first, scrolling long inputs to their end: the buttons work once each was on screen.")).toBeTruthy();
  const [first, second] = within(g).getAllByRole("listitem");
  scrollTo(first!);
  expect(button("Allow these 2").disabled).toBe(true);
  // Only the top of the second.
  scrollTo(second!.querySelector("[data-edge]")!);
  expect(button("Allow these 2").disabled).toBe(true);
  scrollTo(second!);
  expect(button("Allow these 2").disabled).toBe(false);
  expect(button("Decline these 2").disabled).toBe(false);
});

test("a group of folded merge cards waits for each card's end, as any other card", async () => {
  const head = "9f8e7d6".padEnd(40, "0");
  const merge = (n: number) => {
    const input = { repository: "acme/api", pull_request: n, head, base: "main" };
    return approval(n, {
      payload: { kind: "permission", toolName: "mcp__job_tools__github_queue_merge", input, canAlwaysAllow: false },
      about: { tool: "GitHub", action: "queue_merge", description: "Merges a pull request.", toolId: "tool_github" },
      merge: { repository: "acme/api", pullRequest: n, head, base: "main", unread: "unreadable" },
    });
  };
  mount([merge(1), merge(2)]);
  const g = await group("2 waiting: GitHub queue_merge, by Support agent");
  const [first, second] = within(g).getAllByRole("listitem");
  expect(within(g).queryByLabelText("Tool input")).toBeNull();
  scrollTo(first!);
  // Only the top of the second.
  scrollTo(second!.querySelector("[data-edge]")!);
  expect(button("Allow these 2").disabled).toBe(true);
  scrollTo(second!);
  expect(button("Allow these 2").disabled).toBe(false);
});

test("one that arrives after the others were seen disables the buttons until it was seen too, and keeps what was typed", async () => {
  const client = mount([approval(2)], [approval(1), approval(2)]);
  await userEvent.type(await screen.findByLabelText("Message to the agent"), "Not today");
  await act(() => client.invalidateQueries());
  const g = await group("2 waiting: Gmail send_message, by Support agent");
  const [added, before] = within(g).getAllByRole("listitem");
  expect(within(before!).getByLabelText<HTMLTextAreaElement>("Message to the agent").value).toBe("Not today");
  // The one typed on is left out: the buttons wait for the one that arrived.
  scrollTo(before!);
  expect(button("Allow the other one").disabled).toBe(true);
  await userEvent.clear(within(before!).getByLabelText("Message to the agent"));
  expect(button("Allow these 2").disabled).toBe(true);
  scrollTo(added!);
  expect(button("Allow these 2").disabled).toBe(false);
});

test("allowing a group answers each, and the summary names each one that wasn't and why", async () => {
  const asked = several(4);
  const done = asked.map((q) => ({
    ...q,
    status: "answered" as const,
    answer: { kind: "permission" as const, decision: "allow" as const },
    answeredAt: new Date(),
  }));
  mount(asked, done);
  fake.questions.answerTogether.mockResolvedValue([
    { questionId: "q_1", result: "answered" },
    { questionId: "q_2", result: "alreadyAnswered" },
    { questionId: "q_3", result: "answered" },
    { questionId: "q_4", result: "expired" },
  ]);
  scrollTo(await group("4 waiting: Gmail send_message, by Support agent"));
  await userEvent.click(button("Allow these 4"));
  expect(fake.questions.answerTogether.mock.calls[0]![0]).toEqual({ questionIds: ["q_1", "q_2", "q_3", "q_4"], decision: "allow" });
  const summary = (await screen.findByText("Allowed 2. 1 was already answered. 1 expired.")).parentElement!;
  const failed = within(summary).getAllByRole("listitem");
  expect(failed.map((li) => li.textContent)).toEqual([
    expect.stringMatching(/^Already answered: .*person2@example\.com/),
    expect.stringMatching(/^Expired: .*person4@example\.com/),
  ]);
  // The buttons are gone: focus is on what they did.
  await waitFor(() => expect(document.activeElement).toBe(summary));
  expect(screen.queryByRole("group", { name: /waiting/ })).toBeNull();
});

test("the summary still shows when the list, read again as the answers land, lost the group before they came back", async () => {
  const client = mount(several(2), []);
  let answered: (results: { questionId: string; result: "answered" | "expired" }[]) => void = () => {};
  fake.questions.answerTogether.mockReturnValue(new Promise((resolve) => (answered = resolve)));
  scrollTo(await group("2 waiting: Gmail send_message, by Support agent"));
  await userEvent.click(button("Allow these 2"));
  await act(() => client.invalidateQueries());
  await waitFor(() => expect(screen.queryByRole("article")).toBeNull());
  await act(async () =>
    answered([
      { questionId: "q_1", result: "answered" },
      { questionId: "q_2", result: "expired" },
    ]),
  );
  expect(await screen.findByText("Allowed 1. 1 expired.")).toBeTruthy();
  expect(screen.getByText(/^Expired: .*person2@example\.com/)).toBeTruthy();
});

test("declining a group says so, and a refusal of the whole group is told above its cards", async () => {
  mount(several(2), several(2), []);
  fake.questions.answerTogether.mockRejectedValueOnce(new Error("These can't be answered together.")).mockResolvedValue([
    { questionId: "q_1", result: "answered" },
    { questionId: "q_2", result: "answered" },
  ]);
  scrollTo(await group("2 waiting: Gmail send_message, by Support agent"));
  await userEvent.click(button("Decline these 2"));
  expect((await screen.findByRole("alert")).textContent).toBe("These can't be answered together.");
  await userEvent.click(button("Decline these 2"));
  expect(fake.questions.answerTogether.mock.calls[1]![0]).toEqual({ questionIds: ["q_1", "q_2"], decision: "deny" });
  expect(await screen.findByText("Declined 2.")).toBeTruthy();
});

test("more than 10 show 10, and the buttons answer only those", async () => {
  mount(several(14));
  const g = await group("14 waiting: Gmail send_message, by Support agent");
  expect(within(g).getByText("Showing 10 of 14")).toBeTruthy();
  expect(within(g).getAllByRole("article")).toHaveLength(10);
  scrollTo(g);
  fake.questions.answerTogether.mockResolvedValue([]);
  await userEvent.click(button("Allow these 10"));
  expect(fake.questions.answerTogether.mock.calls[0]![0].questionIds).toEqual(Array.from({ length: 10 }, (_, i) => `q_${i + 1}`));
});

test("a card with a reply started or Remember changed is left out of the group until it is put back", async () => {
  const remember = { scopes: ["run" as const], label: "Gmail: send_message" };
  mount(several(3).map((q) => ({ ...q, remember })));
  const g = await group("3 waiting: Gmail send_message, by Support agent");
  scrollTo(g);
  fake.questions.answerTogether.mockResolvedValue([]);
  const [first, second, third] = within(g).getAllByRole("article");
  const reply = (card: HTMLElement) => within(card).getByLabelText<HTMLTextAreaElement>("Message to the agent");

  await userEvent.type(reply(second!), "Not today");
  expect(within(g).getByText("1 left for you to answer: you started a reply on it.")).toBeTruthy();
  expect(reply(second!).value).toBe("Not today");
  expect(within(second!).getByRole("button", { name: "Allow" })).toBeTruthy();
  await userEvent.click(button("Allow these 2"));
  expect(fake.questions.answerTogether.mock.calls[0]![0]).toEqual({ questionIds: ["q_1", "q_3"], decision: "allow" });

  await userEvent.click(within(third!).getByLabelText("Remember this for this run only"));
  expect(within(g).getByText("2 left for you to answer: you started a reply on them.")).toBeTruthy();
  await userEvent.click(button("Decline the other one"));
  expect(fake.questions.answerTogether.mock.calls[1]![0]).toEqual({ questionIds: ["q_1"], decision: "deny" });

  // Every card left out: nothing for the group's buttons to answer.
  await userEvent.type(reply(first!), "Wait");
  expect(within(g).getByText("3 left for you to answer: you started a reply on them.")).toBeTruthy();
  expect(within(g).queryByRole("button", { name: /these|the other/ })).toBeNull();

  await userEvent.clear(reply(first!));
  await userEvent.clear(reply(second!));
  await userEvent.click(within(third!).getByLabelText("Just this call"));
  expect(within(g).queryByText(/left for you/)).toBeNull();
  await userEvent.click(button("Allow these 3"));
  expect(fake.questions.answerTogether.mock.calls[2]![0].questionIds).toEqual(["q_1", "q_2", "q_3"]);
});

test("while the group's answer is sent, the cards it answers can't be typed on, and one left out still can", async () => {
  mount(several(3));
  const g = await group("3 waiting: Gmail send_message, by Support agent");
  scrollTo(g);
  const cards = within(g).getAllByRole("listitem");
  const locked = () => cards.map((card) => card.closest("[inert]") !== null);
  const reply = within(cards[1]!).getByLabelText("Message to the agent");
  await userEvent.type(reply, "Not today");
  let fail: (error: Error) => void = () => {};
  fake.questions.answerTogether.mockReturnValue(new Promise((_, reject) => (fail = reject)));
  expect(locked()).toEqual([false, false, false]);
  await userEvent.click(button("Allow these 2"));
  await waitFor(() => expect(locked()).toEqual([true, false, true]));
  // Cleared to be written again, it isn't one of those sent.
  await userEvent.clear(reply);
  expect(locked()).toEqual([true, false, true]);
  await act(async () => fail(new Error("Not sent.")));
  await waitFor(() => expect(locked()).toEqual([false, false, false]));
});

test("what is left out of the group is announced politely, in a line there before it has words", async () => {
  mount(several(2));
  const g = await group("2 waiting: Gmail send_message, by Support agent");
  const status = within(g).getByRole("status");
  expect(status.textContent).toBe("");
  const reply = within(g).getAllByLabelText("Message to the agent")[0]!;
  await userEvent.type(reply, "Not today");
  expect(status.textContent).toBe("1 left for you to answer: you started a reply on it.");
  expect(document.activeElement).toBe(reply);
});

test("a card with a reply started stays shown, with its text, when newer ones fill the 10", async () => {
  const all = several(14);
  const client = mount(all.slice(4), all);
  const g = await group("10 waiting: Gmail send_message, by Support agent");
  const last = () => within(within(g).getAllByRole("article").at(-1)!).getByLabelText<HTMLTextAreaElement>("Message to the agent");
  await userEvent.type(last(), "Not today");
  await act(() => client.invalidateQueries());
  await group("14 waiting: Gmail send_message, by Support agent");
  expect(within(g).getAllByRole("article")).toHaveLength(10);
  expect(last().value).toBe("Not today");
  // Cleared, it stays where it is and is answered with the others.
  await userEvent.clear(last());
  scrollTo(g);
  fake.questions.answerTogether.mockResolvedValue([]);
  await userEvent.click(button("Allow these 10"));
  expect(fake.questions.answerTogether.mock.calls[0]![0].questionIds).toEqual([...all.slice(0, 9), all[13]!].map((q) => q.id));
});

test("a long tool input counts as seen once its end was shown inside its own box", async () => {
  const body = Array.from({ length: 80 }, (_, i) => `Line ${i + 1}`).join("\n");
  mount([approval(1), approval(2, { payload: { kind: "permission", toolName: "mcp__gmail__send_message", input: { body }, canAlwaysAllow: false } })]);
  const [first, second] = within(await group("2 waiting: Gmail send_message, by Support agent")).getAllByRole("listitem");
  scrollTo(first!);
  // The card's own top and bottom were on screen; the end of its input is still below the fold of its box.
  for (const edge of second!.querySelectorAll(":scope > [data-edge]")) scrollTo(edge);
  expect(button("Allow these 2").disabled).toBe(true);
  const box = within(second!).getByLabelText("Tool input");
  const end = box.querySelector("[data-edge]")!;
  expect(box.lastChild).toBe(end);
  scrollTo(end);
  expect(button("Allow these 2").disabled).toBe(false);
});

test("one answered on its card of a group, the next card takes the focus", async () => {
  mount(several(3), several(3).slice(1));
  const g = await group("3 waiting: Gmail send_message, by Support agent");
  fake.questions.answer.mockResolvedValue({ ok: true } as never);
  await userEvent.click(within(within(g).getAllByRole("article")[0]!).getByRole("button", { name: "Allow" }));
  await group("2 waiting: Gmail send_message, by Support agent");
  await waitFor(() => expect(document.activeElement).toBe(screen.getAllByRole("article")[0]));
  expect(document.activeElement!.closest("li")!.id).toBe("item-q_2");
});
