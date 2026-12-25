// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { agentRow, runRow } = await import("../../test/fixtures.ts");
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: unknown }) => children }));
const { failedRead } = await import("../../test/failed-read.ts");
const { RunList } = await import("./Runs.tsx");
const { orpc } = await import("../../lib/api.ts");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const job = (id: string, agentId: string | null, deletedAgentName: string | null) =>
  runRow({
    id,
    agentId,
    deletedAgentName,
    status: "failed",
    error: "Stopped",
    createdAt: new Date("2026-01-01T09:00:00Z"),
    finishedAt: new Date("2026-01-01T09:01:00Z"),
  });

test("the runs list names each Job's agent, a deleted one as “<name> (Deleted)”, who started one that isn't the reader's, and tags a trial", async () => {
  fake.runs.list.mockResolvedValue([job("run_1", "agent_1", null), { ...job("run_2", null, "Order drafter (Deleted)"), startedBy: "Ana", trial: true }]);
  fake.workflows.list.mockResolvedValue([]);
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", name: "Clerk" })]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunList />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Clerk")).toBeTruthy();
  expect(screen.getByText("Order drafter (Deleted)")).toBeTruthy();
  expect(screen.getAllByText(/Ana · /)).toHaveLength(1);
  expect(screen.getAllByText("Trial")).toHaveLength(1);
});

test("a run says what started it, each kind in its own words", async () => {
  const started = (id: string, trigger: { type: string }) => ({ ...job(id, "agent_1", null), trigger });
  fake.runs.list.mockResolvedValue([
    started("run_1", { type: "manual" }),
    started("run_2", { type: "event" }),
    started("run_3", { type: "poll" }),
    started("run_4", { type: "webhook" }),
    started("run_5", { type: "consult" }),
    started("run_6", { type: "stem" }),
    started("run_7", { type: "schedule", scheduledFor: "2026-11-05T09:00:00Z" } as never),
  ] as never);
  fake.workflows.list.mockResolvedValue([]);
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", name: "Clerk" })]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunList />
    </QueryClientProvider>,
  );
  await screen.findAllByText("Clerk");
  for (const words of ["Manual", "Table change", "Poll", "Webhook", "Consulted by another agent", "Plugin changes"])
    expect(screen.getAllByText(words)).toHaveLength(1);
  expect(screen.getAllByText(/^Scheduled for /)).toHaveLength(1);
});

test("the runs list asks for everyone's runs, and Your work for the reader's own", async () => {
  fake.runs.list.mockResolvedValue([]);
  const list = (mine?: true) => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunList mine={mine} />
    </QueryClientProvider>
  );
  const { unmount } = render(list());
  await screen.findByText("No run yet");
  unmount();
  render(list(true));
  await screen.findByText("No run yet");
  expect(fake.runs.list.mock.calls.map(([input]) => input)).toEqual([{}, { mine: true }]);
});

test("a run whose content retention removed is still listed, and says so, as one that changed nothing does", async () => {
  fake.runs.list.mockResolvedValue([
    { ...job("run_1", "agent_1", null), contentRemovedAt: new Date("2026-04-01T09:00:00Z") },
    { ...job("run_2", "agent_1", null), unchanged: true },
  ]);
  fake.workflows.list.mockResolvedValue([]);
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", name: "Clerk" })]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunList />
    </QueryClientProvider>,
  );
  expect(await screen.findAllByText("Clerk")).toHaveLength(2);
  expect(screen.getAllByText("· Content removed")).toHaveLength(1);
  expect(screen.getAllByText("· Changed nothing")).toHaveLength(1);
});

test("the runs list is in French", async () => {
  const { I18nextProvider } = await import("react-i18next");
  const { createI18n } = await import("../../lib/i18n.ts");
  fake.runs.list.mockResolvedValue([job("run_1", "agent_1", null)]);
  fake.workflows.list.mockResolvedValue([]);
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", name: "Stem", builtIn: "assistant" })]);
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RunList />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  expect(await screen.findByText("Stem")).toBeTruthy();
  expect(screen.getByText("Échoué")).toBeTruthy();
  expect(screen.getByText("Manuel")).toBeTruthy();
  expect(screen.getByText(/1er janv\. 2026.* · 1 min 0 s/)).toBeTruthy();
});

test("“Load more” reads the next page from the cursor its last run carries, and goes once no run carries one", async () => {
  fake.runs.list
    .mockResolvedValueOnce([job("run_1", "agent_1", null), { ...job("run_2", "agent_1", null), next: "cursor_2" }])
    .mockResolvedValueOnce([job("run_3", null, "Order drafter (Deleted)")]);
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", name: "Clerk" })]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunList />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
  expect(await screen.findByText("Order drafter (Deleted)")).toBeTruthy();
  expect(fake.runs.list).toHaveBeenLastCalledWith({ cursor: "cursor_2" }, expect.anything());
  expect(screen.getAllByText("Clerk")).toHaveLength(2);
  expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
});

