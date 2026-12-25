// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { ChatSessionsProvider } from "../../lib/chat-sessions.tsx";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake, idleStream: idle } = await import("../../test/fake-api.ts");
const { agentRow, attachment, buttonDef, chatDef, runRow, triggerRow } = await import("../../test/fixtures.ts");
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: unknown }) => children,
}));
const { TriggerWidget } = await import("./TriggerWidget.tsx");
// Loaded up front, or the first chat's wait would include transforming the whole chat stack.
await import("./ChatSessionHost.tsx");
const { localTimezone } = await import("../../lib/timezone.ts");
// jsdom has no layout.
Element.prototype.scrollIntoView = () => {};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const widget = { id: "w1", pageId: "p", type: "trigger-form", title: "Mail", triggerId: "trigger_1", layout: {} } as never;
const trigger = (placement: "chat" | "button", enabled = true) => triggerRow({ name: "Sort the mail", enabled, config: { kind: "manual", placement } });

function mount() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsProvider>
        <TriggerWidget widget={widget} editing={false} />
      </ChatSessionsProvider>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

test("TriggerWidget with a button placement starts a Job on click", async () => {
  fake.triggers.get.mockResolvedValue(trigger("button"));
  fake.runs.list.mockResolvedValue([]);
  fake.jobs.start.mockResolvedValue({ runId: "run_1" });
  fake.runs.stream.mockImplementation(idle);
  const user = mount();
  await user.click(await screen.findByRole("button", { name: "Sort the mail" }));
  expect(fake.jobs.start.mock.calls[0]![0]).toEqual({ triggerId: "trigger_1", timezone: localTimezone() });
  expect(fake.runs.start).not.toHaveBeenCalled();
  // Only the person's own Jobs of this trigger are followed.
  expect(fake.runs.list.mock.calls[0]![0]).toEqual({ triggerId: "trigger_1", mine: true });
});

test("TriggerWidget with a chat placement starts the Job with the first message", async () => {
  fake.triggers.get.mockResolvedValue(trigger("chat"));
  fake.runs.list.mockResolvedValue([]);
  fake.jobs.start.mockResolvedValue({ runId: "run_1", chatSessionId: "ses_1" });
  fake.jobs.def.mockResolvedValue(chatDef("trigger_1", "agent_1"));
  fake.runs.sendChat.mockResolvedValue({});
  fake.runs.stream.mockImplementation(idle);
  const user = mount();
  await user.type(await screen.findByLabelText("Message"), "Anything urgent?{Enter}");
  await waitFor(() => expect(fake.runs.sendChat.mock.calls[0]![0]).toEqual({ runId: "run_1", text: "Anything urgent?" }));
  expect(fake.jobs.start.mock.calls[0]![0]).toEqual({ triggerId: "trigger_1", timezone: localTimezone() });
  expect(fake.runs.start).not.toHaveBeenCalled();
});

test("what is typed right after the first message stays in the box while the new Job's definition loads", async () => {
  fake.triggers.get.mockResolvedValue(trigger("chat"));
  fake.runs.list.mockResolvedValue([]);
  fake.jobs.start.mockResolvedValue({ runId: "run_1", chatSessionId: "ses_1" });
  let loaded!: () => void;
  fake.jobs.def.mockReturnValue(new Promise((done) => (loaded = () => done(chatDef("trigger_1", "agent_1")))) as never);
  fake.runs.sendChat.mockResolvedValue({});
  fake.runs.stream.mockImplementation(idle);
  const user = mount();
  await user.type(await screen.findByLabelText("Message"), "Anything urgent?{Enter}");
  await waitFor(() => expect(fake.jobs.def).toHaveBeenCalled());
  await user.keyboard("Second thought");
  loaded();
  await waitFor(() => expect(fake.runs.sendChat).toHaveBeenCalled());
  const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
  expect(box.value).toBe("Second thought");
  expect(document.activeElement).toBe(box);
});

