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
const { AUDIT_ACTIONS, AUDIT_RESOURCES, AuditDetails } = await import("@dispand/domain/audit/model");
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
  // The rows are all here (with "Load more" for the next page): no second way to them.
  expect(within(section).queryByRole("link", { name: "Open in Audit" })).toBeNull();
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
  expect(within(failed!).getByText("Failed")).toBeTruthy();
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
      // A row that counts (`audit.downloaded`) has a form for one and for the others.
      const keys = a === "audit.downloaded" ? ["downloaded_one", "downloaded_other"] : [name];
      for (const key of keys) expect((words(l).action as Record<string, Record<string, string>>)[family]?.[key], `${l} ${a}`).toBeTruthy();
    }
    // Words that depend on the row: what paused a Job, what strict permissions were switched to.
    for (const a of [
      "job.paused_budget",
      "job.paused_jobLimit",
      "workspace.strictPermissionsSwitched_on",
      "workspace.strictPermissionsSwitched_off",
      "team.updated_renamed",
    ]) {
      const [family, name] = a.split(".") as [string, string];
      expect((words(l).action as Record<string, Record<string, string>>)[family]?.[name], `${l} ${a}`).toBeTruthy();
    }
    for (const r of AUDIT_RESOURCES) expect((words(l).resource as Record<string, string>)[r], `${l} ${r}`).toBeTruthy();
    for (const d of Object.keys(AuditDetails.shape)) expect((words(l).detail as Record<string, string>)[d], `${l} ${d}`).toBeTruthy();
  }
});

test("a plan-limit hold names its window as Your usage does, not its key", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  fake.audit.list.mockResolvedValue({
    rows: [
      row("aud_1", { action: "job.paused", details: { reason: "planLimit", window: "300" } }),
      row("aud_2", { action: "job.paused", details: { reason: "planLimit", window: "10080:Opus" } }),
      row("aud_3", { action: "job.paused", details: { reason: "planLimit", window: "10080" } }),
    ],
    next: null,
  });
  mount(<AuditList />);
  const [five, opus, week] = await screen.findAllByRole("listitem");
  expect(within(five!).getByText("5-hour")).toBeTruthy();
  expect(within(opus!).getByText("Weekly · Opus")).toBeTruthy();
  expect(within(week!).getByText("Weekly")).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/300|10080/);
});

test("a hold at the limit on a runner's login doesn't say it is its person's", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  fake.audit.list.mockResolvedValue({
    rows: [row("aud_1", { action: "job.paused", details: { reason: "planLimit", scope: "runner", runnerId: "runner_1", window: "300" } })],
    next: null,
  });
  mount(<AuditList />);
  expect(await screen.findByText("Job paused at the plan limit on its runner's login")).toBeTruthy();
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
      row("aud_5", { action: "job.paused", details: { reason: "runner", runnerId: "runner_1" } }),
    ],
    next: null,
  });
  mount(<AuditList />);
  const [limit, reached, set, personal, drained] = await screen.findAllByRole("listitem");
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
  expect(within(drained!).getByText("Job paused while its runner restarted")).toBeTruthy();
});

test.each([
  ["en", "Strict permissions switched on", "Strict permissions switched off"],
  ["fr", "Autorisations strictes activées", "Autorisations strictes désactivées"],
] as const)("strict permissions say what they were switched to, and who did it (%s)", async (language, on, off) => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  const switched = { actor: { type: "user", userId: "user_1" }, actorName: "Ada", jobId: null, resourceType: "workspace", resourceId: "ws_1" } as const;
  const action = "workspace.strictPermissionsSwitched";
  fake.audit.list.mockResolvedValue({
    rows: [row("aud_1", { ...switched, action, details: { status: "off" } }), row("aud_2", { ...switched, action, details: { status: "on" } })],
    next: null,
  });
  mount(
    <I18nextProvider i18n={createI18n(language)}>
      <AuditList />
    </I18nextProvider>,
  );
  const [last, first] = await screen.findAllByRole("listitem");
  expect(within(last!).getByText(off)).toBeTruthy();
  expect(within(first!).getByText(on)).toBeTruthy();
  expect(within(first!).getByText("Ada")).toBeTruthy();
});

