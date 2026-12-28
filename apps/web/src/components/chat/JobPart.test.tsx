// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { ComponentProps } from "react";
import type { RunSnapshot } from "../../lib/run-state.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { agentRow } = await import("../../test/fixtures.ts");
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, params, ...rest }: { children: unknown; to: string; params: { runId: string } }) => (
    <a href={to.replace("$runId", params.runId)} {...rest}>
      {children as string}
    </a>
  ),
}));
const { JobPart } = await import("./JobPart.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const at = new Date("2026-11-28T09:00:00Z");
const snap = (status: RunSnapshot["run"]["status"] = "running"): RunSnapshot => ({
  run: {
    id: "run_j",
    source: "agent" as const,
    workflowId: null,
    agentId: "agent_1",
    deletedAgentName: null,
    triggerId: "trigger_1",
    version: 1,
    status,
    trigger: { type: "manual" },
    error: null,
    createdAt: at,
    finishedAt: status === "succeeded" ? new Date("2026-11-28T09:05:00Z") : null,
  },
  steps: [],
  messages: [{ id: "msg_1", runId: "run_j", stepRunId: "s_chat", role: "user", text: "Sort today's mail", createdAt: at }],
  questions: [],
  queue: [],
});

/** Cards of `runIds`, as the thread renders them, beside a field that holds the focus. */
function mount(...runIds: string[]) {
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", name: "Clerk" })]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {runIds.map((runId, i) => (
        <JobPart key={i} {...({ result: { kind: "job", runId } } as unknown as ComponentProps<typeof JobPart>)} />
      ))}
      <textarea aria-label="Message" />
    </QueryClientProvider>,
  );
}

const cards = () => screen.getAllByRole("region");

test("every card of one Job shows the same live state from one watch, and an update moves no focus", async () => {
  let finish!: () => void;
  fake.runs.stream.mockImplementation(async (_input, options) =>
    (async function* () {
      yield { type: "snapshot" as const, ...snap() };
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      yield { type: "run" as const, run: snap("succeeded").run };
      await new Promise((resolve) => options!.signal!.addEventListener("abort", resolve));
    })(),
  );
  // Once over, the run is read once more for its final state.
  fake.runs.get.mockResolvedValue(snap("succeeded"));
  mount("run_j", "run_j");
  const box = screen.getByLabelText("Message");
  box.focus();
  await waitFor(() => expect(screen.getAllByRole("region", { name: "Job by Clerk" })).toHaveLength(2));
  for (const card of cards()) {
    expect(within(card).getByRole("status").textContent).toContain("Running");
    expect(within(card).getByRole("link", { name: "Open" }).getAttribute("href")).toBe("/settings/workflows/runs/run_j");
    expect(within(card).getByText(/^Last activity /)).toBeTruthy();
    expect(within(card).getByText("Sort today's mail")).toBeTruthy();
  }
  expect(fake.runs.stream).toHaveBeenCalledTimes(1);
  await act(async () => finish());
  await waitFor(() => cards().forEach((card) => expect(within(card).getByRole("status").textContent).toContain("Succeeded")));
  for (const card of cards()) expect(within(card).getByText(/^Ended /)).toBeTruthy();
  expect(document.activeElement).toBe(box);
});

test("a lost connection keeps the last state and labels it stale, with the time it last came", async () => {
  fake.runs.stream
    .mockImplementationOnce(async () =>
      (async function* () {
        yield { type: "snapshot" as const, ...snap() };
      })(),
    )
    // Reconnecting gets nothing yet.
    .mockImplementation(async (_input, options) => new Promise((_, reject) => options!.signal!.addEventListener("abort", () => reject(new Error("aborted")))));
  mount("run_j");
  const card = await screen.findByRole("region", { name: "Job by Clerk" });
  await waitFor(() => expect(within(card).getByRole("status").textContent).toMatch(/Not up to date: last received at /));
  expect(within(card).getByRole("status").textContent).toContain("Running");
});