test("a chat trigger's composer takes files: one attached before the first message goes with it", async () => {
  fake.triggers.get.mockResolvedValue(trigger("chat"));
  fake.runs.list.mockResolvedValue([]);
  fake.jobs.start.mockResolvedValue({ runId: "run_1", chatSessionId: "ses_1" });
  fake.jobs.def.mockResolvedValue(chatDef("trigger_1", "agent_1"));
  fake.files.hold.mockResolvedValue(attachment({ id: "att_1", name: "invoice.pdf", mime: "application/octet-stream", size: 3, image: false }));
  fake.runs.sendChat.mockResolvedValue({});
  fake.runs.stream.mockImplementation(idle);
  const user = mount();
  await user.click(await screen.findByRole("button", { name: "Attach a file" }));
  await user.upload(document.body.querySelector<HTMLInputElement>("input[type=file]")!, new File(["pdf"], "invoice.pdf"));
  expect(await screen.findByText("invoice.pdf")).toBeTruthy();
  expect(fake.files.hold.mock.calls[0]![0].file.name).toBe("invoice.pdf");
  expect(fake.jobs.start).not.toHaveBeenCalled();
  await user.type(screen.getByLabelText("Message"), "Pay this{Enter}");
  await waitFor(() => expect(fake.runs.sendChat.mock.calls[0]![0]).toEqual({ runId: "run_1", text: "Pay this", attachmentIds: ["att_1"] }));
  await waitFor(() => expect(within(screen.getByLabelText("Message").closest("form")!).queryByText("invoice.pdf")).toBeNull());
});

test("TriggerWidget says when its trigger is disabled or gone", async () => {
  fake.triggers.get.mockResolvedValue(trigger("button", false));
  fake.runs.list.mockResolvedValue([]);
  mount();
  expect(await screen.findByText("This trigger is disabled.")).toBeTruthy();
  cleanup();
  fake.triggers.get.mockRejectedValue(Object.assign(new Error("gone"), { code: "NOT_FOUND" }));
  mount();
  expect(await screen.findByText("This trigger is no longer available.")).toBeTruthy();
});

test("a chat on a dashboard says who reads it, and its person shares it and stops from there; one not started has nothing to share", async () => {
  fake.triggers.get.mockResolvedValue(trigger("chat"));
  fake.runs.list.mockResolvedValue([]);
  fake.runs.stream.mockImplementation(idle);
  mount();
  await screen.findByLabelText("Message");
  expect(screen.queryByText("Private")).toBeNull();
  cleanup();

  fake.runs.list.mockResolvedValue([runRow({ id: "run_1", triggerId: "trigger_1" })]);
  fake.jobs.def.mockResolvedValue(chatDef("trigger_1", "agent_1"));
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", name: "Quill" })]);
  let sharing = { shared: false, version: 1 };
  fake.runs.access.mockImplementation(async () => ({
    workspaceId: "w_1",
    canManage: false,
    canStop: false,
    startedBy: null,
    acknowledged: null,
    canAcknowledge: false,
    rerun: { of: null, by: null, can: false },
    conversation: { id: "run_1", workspaceId: "w_1", ...sharing, mine: true, person: "Ada" },
  }));
  fake.runs.share.mockImplementation(async () => (sharing = { shared: true, version: 2 }));
  fake.runs.unshare.mockImplementation(async () => (sharing = { shared: false, version: 3 }));
  fake.runs.get.mockResolvedValue({
    run: {},
    steps: [],
    messages: [],
    questions: [],
    queue: [],
    privateReads: { conversations: 1, memory: false, before: false },
    runners: { ranOn: [], next: null },
  } as never);
  const user = mount();
  await user.click(await screen.findByRole("button", { name: /^Private\. / }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(await dialog.findByText("what it quoted from one of your other private conversations with Quill")).toBeTruthy();
  await user.click(dialog.getByRole("button", { name: "Share with the workspace" }));
  await user.click(await dialog.findByRole("button", { name: "Stop sharing" }));
  await dialog.findByRole("button", { name: "Share with the workspace" });
  expect(fake.runs.share.mock.calls.map(([ask]) => ask)).toEqual([{ runId: "run_1", version: 1 }]);
  expect(fake.runs.unshare.mock.calls.map(([ask]) => ask)).toEqual([{ runId: "run_1", version: 2 }]);
});

test("a chat Job stays a chat after its trigger became a button", async () => {
  fake.triggers.get.mockResolvedValue(trigger("button"));
  fake.runs.list.mockResolvedValue([runRow(runRow({ id: "run_1", triggerId: "trigger_1" }))]);
  fake.jobs.def.mockResolvedValue(chatDef("trigger_1", "agent_1"));
  fake.runs.stream.mockImplementation(idle);
  mount();
  expect(await screen.findByLabelText("Message")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Sort the mail" })).toBeNull();
});

test("a disabled trigger still shows the Job it ran, without a Start", async () => {
  fake.triggers.get.mockResolvedValue(trigger("chat", false));
  fake.runs.list.mockResolvedValue([runRow(runRow({ id: "run_1", triggerId: "trigger_1" }))]);
  fake.jobs.def.mockResolvedValue(chatDef("trigger_1", "agent_1"));
  fake.runs.stream.mockImplementation(idle);
  mount();
  expect(await screen.findByLabelText("Message")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "New conversation" })).toBeNull();
  cleanup();
  fake.triggers.get.mockResolvedValue(trigger("button", false));
  fake.jobs.def.mockResolvedValue(buttonDef("trigger_1", "Mail"));
  mount();
  expect(await screen.findByText("This trigger is disabled.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Sort the mail" })).toBeNull();
});

