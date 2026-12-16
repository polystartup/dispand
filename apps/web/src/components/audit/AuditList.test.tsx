// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { auditRow } = await import("../../test/fixtures.ts");
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, params, search }: { children: unknown; params?: { runId: string }; search?: { jobId: string } }) => (
    <a href={params ? `/runs/${params.runId}` : `/audit?jobId=${search?.jobId}`}>{children as string}</a>
  ),
}));
const { AuditList, JobAudit } = await import("./AuditList.tsx");
const { createI18n } = await import("../../lib/i18n.ts");
const { AUDIT_ACTIONS, AUDIT_RESOURCES, AuditDetails, STEM_ACTIONS } = await import("@dispand/domain/audit/model");
const { resources } = await import("../../lib/i18n.ts");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const row = (id: string, extra: Parameters<typeof auditRow>[0] = {}) => auditRow({ id, ...extra });

function mount(node: React.ReactNode) {
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);
}

test("the Job page's Audit lists its rows: the action in words, the agent and its Job, the details and the trace id", async () => {
  const user = userEvent.setup();
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  fake.audit.list.mockResolvedValue({
    rows: [row("aud_1"), row("aud_2", { action: "job.failed", result: "failed", details: { reason: "stopped" } })],
    next: null,
  });
  mount(<JobAudit jobId="run_1" live={false} />);
  const section = await screen.findByRole("region", { name: "Audit" });
  expect(await within(section).findByText("Job started")).toBeTruthy();
  expect(fake.audit.list.mock.calls[0]![0]).toEqual({ jobId: "run_1" });
  expect(within(section).getByRole("link", { name: "Open in Audit" }).getAttribute("href")).toBe("/audit?jobId=run_1");
  const [started, failed] = within(section).getAllByRole("listitem");
  expect(within(started!).getByText(/Writer/)).toBeTruthy();
  expect(within(started!).getByRole("link", { name: "its Job" }).getAttribute("href")).toBe("/runs/run_1");
  expect(within(started!).getByText("Harness")).toBeTruthy();
  expect(within(started!).getByText("Claude")).toBeTruthy();
  expect(within(started!).getByText("0af7651916cd43dd8448eb211c80319c")).toBeTruthy();
  // No trace link without DISPAND_TRACE_URL: the id only, to copy.
  expect(within(started!).queryByRole("link", { name: "0af7651916cd43dd8448eb211c80319c" })).toBeNull();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await user.click(within(started!).getByRole("button", { name: "Copy the trace id" }));
  expect(copy).toHaveBeenCalledWith("0af7651916cd43dd8448eb211c80319c");
  expect(within(failed!).getByText("Job failed")).toBeTruthy();
  expect(within(failed!).getByText("failed")).toBeTruthy();
  expect(within(failed!).getByText("stopped")).toBeTruthy();
});

test("over plain HTTP, where the browser has no clipboard, copying a trace id does nothing", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  fake.audit.list.mockResolvedValue({ rows: [row("aud_1")], next: null });
  mount(<AuditList />);
  const copy = await screen.findByRole("button", { name: "Copy the trace id" });
  // jsdom has none either, until a test before this one calls `userEvent.setup()`.
  Reflect.deleteProperty(navigator, "clipboard");
  const failed = vi.fn((event: ErrorEvent) => event.preventDefault());
  window.addEventListener("error", failed);
  onTestFinished(() => window.removeEventListener("error", failed));
  fireEvent.click(copy);
  expect(failed).not.toHaveBeenCalled();
});

test("with DISPAND_TRACE_URL set, the trace id links there", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: "https://traces.example.com/trace/{traceId}?view=1" });
  fake.audit.list.mockResolvedValue({ rows: [row("aud_1")], next: null });
  mount(<AuditList />);
  const link = await screen.findByRole("link", { name: "0af7651916cd43dd8448eb211c80319c" });
  expect(link.getAttribute("href")).toBe("https://traces.example.com/trace/0af7651916cd43dd8448eb211c80319c?view=1");
  expect(link.getAttribute("rel")).toContain("noreferrer");
});

