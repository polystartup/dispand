// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createI18n, type Language } from "../lib/i18n.ts";
import { createQueryClient } from "../lib/query-client.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
type Away = import("../test/fake-api.ts").Outputs["questions"]["away"];
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: () => unknown }) => ({ options }),
  Link: ({ to, params, search, children }: { to: string; params?: { id: string }; search?: Record<string, string>; children: ReactNode }) => (
    <a href={`${params ? to.replace("$id", params.id) : to}${search ? `?${new URLSearchParams(search)}` : ""}`}>{children}</a>
  ),
}));
const { Route } = await import("./_app.summary.tsx");

/** A Tuesday, 9:00 here. */
const NOW = new Date(2026, 2, 10, 9, 0);
const at = (day: number, hour: number, minute = 0) => new Date(2026, 2, day, hour, minute);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  fake.questions.summary.mockResolvedValue({ since: at(9, 8), until: at(10, 8) });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

const row = (over: Partial<Away["jobs"]["rows"][number]>): Away["jobs"]["rows"][number] => ({
  start: null,
  agentId: "agent_mail",
  agentName: "Mail triage",
  triggerId: "trg_1",
  triggerName: "Every hour",
  jobs: 1,
  finished: 1,
  failed: 0,
  stopped: 0,
  medianMs: 1000,
  approvalsAsked: 0,
  approvalsRefused: 0,
  questionsLapsed: 0,
  costMicros: 0,
  ...over,
});
const away = (over: Partial<Away> = {}, rows: Away["jobs"]["rows"] = []): Away => {
  const sum = (key: "jobs" | "finished" | "failed" | "stopped") => rows.reduce((n, r) => n + r[key], 0);
  const totals = { jobs: sum("jobs"), finished: sum("finished"), failed: sum("failed"), stopped: sum("stopped") };
  return {
    since: at(9, 8),
    movingOn: [],
    waiting: { count: 0, oldestAt: null },
    jobs: { rows, totals: { ...totals, approvalsAsked: 0, approvalsRefused: 0, questionsLapsed: 0, costMicros: 0 } },
    ...over,
  };
};

function show(language: Language = "en") {
  const Page = Route.options.component as () => ReactNode;
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Page />
      </QueryClientProvider>
    </I18nextProvider>,
  );
}
/** A paragraph's or a list's text with plain spaces: a time's own is a narrow one. */
const textOf = (element: HTMLElement) => element.textContent.replace(/[\u202f\u00a0]/g, " ");

const full = () =>
  away(
    {
      movingOn: [
        { id: "q_1", runId: "run_1", agentName: "Mail triage", workflowName: null, answerBy: at(10, 15, 12), lastHop: false },
        { id: "q_2", runId: null, agentName: null, workflowName: "Invoices", answerBy: at(11, 7, 30), lastHop: true },
      ],
      waiting: { count: 3, oldestAt: at(6, 10) },
    },
    [
      row({ jobs: 9, finished: 9 }),
      row({ agentId: "agent_books", agentName: "Books", triggerId: "trg_2", triggerName: "New invoice", jobs: 5, finished: 3, failed: 1, stopped: 0 }),
      row({ agentId: null, agentName: null, triggerId: null, triggerName: null }),
    ],
  );