test("a Job its reader may not read shows one line and nothing of it, whether it was shown before or never", async () => {
  let revoke!: () => void;
  fake.runs.stream.mockImplementation(async ({ runId }) =>
    (async function* () {
      if (runId === "run_gone") throw new ORPCError("NOT_FOUND", { message: "This run doesn't exist." });
      yield { type: "snapshot" as const, ...snap() };
      await new Promise<void>((resolve) => {
        revoke = resolve;
      });
      throw new ORPCError("NOT_FOUND", { message: "This run doesn't exist." });
    })(),
  );
  mount("run_j", "run_gone");
  await screen.findByRole("region", { name: "Job by Clerk" });
  await act(async () => revoke());
  await waitFor(() => expect(screen.getAllByText("This Job's details aren't available.")).toHaveLength(2));
  expect(screen.queryByText("Clerk")).toBeNull();
  expect(screen.queryByText("Sort today's mail")).toBeNull();
  expect(screen.queryByText("running")).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
  expect(cards().map((card) => card.getAttribute("aria-label"))).toEqual(["Job", "Job"]);
});

test("while it loads, the card holds its place and invents no status", async () => {
  fake.runs.stream.mockImplementation(
    async (_input, options) => new Promise((_, reject) => options!.signal!.addEventListener("abort", () => reject(new Error("aborted")))),
  );
  mount("run_j");
  expect(await screen.findByText("Loading details…")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("Loading details…");
  expect(screen.getByRole("region", { name: "Job" })).toBeTruthy();
});

test("a first read that fails says it is reconnecting, and never invents a status", async () => {
  fake.runs.stream.mockRejectedValue(new Error("offline"));
  fake.runs.get.mockRejectedValue(new Error("offline"));
  mount("run_j");
  // The loading line says it, as a status: a screen reader hears that the read failed, and no Job status.
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Reconnecting to live updates…"));
});

test("the last activity is the latest thing recorded, a question asked after the last message included", async () => {
  const asked = new Date("2026-11-28T09:30:00Z");
  const run = snap();
  run.questions = [
    {
      id: "q1",
      runId: "run_j",
      stepRunId: "s_chat",
      placement: "chat",
      status: "pending",
      payload: { kind: "confirm-outputs", values: {} },
      answer: null,
      proposal: null,
      about: null,
      proposalId: null,
      publish: null,
      rootId: null,
      createdAt: asked,
    },
  ];
  fake.runs.stream.mockImplementation(async (_input, options) =>
    (async function* () {
      yield { type: "snapshot" as const, ...run };
      await new Promise((resolve) => options!.signal!.addEventListener("abort", resolve));
    })(),
  );
  mount("run_j");
  const when = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(asked);
  expect(await screen.findByText(`Last activity ${when}`)).toBeTruthy();
});

test("an ended Job's card says the rows it changed, summed over its tables, or that it changed nothing", async () => {
  const did = (extra: object) => ({
    kept: true,
    conversation: false,
    ranOn: "api" as const,
    tables: [],
    actions: [],
    questions: { asked: 0, answered: 0 },
    approvals: { asked: 0, allowed: 0, denied: 0 },
    memoryWrites: 0,
    handed: 0,
    consults: 0,
    refused: 0,
    changed: false,
    ...extra,
  });
  fake.runs.stream.mockImplementation(async (_input, options) =>
    (async function* () {
      yield { type: "snapshot" as const, ...snap("succeeded") };
      await new Promise((resolve) => options!.signal!.addEventListener("abort", resolve));
    })(),
  );
  fake.jobs.did.mockResolvedValue(
    did({
      changed: true,
      tables: [
        { tableId: "t1", name: "Leads", created: 2, changed: 4, deleted: 0, refused: 0, failed: 0 },
        { tableId: "t2", name: "Notes", created: 1, changed: 8, deleted: 0, refused: 0, failed: 0 },
      ],
    }),
  );
  mount("run_j");
  expect(await screen.findByText("3 rows created, 12 changed")).toBeTruthy();
  expect(fake.jobs.did.mock.calls[0]![0]).toEqual({ runId: "run_j" });
  cleanup();
  fake.jobs.did.mockResolvedValue(did({}));
  mount("run_j");
  expect(await screen.findByText("Changed nothing")).toBeTruthy();
});