test("the Audit page reads the next page on Load more, and names the scheduler and a person", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  fake.audit.list
    .mockResolvedValueOnce({
      rows: [
        row("aud_1", { actor: { type: "user", userId: "user_1" }, actorName: "Ada", byYou: true, action: "job.created", traceId: null }),
        row("aud_3", {
          actor: { type: "user", userId: "user_2" },
          actorName: "Bob",
          byYou: false,
          action: "profile.updated",
          resourceType: "user",
          resourceId: "user_2",
          traceId: null,
        }),
        row("aud_4", {
          actor: { type: "user", userId: "user_3" },
          actorName: null,
          byYou: false,
          action: "profile.updated",
          resourceType: "user",
          resourceId: "user_3",
          traceId: null,
        }),
      ],
      next: "c1",
    })
    .mockResolvedValueOnce({
      rows: [
        row("aud_2", {
          actor: { type: "agent", agentId: "agent_1" },
          jobId: null,
          action: "job.skipped",
          resourceType: "trigger",
          resourceId: "trg_1",
          details: { reason: "skipped-overlap" },
        }),
        row("aud_5", {
          actor: { type: "scheduler" },
          actorAgentId: null,
          agentName: null,
          jobId: null,
          action: "job.skipped",
          resourceType: "trigger",
          resourceId: "trg_2",
          details: { reason: "skipped-overlap" },
        }),
      ],
      next: null,
    });
  mount(<AuditList />);
  expect(await screen.findByText("Job created")).toBeTruthy();
  expect(screen.getByText("You")).toBeTruthy();
  expect(screen.getByText("Bob")).toBeTruthy();
  expect(screen.getByText("A former member")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  expect((await screen.findAllByText("No Job started")).length).toBe(2);
  // An agent's unattended work reads as the agent; the scheduler stays for what has no agent.
  expect(screen.getByText("Writer")).toBeTruthy();
  expect(screen.getByText("Scheduler")).toBeTruthy();
  expect(fake.audit.list.mock.calls[1]![0]).toEqual({ cursor: "c1" });
  expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
});

test("nothing recorded says so", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  fake.audit.list.mockResolvedValue({ rows: [], next: null });
  mount(<AuditList />);
  expect(await screen.findByText("Nothing recorded yet")).toBeTruthy();
});

test("a Job's Audit is read once more when the Job ends", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (live: boolean) => (
    <QueryClientProvider client={queries}>
      <JobAudit jobId="run_1" live={live} />
    </QueryClientProvider>
  );
  fake.audit.list.mockResolvedValue({ rows: [row("aud_1")], next: null });
  const { rerender } = render(view(true));
  expect(await screen.findByText("Job started")).toBeTruthy();
  fake.audit.list.mockResolvedValue({ rows: [row("aud_2", { action: "job.finished", details: {} }), row("aud_1")], next: null });
  rerender(view(false));
  expect(await screen.findByText("Job finished")).toBeTruthy();
});

test("a deleted agent is named as its Job kept it", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  fake.audit.list.mockResolvedValue({
    rows: [row("aud_1", { agentName: "Writer (Deleted)" }), row("aud_2", { actor: { type: "agent", agentId: "agent_1" }, agentName: null })],
    next: null,
  });
  mount(<AuditList />);
  expect(await screen.findByText(/Writer \(Deleted\)/)).toBeTruthy();
  expect(screen.getByText("A deleted agent")).toBeTruthy();
});