test("summary › what moves on, what waits and what ran, each its section, problems first", async () => {
  fake.questions.away.mockResolvedValue(full());
  show();
  const soon = await screen.findByRole("region", { name: "Moves on soon" });
  const links = within(soon).getAllByRole<HTMLAnchorElement>("link");
  expect(links.map(textOf)).toEqual([
    "A question from Mail triage moves on to someone else today at 3:12 PM",
    "A question from Invoices closes unanswered tomorrow at 7:30 AM",
  ]);
  expect(links.map((a) => a.getAttribute("href"))).toEqual(["/inbox?item=q_1", "/inbox?item=q_2"]);
  const waits = screen.getByRole("region", { name: "Waits for you" });
  expect(textOf(waits)).toContain("3 things wait for you in the Inbox, the oldest since Friday.");
  expect(within(waits).getByRole("link", { name: "Open the Inbox" }).getAttribute("href")).toBe("/inbox");
  const ran = screen.getByRole("region", { name: /^Since yesterday 8:00/ });
  expect(textOf(ran)).toContain("15 of your Jobs ran: 13 finished, 1 failed, 1 still going.");
  expect(within(ran).getAllByRole("listitem").map(textOf)).toEqual([
    "Books · New invoice3 finished, 1 failed, 1 still going",
    "Mail triage · Every hour9 finished",
    "Deleted agent1 finished",
  ]);
  expect(
    within(ran)
      .getAllByRole("link")
      .map((a) => a.getAttribute("href")),
  ).toEqual(["/settings/agents/agent_books?tab=jobs", "/settings/agents/agent_mail?tab=jobs"]);
  expect(textOf(ran)).toContain("Conversations aren't counted here.");
  expect(screen.queryByText("Newer things are in the Inbox.")).toBeNull();
  // The same day, up to now.
  expect(fake.questions.away.mock.calls[0]![0]).toEqual({ since: at(9, 8), until: undefined, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
});

test("summary › a part with nothing in it isn't shown, and with nothing at all it says so", async () => {
  fake.questions.away.mockResolvedValue(away({ waiting: { count: 1, oldestAt: at(10, 7) } }));
  show();
  const waits = await screen.findByRole("region", { name: "Waits for you" });
  expect(textOf(waits)).toContain("1 thing waits for you in the Inbox, since today.");
  expect(screen.getAllByRole("region")).toHaveLength(1);
  cleanup();
  fake.questions.away.mockResolvedValue(away());
  show();
  expect(textOf(await screen.findByText(/^Nothing to tell/))).toBe("Nothing to tell since yesterday 8:00 AM.");
  expect(screen.queryAllByRole("region")).toEqual([]);
});

test("summary › opened another day, it shows the last one's period and says where newer things are", async () => {
  fake.questions.summary.mockResolvedValue({ since: at(6, 8), until: at(7, 8) });
  fake.questions.away.mockResolvedValue(away({ since: at(6, 8) }, [row({})]));
  show();
  expect(await screen.findByText("Newer things are in the Inbox.")).toBeTruthy();
  expect(textOf(screen.getByRole("heading", { name: /^From/ }))).toBe("From Friday 8:00 AM to Saturday 8:00 AM");
  expect(fake.questions.away.mock.calls[0]![0]).toMatchObject({ since: at(6, 8), until: at(7, 8) });
});

test("summary › before the first one, the last 24 hours", async () => {
  fake.questions.summary.mockResolvedValue(null);
  fake.questions.away.mockResolvedValue(away({ since: at(9, 9) }, [row({})]));
  show();
  expect(textOf(await screen.findByRole("heading", { name: /^Since/ }))).toBe("Since yesterday 9:00 AM");
  expect(fake.questions.away.mock.calls[0]![0]).toMatchObject({ since: at(9, 9), until: undefined });
});

test("summary › one that couldn't be read says so", async () => {
  fake.questions.summary.mockRejectedValue(new Error("offline"));
  show();
  expect((await screen.findByRole("alert")).textContent).toBe("Your summary couldn't be loaded. Reload the page.");
});

test("summary › in French", async () => {
  fake.questions.away.mockResolvedValue({ ...full(), waiting: { count: 3, oldestAt: at(1, 10) } });
  show("fr");
  const soon = await screen.findByRole("region", { name: "Bientôt transmises" });
  expect(within(soon).getAllByRole("link").map(textOf)).toEqual([
    "Une question de Mail triage passe à quelqu’un d’autre aujourd’hui à 15:12",
    "Une question de Invoices se ferme sans réponse demain à 07:30",
  ]);
  expect(textOf(screen.getByRole("region", { name: "En attente de vous" }))).toContain(
    "3 éléments vous attendent dans la boîte de réception, le plus ancien depuis le 1er mars.",
  );
  const ran = screen.getByRole("region", { name: /^Depuis hier à 08:00/ });
  expect(textOf(ran)).toContain("15 de vos Jobs ont tourné : 13 terminés, 1 échoué, 1 en cours.");
  expect(textOf(ran)).toContain("Les conversations ne sont pas comptées ici.");
});

test("summary › in French, a period a week old or more reads as a sentence", async () => {
  vi.setSystemTime(at(20, 9));
  fake.questions.summary.mockResolvedValue({ since: at(6, 8), until: at(12, 8) });
  fake.questions.away.mockResolvedValue(away({ since: at(6, 8) }, [row({})]));
  show("fr");
  expect(textOf(await screen.findByRole("heading", { level: 2 }))).toBe("Entre le 6 mars à 08:00 et le 12 mars à 08:00");
});