test("two widgets for the same trigger keep separate new conversations across navigation", async () => {
  fake.triggers.get.mockResolvedValue(trigger("chat"));
  fake.runs.list.mockResolvedValue([runRow({ id: "existing", version: 1 })]);
  fake.jobs.def.mockResolvedValue(chatDef("trigger_1", "agent_1"));
  fake.runs.stream.mockImplementation(idle);
  fake.jobs.start.mockResolvedValue({ runId: "new_run" });
  fake.runs.sendChat.mockResolvedValue({});
  const second = { id: "w2", pageId: "p", type: "trigger-form", title: "Second mail", triggerId: "trigger_1", layout: {} } as never;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (shown: boolean) => (
    <QueryClientProvider client={client}>
      <ChatSessionsProvider>
        {shown && (
          <>
            <TriggerWidget widget={widget} editing={false} />
            <TriggerWidget widget={second} editing={false} />
          </>
        )}
      </ChatSessionsProvider>
    </QueryClientProvider>
  );
  const rendered = render(view(true));
  const user = userEvent.setup();
  const first = within(screen.getByRole("region", { name: "Mail" }));
  const other = within(screen.getByRole("region", { name: "Second mail" }));
  await user.click(await first.findByRole("button", { name: "New conversation" }));
  await user.type(first.getByLabelText("Message"), "First draft");
  await user.type(await other.findByLabelText("Message"), "Second draft");
  rendered.rerender(view(false));
  rendered.rerender(view(true));
  const restored = within(screen.getByRole("region", { name: "Mail" }));
  await waitFor(() => expect(restored.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("First draft"));
  expect(within(screen.getByRole("region", { name: "Second mail" })).getByLabelText<HTMLTextAreaElement>("Message").value).toBe("Second draft");
  await user.type(restored.getByLabelText("Message"), "{Enter}");
  await waitFor(() => expect(fake.jobs.start).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(fake.runs.sendChat.mock.calls[0]?.[0]).toEqual({ runId: "new_run", text: "First draft" }));
});

test("a button trigger follows the latest Job after navigation and releases selection when it becomes a chat", async () => {
  fake.triggers.get.mockResolvedValue(trigger("button"));
  fake.runs.list.mockResolvedValue([]);
  fake.jobs.def.mockResolvedValue(buttonDef("trigger_1", "Sort the mail"));
  fake.jobs.start.mockResolvedValue({ runId: "run_a" });
  fake.runs.stream.mockImplementation(idle);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (shown: boolean) => (
    <QueryClientProvider client={client}>
      <ChatSessionsProvider>{shown && <TriggerWidget widget={widget} editing={false} />}</ChatSessionsProvider>
    </QueryClientProvider>
  );
  const rendered = render(view(true));
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Sort the mail" }));
  await waitFor(() => expect([...fake.runs.stream.mock.calls, ...fake.runs.get.mock.calls].map(([input]) => input.runId)).toContain("run_a"));
  rendered.rerender(view(false));
  fake.runs.list.mockResolvedValue([runRow({ id: "run_b" })]);
  rendered.rerender(view(true));
  await waitFor(() => expect([...fake.runs.stream.mock.calls, ...fake.runs.get.mock.calls].map(([input]) => input.runId)).toContain("run_b"));
  await user.click(screen.getByRole("button", { name: "Sort the mail" }));
  fake.triggers.get.mockResolvedValue(trigger("chat"));
  fake.jobs.def.mockResolvedValue(chatDef("trigger_1", "agent_1"));
  await client.invalidateQueries();
  await user.click(await screen.findByRole("button", { name: "New conversation" }));
  fake.jobs.start.mockResolvedValue({ runId: "run_c" });
  fake.runs.sendChat.mockResolvedValue({});
  await user.type(await screen.findByLabelText("Message"), "A fresh conversation{Enter}");
  await waitFor(() => expect(fake.runs.sendChat.mock.calls[0]?.[0]).toEqual({ runId: "run_c", text: "A fresh conversation" }));
});
