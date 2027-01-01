// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
type Notice = import("../../test/fake-api.ts").Outputs["questions"]["notices"][number];
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, search }: { children: unknown; to: string; search?: { plugin?: string } }) => (
    <a href={search?.plugin ? `${to}?plugin=${search.plugin}` : to}>{children as never}</a>
  ),
}));
const { NoticeItem, useChosen } = await import("./NoticeItem.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const reader = Intl.DateTimeFormat().resolvedOptions().timeZone;

const notice = (payload: Notice["notice"], answered = false): Notice => ({
  id: "q_notice",
  kind: "notice",
  status: answered ? "answered" : "pending",
  notice: payload,
  answer: answered ? { kind: "notice", action: "acknowledged" } : null,
  createdAt: new Date("2026-11-20T09:00:00Z"),
  answeredAt: answered ? new Date("2026-11-21T09:00:00Z") : null,
  answeredBy: answered ? { you: true, name: "Ada" } : null,
});

const show = (n: Notice, onDone?: (said: string) => void, language: "en" | "fr" = "en") =>
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={new QueryClient()}>
        <NoticeItem notice={n} onDone={onDone} />
      </QueryClientProvider>
    </I18nextProvider>,
  );

type Reached = Extract<Notice["notice"], { notice: "reached" }>;
const reached = (over: Partial<Reached> = {}): Reached => ({
  kind: "notice",
  notice: "reached",
  scope: "workspace",
  period: "month",
  start: "2026-12-01T00:00:00.000Z",
  end: "2027-01-01T00:00:00.000Z",
  timeZone: reader,
  reachedAt: "2026-12-04T14:00:00.000Z",
  budgetCents: 1000,
  amounts: { limitCents: 1000, estimatedMicros: 7_500_000, subscriptionMicros: 2_550_000, reserveMicros: 720_000 },
  ...over,
});