test("the checkpoint and the files limit show their values before and after as plain numbers, never money", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  const changed = { actor: { type: "user", userId: "user_1" }, actorName: "Ada", jobId: null, resourceType: "workspace", resourceId: "ws_1" } as const;
  fake.audit.list.mockResolvedValue({
    rows: [
      row("aud_1", { ...changed, action: "workspace.checkpointChanged", details: { checkpointBefore: 100, checkpointAfter: 250 } }),
      row("aud_2", { ...changed, action: "workspace.filesLimitChanged", details: { filesLimitMibBefore: 10_240, filesLimitMibAfter: 500 } }),
    ],
    next: null,
  });
  mount(<AuditList />);
  const [checkpoint, files] = await screen.findAllByRole("listitem");
  expect(within(checkpoint!).getByText("Checkpoint changed from 100 to 250")).toBeTruthy();
  for (const n of ["100", "250"]) expect(within(checkpoint!).getByText(n)).toBeTruthy();
  expect(within(files!).getByText("Files limit changed from 10,240 MiB to 500 MiB")).toBeTruthy();
  for (const n of ["10,240", "500"]) expect(within(files!).getByText(n)).toBeTruthy();
});

test.each([
  [
    "en",
    [
      "Created the workspace team Support",
      "Changed the workspace team Support (2 added, 1 removed)",
      "Renamed the workspace team Support to Care",
      "Deleted the workspace team Care",
      "Gave the workspace team Members Install plugins",
      "Took Read the Audit from the workspace team Finance",
    ],
  ],
  [
    "fr",
    [
      "Équipe de l’espace de travail Support créée",
      "Équipe de l’espace de travail Support modifiée (2 de plus, 1 de moins)",
      "Équipe de l’espace de travail Support renommée en Care",
      "Équipe de l’espace de travail Care supprimée",
      "« Installer des plugins » accordé à l’équipe de l’espace de travail Members",
      "« Lire l’audit » retiré à l’équipe de l’espace de travail Finance",
    ],
  ],
] as const)("a workspace team's rows name it, who changed it and what changed (%s)", async (language, texts) => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  const team = { actor: { type: "user", userId: "user_1" }, actorName: "Ada", jobId: null, resourceType: "team", resourceId: "team_1" } as const;
  fake.audit.list.mockResolvedValue({
    rows: [
      row("aud_1", { ...team, action: "team.created", details: { teamName: "Support", peopleAdded: 0 } }),
      row("aud_2", { ...team, action: "team.updated", details: { teamName: "Support", peopleAdded: 2, peopleRemoved: 1 } }),
      row("aud_3", { ...team, action: "team.updated", details: { teamName: "Care", previousName: "Support", peopleAdded: 0, peopleRemoved: 0 } }),
      row("aud_4", { ...team, action: "team.deleted", details: { teamName: "Care" } }),
      row("aud_5", { ...team, action: "team.updated", details: { teamName: "Members", permissionsAdded: ["plugins"] } }),
      row("aud_6", { ...team, action: "team.updated", details: { teamName: "Finance", permissionsRemoved: ["audit"] } }),
    ],
    next: null,
  });
  mount(
    <I18nextProvider i18n={createI18n(language)}>
      <AuditList />
    </I18nextProvider>,
  );
  const items = await screen.findAllByRole("listitem");
  for (const [i, text] of texts.entries()) expect(within(items[i]!).getByText(text)).toBeTruthy();
});

test("a budget's amounts in French", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  fake.audit.list.mockResolvedValue({
    rows: [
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
  expect(await screen.findByText("50,00 $US")).toBeTruthy();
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

test("the sign-in, password, download and limit rows read in words, in English and French", async () => {
  fake.audit.traceUrl.mockResolvedValue({ traceUrl: null });
  const rows = [
    row("a1", { action: "profile.signedIn" }),
    row("a2", { action: "profile.signedOut" }),
    row("a3", { action: "profile.passwordChanged" }),
    row("a4", { action: "audit.downloaded", details: { items: 1200 } }),
    row("a5", { action: "workspace.checkpointChanged", details: { checkpointBefore: 3, checkpointAfter: 5 } }),
    row("a6", { action: "workspace.filesLimitChanged", details: { filesLimitMibAfter: 50 } }),
  ];
  for (const [lang, words] of [
    [
      "en",
      [
        "Signed in",
        "Signed out",
        "Changed their password",
        "Downloaded the Audit (1,200 rows)",
        "Checkpoint changed from 3 to 5",
        "Files limit changed from no limit to 50 MiB",
      ],
    ],
    [
      "fr",
      [
        "Connexion",
        "Déconnexion",
        "A changé son mot de passe",
        /A téléchargé l’Audit \(1\s200 lignes\)/,
        "Point de contrôle modifié, de 3 à 5",
        "Limite de fichiers modifiée : sans limite → 50 Mio",
      ],
    ],
  ] as const) {
    fake.audit.list.mockResolvedValue({ rows, next: null });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <I18nextProvider i18n={createI18n(lang)}>
          <AuditList />
        </I18nextProvider>
      </QueryClientProvider>,
    );
    for (const w of words) expect(await screen.findByText(w), `${lang} ${w}`).toBeTruthy();
    cleanup();
  }
});