test("the Audit list is in French", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  fake.audit.list.mockResolvedValue({ rows: [row("aud_1", { resourceType: "marketplace", resourceId: null })], next: null });
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AuditList />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  expect(await screen.findByText("Job démarré")).toBeTruthy();
  expect(screen.getByText("Marketplace")).toBeTruthy();
  expect(screen.getByText(/Writer/)).toBeTruthy();
  expect(screen.getByText("Harnais")).toBeTruthy();
  expect(screen.getByRole("link", { name: "son Job" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copier l’id de la trace" })).toBeTruthy();
});

test("every action, resource and detail has its words in English and French", () => {
  const words = (l: "en" | "fr") => resources[l].audit;
  for (const l of ["en", "fr"] as const) {
    for (const a of AUDIT_ACTIONS) {
      const [family, name] = a.split(".") as [string, string];
      expect((words(l).action as Record<string, Record<string, string>>)[family]?.[name], `${l} ${a}`).toBeTruthy();
    }
    // Words that depend on the row: a Stem's work, and what paused a Job.
    for (const a of [...STEM_ACTIONS.map((x) => `${x}_stem`), "job.paused_budget", "job.paused_jobLimit"]) {
      const [family, name] = a.split(".") as [string, string];
      expect((words(l).action as Record<string, Record<string, string>>)[family]?.[name], `${l} ${a}`).toBeTruthy();
    }
    expect((words(l).actor as Record<string, string>).stem, `${l} stem`).toBeTruthy();
    for (const r of AUDIT_RESOURCES) expect((words(l).resource as Record<string, string>)[r], `${l} ${r}`).toBeTruthy();
    for (const d of Object.keys(AuditDetails.shape)) expect((words(l).detail as Record<string, string>)[d], `${l} ${d}`).toBeTruthy();
  }
});

test("a Stem's row reads that a Stem's Job paused at its budget, and names no one", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  // The row as the writer stores it: no person, Job, agent, resource id or trace.
  fake.audit.list.mockResolvedValue({
    rows: [
      row("aud_1", {
        ownerId: null,
        actor: { type: "stem" },
        actorAgentId: null,
        agentName: null,
        jobId: null,
        action: "job.paused",
        resourceType: "job",
        resourceId: null,
        traceId: null,
        details: { reason: "budget", scope: "workspace" },
      }),
    ],
    next: null,
  });
  mount(<AuditList />);
  const item = await screen.findByRole("listitem");
  expect(within(item).getByText("A Stem's Job paused at its budget")).toBeTruthy();
  expect(within(item).getByText("A Stem")).toBeTruthy();
  expect(within(item).getByText("Job")).toBeTruthy();
  expect(within(item).queryAllByRole("link")).toEqual([]);
  expect(within(item).queryByRole("button", { name: "Copy the trace id" })).toBeNull();
  const details = [...item.querySelectorAll("dt")].map((dt) => dt.textContent);
  expect(details).toEqual(["Reason", "Scope"]);
});

test("a pause says what paused it, and a budget's amounts and prices read as money", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  fake.audit.list.mockResolvedValue({
    rows: [
      row("aud_1", { action: "job.paused", details: { reason: "jobLimit", scope: "job", limit: 500, spent: 512 } }),
      row("aud_2", {
        actor: { type: "scheduler" },
        actorAgentId: null,
        jobId: null,
        action: "budget.reached",
        resourceType: "budget",
        resourceId: null,
        details: { scope: "workspace", period: "month", limit: 5000, spent: 5012, subscriptionUse: 1200, jobs: 60 },
      }),
      row("aud_3", {
        actor: { type: "user", userId: "user_1" },
        actorName: "Ada",
        jobId: null,
        action: "budget.set",
        resourceType: "budget",
        resourceId: null,
        details: { setting: "price", harnessName: "Claude", model: "claude-sonnet-5-5", inputPrice: 3_000_000, inputPriceBefore: 75_000 },
      }),
      row("aud_4", { action: "job.paused", details: { reason: "actor" } }),
    ],
    next: null,
  });
  mount(<AuditList />);
  const [limit, reached, set, personal] = await screen.findAllByRole("listitem");
  expect(within(limit!).getByText("Job paused at its limit per Job")).toBeTruthy();
  expect(within(limit!).getByText("$5.00")).toBeTruthy();
  expect(within(limit!).getByText("$5.12")).toBeTruthy();
  expect(within(reached!).getByText("Budget reached")).toBeTruthy();
  expect(within(reached!).getByText("Budget")).toBeTruthy();
  expect(within(reached!).getByText("$50.00")).toBeTruthy();
  expect(within(reached!).getByText("$50.12")).toBeTruthy();
  expect(within(reached!).getByText("Of which subscription use")).toBeTruthy();
  expect(within(reached!).getByText("$12.00")).toBeTruthy();
  expect(within(reached!).getByText("60")).toBeTruthy();
  expect(within(set!).getByText("Spending setting changed")).toBeTruthy();
  expect(within(set!).getByText("$3.00")).toBeTruthy();
  expect(within(set!).getByText("$0.075")).toBeTruthy();
  expect(within(personal!).getByText("Job paused: its subscription can't be used")).toBeTruthy();
});

test("a Stem's row and a budget's amounts in French", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  fake.audit.list.mockResolvedValue({
    rows: [
      row("aud_1", {
        actor: { type: "stem" },
        actorAgentId: null,
        agentName: null,
        jobId: null,
        action: "budget.reached",
        resourceType: "budget",
        resourceId: null,
        details: { scope: "stem", period: "day" },
      }),
      row("aud_2", { actor: { type: "scheduler" }, jobId: null, action: "budget.reached", resourceType: "budget", resourceId: null, details: { limit: 5000 } }),
    ],
    next: null,
  });
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AuditList />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  expect(await screen.findByText("Un Stem a atteint son budget")).toBeTruthy();
  expect(screen.getByText("Un Stem")).toBeTruthy();
  expect(screen.getByText("50,00 $US")).toBeTruthy();
});

test("a Job the reader can't open is its id, with no link", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  fake.audit.list.mockResolvedValue({ rows: [row("aud_1", { openable: [], resourceType: "job", resourceId: "run_1" })], next: null });
  mount(<AuditList />);
  expect(await screen.findAllByText("run_1")).toHaveLength(2);
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.queryByText(/private conversation/)).toBeNull();
});

test("a colleague's private conversation reads as one: who and which agent, its id, and no link", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  const closed = { openable: [], inPrivate: ["run_1"], resourceType: "job", resourceId: "run_1" } as const;
  fake.audit.list.mockResolvedValue({
    rows: [
      row("aud_1", { ...closed, openable: [], inPrivate: ["run_1"] }),
      row("aud_2", { ...closed, openable: [], inPrivate: ["run_1"], action: "job.created", actor: { type: "user", userId: "user_2" }, actorName: "Bea" }),
    ],
    next: null,
  });
  mount(<AuditList />);
  const [started, created] = await screen.findAllByRole("listitem");
  expect(started!.textContent).toContain("Writer · a private conversation run_1");
  expect(created!.textContent).toContain("Job createdJob · a private conversation run_1");
  expect(within(created!).getByText("Bea")).toBeTruthy();
  expect(screen.queryByRole("link")).toBeNull();
});