test("a page that fails to load keeps the runs already shown, and “Load more” to try again", async () => {
  fake.runs.list.mockResolvedValueOnce([{ ...job("run_1", "agent_1", null), next: "cursor_1" }]).mockRejectedValueOnce(new Error("offline"));
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", name: "Clerk" })]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunList />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
  await vi.waitFor(() => expect(fake.runs.list).toHaveBeenCalledTimes(2));
  expect(await screen.findByRole("button", { name: "Load more" })).toBeTruthy();
  expect(screen.getByText("Clerk")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a refresh that fails says the runs could not load, as before", async () => {
  fake.runs.list.mockRejectedValue(new Error("offline"));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunList workflowId="wf_1" />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("alert")).toBeTruthy();
});

test("a later read that fails keeps the runs already shown", async () => {
  fake.runs.list.mockResolvedValue([job("run_1", "agent_1", null)]);
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", name: "Clerk" })]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RunList />
    </QueryClientProvider>,
  );
  await screen.findByText("Clerk");
  fake.runs.list.mockRejectedValue(new Error("offline"));
  await failedRead(client, orpc.runs.list.key());
  expect(screen.getByText("Clerk")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a conversation is named by its first message, and a page may say its own words when nothing ran", async () => {
  fake.runs.list.mockResolvedValueOnce([{ ...job("run_1", "agent_1", null), title: "Draft the reply to the client" }]).mockResolvedValueOnce([]);
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", name: "Clerk" })]);
  const { unmount } = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunList />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Draft the reply to the client")).toBeTruthy();
  expect(screen.queryByText("Manual")).toBeNull();
  unmount();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunList empty={{ title: "Nothing has run yet", text: "It shows up here." }} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Nothing has run yet")).toBeTruthy();
});

test("following a run still going reads the first page and its page again, not the older finished ones until a change makes them stale", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  onTestFinished(() => void vi.useRealTimers());
  let finishedAt: Date | null = null;
  fake.runs.list.mockImplementation(async ({ cursor }: { cursor?: string }) => {
    if (!cursor) return [{ ...job("run_1", null, "First"), next: "cursor_2" }];
    if (cursor === "cursor_2") return [{ ...job("run_2", null, "Second"), next: "cursor_3" }];
    return [{ ...job("run_3", null, "Third"), status: finishedAt ? "succeeded" : "waiting", finishedAt }];
  });
  fake.agents.list.mockResolvedValue([]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RunList />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
  await screen.findByText("Second");
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  await screen.findByText("Waiting");

  const read = () => fake.runs.list.mock.calls.map(([input]) => (input as { cursor?: string }).cursor ?? "first");
  fake.runs.list.mockClear();
  finishedAt = new Date("2026-01-01T09:02:00Z");
  await act(() => vi.advanceTimersByTimeAsync(5000));
  await vi.waitFor(() => expect(screen.queryByText("Waiting")).toBeNull());
  expect(screen.getByText("Succeeded")).toBeTruthy();
  expect(read()).toEqual(["first", "cursor_3"]);
  expect(screen.getByText("Second")).toBeTruthy();

  // Every run finished: nothing more to follow.
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(read()).toEqual(["first", "cursor_3"]);

  // A change (a stop, an acknowledgement) reads every page again.
  fake.runs.list.mockClear();
  await act(() => client.invalidateQueries({ queryKey: orpc.runs.list.key() }));
  expect(read()).toEqual(["first", "cursor_2", "cursor_3"]);
});

test.each(["a refresh", "Load more"])("%s that is refused takes the runs off the page", async (how) => {
  fake.runs.list.mockResolvedValue([{ ...job("run_1", "agent_1", null), next: "cursor_1" }]);
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", name: "Clerk" })]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RunList />
    </QueryClientProvider>,
  );
  await screen.findByText("Clerk");
  fake.runs.list.mockRejectedValue(new ORPCError("NOT_FOUND", { message: "Not found" }));
  if (how === "Load more") fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  else await failedRead(client, orpc.runs.list.key());
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByText("Clerk")).toBeNull();
});

test("a status in French has only its first letter capitalised, and a refused one is translated", async () => {
  const { I18nextProvider } = await import("react-i18next");
  const { createI18n } = await import("../../lib/i18n.ts");
  const { Status } = await import("./Runs.tsx");
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <Status status="waiting" />
      <Status status="refused" />
    </I18nextProvider>,
  );
  expect(screen.getByText("En attente d’une réponse")).toBeTruthy();
  expect(screen.getByText("Refusé")).toBeTruthy();
});
