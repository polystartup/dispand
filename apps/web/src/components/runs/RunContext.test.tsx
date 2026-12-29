// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const navigate = vi.fn();
vi.mock("@tanstack/react-router", async (original) => ({ ...(await original<object>()), useNavigate: () => navigate }));
const newAssistantConversation = vi.fn();
const { fake } = await import("../../test/fake-api.ts");
const { RunContext } = await import("./RunContext.tsx");
const { ChatSessionsContext } = await import("../../lib/chat-sessions-context.ts");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const none = { canAddContext: false, takesContext: false, onSubscription: false, unreadContext: [] as string[], startedBy: null as string | null };
function mount(access: Partial<typeof none>, more: { continueIn?: string } = {}) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChatSessionsContext.Provider value={{ newAssistantConversation } as never}>
        <RunContext runId="run_1" continueIn={more.continueIn ?? null} access={{ ...none, ...access }} />
      </ChatSessionsContext.Provider>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

test("the person a running Job runs for adds context to it, told what it does and doesn't do", async () => {
  fake.runs.addContext.mockResolvedValue({ messageId: "msg_1" });
  const user = mount({ canAddContext: true, takesContext: true });
  const box = screen.getByRole("textbox", { name: "Add context for this Job" });
  expect(box.getAttribute("aria-describedby")).toBe("run-context-hint");
  expect(screen.getByText(/answers no Approval and lifts no hold, budget or stop/)).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
  await user.type(box, "Refund, not replacement.");
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(fake.runs.addContext.mock.calls[0]![0]).toEqual({ runId: "run_1", text: "Refund, not replacement." });
  expect(await screen.findByText("Sent. The agent reads it at its next turn.")).toBeTruthy();
  expect((box as HTMLTextAreaElement).value).toBe("");
});

test("anyone else reads one line saying why, true of the Job: its person's subscription only when it runs on it", () => {
  mount({ takesContext: true, onSubscription: true, startedBy: "Maya" });
  expect(screen.getByRole("status").textContent).toBe("Only Maya can add to this Job: it runs on their subscription.");
  expect(screen.queryByRole("textbox")).toBeNull();
  cleanup();
  mount({ takesContext: true, startedBy: null });
  expect(screen.getByRole("status").textContent).toBe("Only the person it runs for can add to this Job: it runs for them.");
});

test("a finished Job offers a new conversation with its agent about it, which starts nothing until sent", async () => {
  const user = mount({}, { continueIn: "agent_1" });
  await user.click(screen.getByRole("button", { name: "Continue in a conversation" }));
  expect(newAssistantConversation).toHaveBeenCalledWith("agent_1", `About this Job (${location.origin}/settings/workflows/runs/run_1): `);
  expect(navigate).toHaveBeenCalledWith({ to: "/assistant", search: { run: "new", agent: "agent_1" } });
  expect(fake.runs.addContext).not.toHaveBeenCalled();
  cleanup();
  // Nothing for a Job still going that takes no context, nor for a finished one whose agent the reader can't open.
  mount({});
  expect(screen.queryByRole("button")).toBeNull();
});

test("what a finished Job never passed to its agent is marked unread, and goes into the new conversation's draft after its link", async () => {
  const user = mount({ unreadContext: ["Use the March figures.", "And skip Acme."] }, { continueIn: "agent_1" });
  const unread = screen.getByRole("region", { name: "Not read: the Job ended first (2 messages)" });
  expect(
    within(unread)
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual(["Use the March figures.", "And skip Acme."]);
  await user.click(screen.getByRole("button", { name: "Continue in a conversation" }));
  expect(newAssistantConversation).toHaveBeenCalledWith(
    "agent_1",
    `About this Job (${location.origin}/settings/workflows/runs/run_1):\n\nUse the March figures.\n\nAnd skip Acme.`,
  );
  cleanup();
  // Still marked when its agent can't be opened here.
  mount({ unreadContext: ["Use the March figures."] });
  expect(screen.getByRole("region", { name: "Not read: the Job ended first" })).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

test("the draft keeps within one message: what doesn't fit stays on the page to copy", async () => {
  const long = "x".repeat(99_990);
  const user = mount({ unreadContext: [long, "Short."] }, { continueIn: "agent_1" });
  expect(screen.getByText("One of them is too long for the new conversation's first message: copy it from the list above.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Continue in a conversation" }));
  expect(newAssistantConversation).toHaveBeenCalledWith("agent_1", `About this Job (${location.origin}/settings/workflows/runs/run_1):\n\nShort.`);
});

test("a finished Job of Stem's continues in Stem's own chat, where its draft is taken", async () => {
  fake.agents.assistant.mockResolvedValue({ agentId: "stem_1", triggerId: "tr_stem" } as never);
  const user = mount({}, { continueIn: "stem_1" });
  await waitFor(() => expect(fake.agents.assistant).toHaveBeenCalled());
  await new Promise((done) => setTimeout(done, 0));
  await user.click(screen.getByRole("button", { name: "Continue in a conversation" }));
  expect(newAssistantConversation).toHaveBeenCalledWith(undefined, `About this Job (${location.origin}/settings/workflows/runs/run_1): `);
  expect(navigate).toHaveBeenCalledWith({ to: "/assistant", search: { run: "new" } });
});
