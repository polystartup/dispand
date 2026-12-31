// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { ChatSessionsProvider } from "../../lib/chat-sessions.tsx";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake, idleStream } = await import("../../test/fake-api.ts");
const { agentRow, buttonDef, chatDef, cloudHarness, runRow, workflowView } = await import("../../test/fixtures.ts");
const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => navigate,
  Link: ({ children }: { children: unknown }) => children,
}));
const { WorkflowFormWidget } = await import("./WorkflowFormWidget.tsx");
// Loaded up front, or the first chat's wait would include transforming the whole chat stack.
await import("./ChatSessionHost.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const at = new Date(0);
const chat = chatDef("n_chat", "a");
const button = buttonDef("n_go", "Go");

test("a run keeps the trigger of its own version: the chat stays a chat after it became a button", async () => {
  fake.workflows.get.mockImplementation(async ({ version }: { version?: number }) =>
    workflowView(version === 1 ? { name: "W", def: chat } : { name: "W", version: 2, def: button }),
  );
  const run = runRow({ source: "workflow", workflowId: "wf_1", agentId: null, version: 1, status: "running", createdAt: at });
  fake.runs.list.mockResolvedValue([run]);
  fake.runs.stream.mockImplementation(async (_input: unknown, { signal }: { signal?: AbortSignal } = {}) =>
    (async function* () {
      yield {
        type: "snapshot" as const,
        run: { ...run, trigger: { type: "manual" as const } },
        steps: [],
        messages: [],
        questions: [],
        queue: [],
      };
      await new Promise((resolve) => signal!.addEventListener("abort", resolve));
    })(),
  );
  fake.runs.access.mockResolvedValue({
    workspaceId: "w_1",
    managersOnly: false,
    canManage: false,
    canStop: false,
    canContinueWait: false,
    takesContext: false,
    canAddContext: false,
    onSubscription: false,
    unreadContext: [],
    startedBy: null,
    acknowledged: null,
    canAcknowledge: false,
    rerun: { of: null, by: null, can: false },
    conversation: { id: run.id, workspaceId: "w_1", shared: true, version: 1, mine: true, person: "Ada" },
  });
  const widget = { id: "w1", pageId: "p", type: "workflow-form", title: "W", workflowId: "wf_1", layout: {} } as never;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <WorkflowFormWidget widget={widget} editing={false} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  expect(await screen.findByLabelText("Message")).toBeTruthy();
  // It goes on with the person's own conversation, never a colleague's.
  expect(fake.runs.list.mock.calls[0]![0]).toEqual({ workflowId: "wf_1", mine: true });
  expect(screen.queryByRole("button", { name: /Go|Run/ })).toBeNull();
  // Its person shares it, or stops, from here.
  expect(await screen.findByRole("button", { name: /^Shared with the workspace\. / })).toBeTruthy();
});

test("the workflow chat picker applies the model to its bound workflow, and other recipients open separate chats", async () => {
  fake.workflows.get.mockResolvedValue(workflowView({ def: chat }));
  fake.runs.list.mockResolvedValue([]);
  fake.runs.start.mockResolvedValue({ runId: "custom-run" });
  fake.runs.sendChat.mockResolvedValue({});
  fake.runs.stream.mockImplementation(idleStream);
  fake.agents.list.mockResolvedValue([agentRow({ id: "a", name: "Writer", harnessId: "h" }), agentRow({ id: "other", name: "Clerk" })]);
  fake.harnesses.list.mockResolvedValue([cloudHarness({ id: "h", name: "Work cloud", model: "gpt" })]);
  fake.harnesses.models.mockResolvedValue([{ id: "precise", label: "Precise" }]);
  const widget = { id: "wc", pageId: "p", type: "workflow-form", title: "Intake", workflowId: "wf_c", layout: {} } as never;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <WorkflowFormWidget widget={widget} editing={false} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /Writer settings/ }));
  await user.click(await screen.findByRole("button", { name: "Precise" }));
  await user.click(await screen.findByRole("button", { name: "Clerk" }));
  expect(navigate).toHaveBeenCalledWith({ to: "/assistant", search: { agent: "other" } });
  expect(fake.jobs.start).not.toHaveBeenCalled();
  await user.keyboard("{Escape}");
  await user.type(screen.getByLabelText("Message"), "Work on this{Enter}");
  await waitFor(() =>
    expect(fake.runs.start.mock.calls[0]?.[0]).toEqual({ workflowId: "wf_c", chatSelection: { harnessId: "h", model: "precise", effort: null } }),
  );
});