test("the notice of an automations hold says who held them and in which workspace, is acknowledged, and says once they are released", async () => {
  fake.questions.acknowledge.mockResolvedValue(undefined);
  const held = { ...notice({ kind: "notice", notice: "automationsHeld" }), heldBy: { name: "Léa", workspace: "Acme" } };
  show(held);
  expect(screen.getByRole("heading", { name: "Léa put every automation of Acme on hold." })).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Acknowledge" }));
  expect(fake.questions.acknowledge.mock.calls[0]![0]).toEqual({ questionId: held.id });
  cleanup();
  show({ ...held, heldBy: { name: null, workspace: "Acme" }, status: "answered", answer: { kind: "notice", action: "released" }, answeredAt: new Date() });
  expect(screen.getByRole("heading", { name: "Every automation of Acme was put on hold." })).toBeTruthy();
  expect(screen.getByText(/^Released/)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

test("an access item names the trigger and whom to ask, never an agent its reader may not open, offers no button, and says once access is back", () => {
  const source = { kind: "trigger", triggerId: "trg_1" } as const;
  const held = {
    ...notice({ kind: "notice", notice: "accessHeld", source, closed: "agent", openedAt: "2026-11-20T09:00:00.000Z" }),
    access: { name: "Morning mail", agent: null, ask: "Léa" },
  };
  show(held);
  expect(screen.getByRole("heading", { name: "“Morning mail” is waiting: you can no longer open its agent." })).toBeTruthy();
  expect(screen.getByText("Ask Léa for access.")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  cleanup();
  const workflow = {
    kind: "notice",
    notice: "accessHeld",
    source: { kind: "workflow", workflowId: "wf_1" },
    closed: "workflow",
    openedAt: "2026-11-20T09:00:00.000Z",
  } as const;
  show({ ...notice(workflow), access: { name: null, agent: null, ask: null } }, undefined, "fr");
  expect(screen.getByRole("heading", { name: "Un de vos workflows planifiés attend : vous ne pouvez plus l’ouvrir." })).toBeTruthy();
  expect(screen.getByText("Demandez l’accès à qui gère cet espace de travail.")).toBeTruthy();
  cleanup();
  show({ ...held, status: "answered", answer: { kind: "notice", action: "released" }, answeredAt: new Date() });
  expect(screen.getByText(/^Access is back: its work goes on\./)).toBeTruthy();
});

test("an access item's title says what its reader may no longer open, naming only what they may", () => {
  const trigger = { kind: "trigger", triggerId: "trg_1" } as const;
  const workflow = { kind: "workflow", workflowId: "wf_1" } as const;
  const cases = [
    [trigger, "account", { name: "Inbox poll" }, "“Inbox poll” is waiting: you can no longer use the tool account it reads."],
    [trigger, "account", {}, "One of your triggers is waiting: you can no longer use the tool account it reads."],
    [trigger, "trigger", {}, "One of your triggers is waiting: you can no longer open it."],
    [workflow, "agent", { name: "Weekly" }, "“Weekly” is waiting: you can no longer open an agent it uses."],
    [workflow, "agent", {}, "One of your scheduled workflows is waiting: you can no longer open it."],
    [trigger, "agent", {}, "One of your triggers is waiting: you can no longer open its agent."],
    [trigger, "agent", { name: "Morning mail", agent: "Clerk" }, "“Morning mail” is waiting: you can no longer open its agent, Clerk."],
  ] as const;
  for (const [source, closed, access, title] of cases) {
    show({
      ...notice({ kind: "notice", notice: "accessHeld", source, closed, openedAt: "2026-11-20T09:00:00.000Z" }),
      access: { name: null, agent: null, ask: null, ...access },
    });
    expect(screen.getByRole("heading", { name: title })).toBeTruthy();
    expect(screen.getByText("Ask a manager of this workspace for access.")).toBeTruthy();
    cleanup();
  }
});

test("the upgrade notice names the budget and the limit per Job, links to them and is acknowledged", async () => {
  fake.questions.acknowledge.mockResolvedValue(undefined);
  show(notice({ kind: "notice", notice: "upgrade", budgetCents: 5000, jobLimitCents: 500 }));
  const item = screen.getByRole("article", { name: "Notice: This workspace now has a monthly budget of $50" });
  expect(
    within(item).getByText("Its agents may now spend up to $50 a month, and $5 for each Job. When a limit is reached, the work pauses; none is lost."),
  ).toBeTruthy();
  expect(within(item).getByRole("link", { name: "Change the budget" })).toBeTruthy();
  await userEvent.click(within(item).getByRole("button", { name: "Acknowledge" }));
  expect(fake.questions.acknowledge).toHaveBeenCalledWith({ questionId: "q_notice" }, expect.anything());
});

test("a plugin scan's notice says what the scan found in fixed words, opens the plugin and is acknowledged", async () => {
  fake.questions.acknowledge.mockResolvedValue(undefined);
  const late = {
    ...notice({ kind: "notice", notice: "pluginScan", scan: "lateWarnings", count: 2 }),
    plugin: { id: "plugin_1", name: "Forge", by: { name: "Ada" }, withheld: false },
  };
  show(late);
  const item = screen.getByRole("article", { name: "Notice: Forge's scan found 2 warnings" });
  expect(within(item).getByText("Ada installed it before its scan finished. Read what the scan found and decide whether to keep it.")).toBeTruthy();
  expect(within(item).getByRole("link", { name: "Open the plugin" }).getAttribute("href")).toBe("/settings/plugins/installed?plugin=plugin_1");
  await userEvent.click(within(item).getByRole("button", { name: "Acknowledge" }));
  expect(fake.questions.acknowledge).toHaveBeenCalledWith({ questionId: "q_notice" }, expect.anything());
  cleanup();

  const malware = {
    ...late,
    notice: { kind: "notice", notice: "pluginScan", scan: "malware", count: 1 } as const,
    plugin: { id: "plugin_1", name: "Forge", by: null, withheld: false },
  };
  show(malware, undefined, "fr");
  const item2 = screen.getByRole("article", { name: "Avis : Logiciel malveillant trouvé dans Forge" });
  expect(within(item2).getByText(/Il est toujours installé\./)).toBeTruthy();
  cleanup();

  // Its native revision withheld from new sessions: it says so.
  show({ ...malware, plugin: { ...malware.plugin, withheld: true } });
  expect(screen.getByText(/Its native version no longer loads in new sessions\./)).toBeTruthy();
  cleanup();

  show({ ...malware, notice: { kind: "notice", notice: "pluginScan", scan: "autoOff", count: 0 } });
  const off = screen.getByRole("article", { name: "Notice: Auto-update is off for Forge" });
  expect(within(off).getByText(/no longer manages this workspace/)).toBeTruthy();
  cleanup();

  show({ ...malware, notice: { kind: "notice", notice: "pluginScan", scan: "notesOff", count: 0 } });
  const notes = screen.getByRole("article", { name: "Notice: Stem no longer reads release notes" });
  expect(within(notes).getByText(/Plugins, on the Installed tab/)).toBeTruthy();
});

test("the 80% notice tells the month's amount by kind, once the subscription-use line, and when its work would pause", () => {
  show(
    notice({
      kind: "notice",
      notice: "warned",
      start: "2026-11-15T00:00:00.000Z",
      end: "2026-12-01T12:00:00.000Z",
      timeZone: reader,
      limitCents: 1000,
      estimatedMicros: 6_500_000,
      subscriptionMicros: 2_000_000,
    }),
  );
  const item = screen.getByRole("article", { name: "Notice: This workspace has used 80% of its November budget" });
  expect(within(item).getByText("$8.50 so far. At $10, all its metered work pauses until December 1.")).toBeTruthy();
  expect(within(item).getByText("$6.50 estimated, $2.00 subscription use")).toBeTruthy();
  expect(within(item).getAllByText(/^Subscription use is what calls/)).toHaveLength(1);
  expect(within(item).getByRole("link", { name: "Open Spending" })).toBeTruthy();
});

test("an acknowledged notice says by whom and when, with nothing left to do", () => {
  show(notice({ kind: "notice", notice: "upgrade", budgetCents: 5000, jobLimitCents: 500 }, true));
  const item = screen.getByRole("article");
  expect(within(item).getByText(/^Acknowledged · by you · /)).toBeTruthy();
  expect(within(item).queryByRole("button")).toBeNull();
  expect(within(item).queryByRole("link")).toBeNull();
  cleanup();
  // Another manager's answer, then one whose person is gone, or closed by itself: no name.
  const upgrade = notice({ kind: "notice", notice: "upgrade", budgetCents: 5000, jobLimitCents: 500 }, true);
  show({ ...upgrade, answeredBy: { you: false, name: "Ana" } });
  expect(screen.getByText(/^Acknowledged · by Ana · /)).toBeTruthy();
  cleanup();
  show({ ...upgrade, answeredBy: null });
  expect(screen.getByText(/^Acknowledged · /).textContent).not.toContain("by");
});

test("a reached budget's item tells its amount by kind, what the next call could cost, what waits and when its work goes on", () => {
  show({ ...notice(reached()), waiting: { jobs: 3, chats: 1, consults: 0, workflowRuns: 0, pollItems: 23, tableChanges: 0 } });
  const item = screen.getByRole("article", { name: "Notice: This workspace reached its monthly budget" });
  expect(
    within(item).getByText(/^\$10\.05 of \$10; the next call could cost up to \$0\.72\. Reached at .+\. Paused: 3 Jobs and 1 chat\. Waiting: 23 items\.$/),
  ).toBeTruthy();
  expect(within(item).getByText("$7.50 estimated, $2.55 subscription use")).toBeTruthy();
  expect(within(item).getAllByText(/^Subscription use is what calls/)).toHaveLength(1);
  expect(within(item).getByText("Its work goes on on January 1 under the same budget, whether or not anyone answers.")).toBeTruthy();
  expect(within(item).getByRole("button", { name: "Wait until January 1" })).toBeTruthy();
  expect(within(item).getByRole("link", { name: "Change the budget" })).toBeTruthy();
});

test("a budget held before it is spent says its next call needs more than is left, not that it is reached", () => {
  // $7 of $10: the next call's worst case of $3.50 doesn't fit the $3 left.
  const short = { limitCents: 1000, estimatedMicros: 7_000_000, subscriptionMicros: 0, reserveMicros: 3_500_000 };
  show(notice(reached({ amounts: short })));
  const item = screen.getByRole("article", { name: "Notice: This workspace's monthly budget has too little left for the next call" });
  expect(within(item).getByText(/^Estimated: \$7\.00 of \$10; the next call could cost up to \$3\.50\. Paused at .+\.$/)).toBeTruthy();
  show(notice(reached({ scope: "agent", period: "day", agentId: "agent_1", name: "Mail triage", amounts: short })));
  expect(screen.getByRole("article", { name: "Notice: Mail triage's daily budget has too little left for the next call" })).toBeTruthy();
});

test("a manager tops it up for this period only, prefilled with a quarter of its limit rounded up to a dollar, and hears what it did", async () => {
  fake.spending.topUp.mockResolvedValue({ stillWaits: false });
  const onDone = vi.fn();
  show(notice(reached({ scope: "agent", agentId: "agent_mail", name: "Mail triage", period: "day" })), onDone);
  const item = screen.getByRole("article", { name: "Notice: Mail triage reached its daily budget" });
  const field = within(item).getByRole("textbox", { name: "Top-up for today" });
  expect((field as HTMLInputElement).value).toBe("3");
  await userEvent.clear(field);
  await userEvent.type(field, "10");
  await userEvent.click(within(item).getByRole("button", { name: "Let it spend $10 more today" }));
  expect(fake.spending.topUp).toHaveBeenCalledWith(
    { subject: { scope: "agent", agentId: "agent_mail" }, cents: 1000, questionId: "q_notice" },
    expect.anything(),
  );
  expect(onDone).toHaveBeenCalledWith("Let it spend $10 more today. Its work goes on.");
});

test("a top-up refused because its item was answered or its budget changed meanwhile says nothing was added", async () => {
  fake.spending.topUp.mockRejectedValue(Object.assign(new Error("changed"), { code: "CONFLICT" }));
  show(notice(reached({ scope: "agent", agentId: "agent_mail", name: "Mail triage", period: "day" })));
  await userEvent.click(screen.getByRole("button", { name: "Let it spend $3 more today" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "This budget changed since you saw it, so nothing was added. Check it as it is now before topping it up.",
  );
});

test("an answer another manager gave first is said by name, here and to the page, whatever was pressed", async () => {
  const first = Object.assign(new Error("Already answered by Ana."), {
    code: "CONFLICT",
    data: { key: "questions.answer.answeredBy", values: { name: "Ana" } },
  });
  for (const answer of [fake.spending.topUp, fake.questions.acknowledge, fake.questions.mute]) answer.mockRejectedValue(first);
  for (const name of ["Let it spend $3 more today", "Wait until midnight", "Don't tell me again this month"]) {
    const onDone = vi.fn();
    show(notice(reached({ scope: "agent", agentId: "agent_mail", name: "Mail triage", period: "day", end: "2026-12-05T00:00:00.000Z" })), onDone);
    await userEvent.click(screen.getByRole("button", { name }));
    expect((await screen.findByRole("alert")).textContent).toBe("Already answered by Ana.");
    expect(onDone).toHaveBeenCalledExactlyOnceWith("Already answered by Ana.", true);
    cleanup();
  }
});

test("the top-up field's label and currency follow the language, and an amount it can't read is refused", async () => {
  show(notice(reached({ period: "day" })), undefined, "fr");
  const field = screen.getByRole("textbox", { name: "Complément pour aujourd’hui" });
  // The currency stays outside the value, after it in French.
  expect((field as HTMLInputElement).value).toBe("3");
  expect(field.nextElementSibling?.textContent).toBe("$US");
  await userEvent.clear(field);
  await userEvent.type(field, "2,5x");
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /^Lui laisser dépenser/ }).disabled).toBe(true);
});

test("an open item offers what waits on its budget", async () => {
  fake.spending.waits.mockResolvedValue({ started: null, triggers: [], workflowRuns: null, consults: null, items: [], otherJobs: 0 });
  show(notice(reached({ scope: "trigger", triggerId: "trg_mail", name: "New mail", agentName: "Mail triage", period: "day" })));
  await userEvent.click(screen.getByRole("button", { name: "See what waits" }));
  const sheet = screen.getByRole("dialog", { name: "What waits" });
  expect(within(sheet).getByRole("heading", { name: "New mail, a trigger of Mail triage, reached its daily budget" })).toBeTruthy();
  expect(fake.spending.waits.mock.calls[0]![0]).toEqual({ subject: { scope: "trigger", triggerId: "trg_mail" } });
  cleanup();
  // Once answered, nothing is left to do from it.
  show(notice(reached(), true));
  expect(screen.queryByRole("button", { name: "See what waits" })).toBeNull();
});

test("a member reads what the person who answered chose", () => {
  const { result } = renderHook(() => useChosen());
  const chosen = { name: "Ana", answer: { kind: "notice", action: "waited" }, period: "day", end: "2026-12-05T00:00:00.000Z", timeZone: reader } as const;
  expect(result.current(chosen)).toBe("Ana chose to wait until midnight.");
  expect(result.current({ ...chosen, period: "month", end: "2027-01-01T00:00:00.000Z" })).toBe("Ana chose to wait until January 1.");
  expect(result.current({ ...chosen, answer: { kind: "notice", action: "topped-up", cents: 1000 } })).toBe("Ana let it spend $10 more.");
});

test("an agent's or a trigger's item can be muted for the month, a workspace's can't, and a muted item says so", async () => {
  fake.questions.mute.mockResolvedValue(undefined);
  const onDone = vi.fn();
  show(notice(reached({ scope: "trigger", triggerId: "trg_mail", name: "New mail", agentName: "Mail triage", period: "day" })), onDone);
  const item = screen.getByRole("article", { name: "Notice: New mail, a trigger of Mail triage, reached its daily budget" });
  await userEvent.click(within(item).getByRole("button", { name: "Don't tell me again this month" }));
  expect(fake.questions.mute).toHaveBeenCalledWith({ questionId: "q_notice" }, expect.anything());
  expect(onDone).toHaveBeenCalledWith("Not told again this month");
  cleanup();

  show(notice(reached()));
  expect(screen.queryByRole("button", { name: "Don't tell me again this month" })).toBeNull();
  cleanup();

  show({
    ...notice(reached({ scope: "agent", agentId: "agent_mail", name: "Mail triage", period: "day" }), true),
    answer: { kind: "notice", action: "muted", until: "2027-01-01T00:00:00.000Z" },
  });
  expect(screen.getByText(/^Not told again this month · /)).toBeTruthy();
});

test.each([
  ["chat", /^A chat has been paused since .+\.$/, /^A chat paused at .+\.$/],
  ["job", /^A Job has been paused since .+\.$/, /^A Job paused at .+\.$/],
  ["private", /^A private conversation has been paused since .+\.$/, /^A private conversation paused at .+\.$/],
] as const)("an item opened again for someone's %s work says what paused and since when, naming no one; closed, only when it did", (kind, since, then) => {
  const payload = reached({ reopened: { kind, since: "2026-12-04T15:00:00.000Z" } });
  show(notice(payload));
  expect(screen.getByText(since)).toBeTruthy();
  cleanup();
  show({ ...notice(payload, true), answer: { kind: "notice", action: "raised", budget: { period: "month", cents: 2000 } } });
  expect(screen.getByText(then)).toBeTruthy();
  expect(screen.queryByText(/paused since|goes on/)).toBeNull();
});

test("an open item lists its other limits and the trigger spending most, and says before a top-up what still holds its work", async () => {
  fake.spending.topUp.mockResolvedValue({ stillWaits: true });
  const onDone = vi.fn();
  show(
    {
      ...notice(reached({ scope: "agent", agentId: "agent_mail", name: "Mail triage", period: "day" })),
      others: [
        {
          scope: "workspace",
          period: "month",
          limitMicros: 10_000_000,
          leftMicros: 0,
          reached: true,
          resetsAt: new Date("2027-01-01T00:00:00.000Z"),
        },
        {
          scope: "trigger",
          triggerId: "trg_mail",
          name: "New mail",
          deleted: false,
          period: "day",
          limitMicros: 5_000_000,
          leftMicros: 1_900_000,
          reached: false,
          resetsAt: new Date("2026-12-05T00:00:00.000Z"),
        },
      ],
      topTrigger: { name: "New mail", deleted: false, spentMicros: 3_100_000 },
    },
    onDone,
  );
  const item = screen.getByRole("article", { name: "Notice: Mail triage reached its daily budget" });
  expect(within(item).getByText("Spending most: New mail ($3.10)")).toBeTruthy();
  expect(within(item).getByText("Also limited by:")).toBeTruthy();
  expect(
    within(item)
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual(["This workspace: reached · pauses until January 1", "New mail (a trigger): $3.10 of $5.00 today · resets at midnight"]);
  const still = "Its work still waits: the workspace budget is reached too, until January 1.";
  const button = within(item).getByRole("button", { name: "Let it spend $3 more today" });
  expect(button.getAttribute("aria-describedby")).toBe(within(item).getByText(still).id);
  await userEvent.click(button);
  expect(onDone).toHaveBeenCalledWith(`Let it spend $3 more today. ${still}`);
});

test("a workspace's item lists a spent agent budget among its other limits, but never says its work still waits on it", () => {
  show({
    ...notice(reached()),
    others: [
      {
        scope: "agent",
        agentId: "agent_mail",
        name: "Mail triage",
        period: "day",
        limitMicros: 1_000_000,
        leftMicros: 0,
        reached: true,
        resetsAt: new Date("2026-12-05T00:00:00.000Z"),
      },
    ],
    topTrigger: null,
  });
  const item = screen.getByRole("article", { name: "Notice: This workspace reached its monthly budget" });
  expect(within(item).getByRole("listitem").textContent).toMatch(/^Mail triage: reached · pauses until midnight/);
  expect(within(item).queryByText(/^Its work still waits/)).toBeNull();
});

test("Jobs at their limit per Job say how many, whose and their limit, with no Acknowledge", () => {
  const held = { mayStop: true, paused: true, pausedAt: new Date("2026-12-04T15:00:00Z") };
  show({
    id: "q_jobs",
    kind: "notice",
    status: "pending",
    notice: {
      kind: "notice",
      notice: "jobLimit",
      source: { kind: "trigger", triggerId: "trg_invoice", name: "New invoice" },
      agentName: "Invoice clerk",
      openedAt: "2026-12-04T15:00:00.000Z",
    },
    answer: null,
    createdAt: new Date("2026-12-04T15:00:00Z"),
    answeredAt: null,
    answeredBy: null,
    jobLimit: {
      mayLetGoOn: true,
      jobs: [
        { runId: "run_a", limitCents: 500, spentMicros: 5_000_000, startedAt: new Date("2026-12-04T14:00:00Z"), agentId: "agt_clerk", ...held },
        { runId: "run_b", limitCents: 500, spentMicros: 5_100_000, startedAt: new Date("2026-12-04T14:10:00Z"), agentId: "agt_clerk", ...held },
      ],
    },
  });
  const item = screen.getByRole("article", { name: "Notice: 2 Jobs of Invoice clerk reached their $5 limit" });
  expect(within(item).getByText("They wait before their next model call, until someone answers: a limit per Job never resets.")).toBeTruthy();
  expect(within(item).queryByRole("button", { name: "Acknowledge" })).toBeNull();
});

test("a private agent's owner is told of its budget, waits or is told no more this month, and tops nothing up", () => {
  show({ ...notice(reached({ scope: "agent", agentId: "agent_1", name: "Orchid" })), managersChange: true });
  const item = screen.getByRole("article", { name: "Notice: Orchid reached its monthly budget" });
  expect(within(item).queryByRole("textbox")).toBeNull();
  expect(within(item).getByText("Managers change these.")).toBeTruthy();
  expect(within(item).getByRole("button", { name: "Don't tell me again this month" })).toBeTruthy();
});

test("an export's notice says who took what and when, links to what an export holds, and closes with an acknowledgement", async () => {
  fake.questions.acknowledge.mockResolvedValue(undefined);
  const exported = { kind: "notice", notice: "exported", by: "Ada", workspace: "Engineering", at: "2026-11-20T12:00:00.000Z", purpose: "move" } as const;
  show(notice(exported));
  expect(screen.getByRole("heading").textContent).toBe("Ada exported Engineering on Nov 20, 2026, including your private conversations.");
  expect(screen.getByText("It was exported to move: Engineering is read-only here until its owner releases it.")).toBeTruthy();
  expect(screen.getByRole("link", { name: "What an export holds" }).getAttribute("href")).toMatch(/docs\/user\/workspace\/export\.md$/);
  await userEvent.setup().click(screen.getByRole("button"));
  expect(fake.questions.acknowledge).toHaveBeenCalled();
  cleanup();
  show(notice({ ...exported, by: null, purpose: "backup" }), undefined, "fr");
  expect(screen.getByRole("heading").textContent).toMatch(/^Quelqu’un a exporté Engineering le 20 nov\. 2026/);
});

test("a loaded copy's notice says who loaded it and when, links to the help on it, and closes with an acknowledgement", async () => {
  fake.questions.acknowledge.mockResolvedValue(undefined);
  const imported = { kind: "notice", notice: "imported", by: "Ada", workspace: "Acme", at: "2026-11-20T12:00:00.000Z" } as const;
  show(notice(imported));
  expect(screen.getByRole("heading").textContent).toBe("Ada loaded Acme from a copy on Nov 20, 2026, including your private conversations.");
  expect(screen.getByRole("link", { name: "How moving a workspace works" }).getAttribute("href")).toMatch(/docs\/user\/workspace\/export\.md#load-a-copy$/);
  await userEvent.setup().click(screen.getByRole("button"));
  expect(fake.questions.acknowledge).toHaveBeenCalled();
  cleanup();
  show(notice(imported), undefined, "fr");
  expect(screen.getByRole("heading").textContent).toBe("Ada a chargé Acme depuis une copie le 20 nov. 2026, y compris vos conversations privées.");
});