test("a Private workflow's button says that its run is its owner's alone to read", async () => {
  fake.workflows.get.mockResolvedValue(workflowView({ name: "W", access: "private", def: button }));
  fake.runs.list.mockResolvedValue([]);
  const widget = { id: "w1", pageId: "p", type: "workflow-form", title: "W", workflowId: "wf_1", layout: {} } as never;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ChatSessionsProvider>
        <WorkflowFormWidget widget={widget} editing={false} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  expect((await screen.findByRole("button", { name: "Go" })).getAttribute("aria-describedby")).toBe(
    screen.getByText("Only you can read the run it starts.").id,
  );
  expect(screen.queryByText("Everyone in this workspace can read the run it starts.")).toBeNull();
});

test("a Custom workflow's button says that whoever can open the workflow reads its run", async () => {
  fake.workflows.get.mockResolvedValue(workflowView({ name: "W", access: "custom", def: button }));
  fake.runs.list.mockResolvedValue([]);
  const widget = { id: "w1", pageId: "p", type: "workflow-form", title: "W", workflowId: "wf_1", layout: {} } as never;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ChatSessionsProvider>
        <WorkflowFormWidget widget={widget} editing={false} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  expect((await screen.findByRole("button", { name: "Go" })).getAttribute("aria-describedby")).toBe(
    screen.getByText("Whoever can open this workflow can read the run it starts.").id,
  );
});

test("a button workflow follows the latest run after navigation and releases selection when it becomes a chat", async () => {
  fake.workflows.get.mockResolvedValue(workflowView({ name: "W", def: button }));
  fake.runs.list.mockResolvedValue([]);
  fake.runs.start.mockResolvedValue({ runId: "run_a" });
  fake.runs.stream.mockImplementation(idleStream);
  const widget = { id: "w1", pageId: "p", type: "workflow-form", title: "W", workflowId: "wf_1", layout: {} } as never;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (shown: boolean) => (
    <QueryClientProvider client={client}>
      <ChatSessionsProvider>{shown && <WorkflowFormWidget widget={widget} editing={false} />}</ChatSessionsProvider>
    </QueryClientProvider>
  );
  const rendered = render(view(true));
  const user = userEvent.setup();
  // The page is its person's alone; the run the button starts is the workspace's, and the button says so.
  expect((await screen.findByRole("button", { name: "Go" })).getAttribute("aria-describedby")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Go" }).getAttribute("aria-describedby")).toBe(
    screen.getByText("Everyone in this workspace can read the run it starts.").id,
  );
  await user.click(await screen.findByRole("button", { name: "Go" }));
  await waitFor(() => expect([...fake.runs.stream.mock.calls, ...fake.runs.get.mock.calls].map(([input]) => input.runId)).toContain("run_a"));
  rendered.rerender(view(false));
  fake.runs.list.mockResolvedValue([runRow({ id: "run_b", version: 1 })]);
  rendered.rerender(view(true));
  await waitFor(() => expect([...fake.runs.stream.mock.calls, ...fake.runs.get.mock.calls].map(([input]) => input.runId)).toContain("run_b"));
  await user.click(screen.getByRole("button", { name: "Go" }));
  fake.workflows.get.mockResolvedValue(workflowView({ name: "W", version: 2, def: chat }));
  await client.invalidateQueries();
  await user.click(await screen.findByRole("button", { name: "New conversation" }));
  fake.runs.start.mockResolvedValue({ runId: "run_c" });
  fake.runs.sendChat.mockResolvedValue({});
  await user.type(await screen.findByLabelText("Message"), "A fresh conversation{Enter}");
  await waitFor(() => expect(fake.runs.sendChat.mock.calls[0]?.[0]).toEqual({ runId: "run_c", text: "A fresh conversation" }));
});
