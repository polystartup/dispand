// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import type { RunSnapshot } from "../../lib/run-state.ts";
import "../../test/jsdom-shims.ts";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("@tanstack/react-router", () => ({ retainSearchParams: () => () => ({}), useNavigate: () => vi.fn(), Link: () => null }));
const { fake } = await import("../../test/fake-api.ts");
const { toolRow } = await import("../../test/fixtures.ts");
const { createQueryClient } = await import("../../lib/query-client.ts");
const { WorkspaceScope } = await import("../../lib/workspace.tsx");
const { ChatInput, ChatThread } = await import("./Thread.tsx");
const { SetupBar } = await import("./SetupBar.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  window.location.hash = "";
});

// Of private accounts: its sign-in is the person's own, so nothing is asked first.
const gmail = toolRow({ id: "tool_gmail", name: "Gmail", auth: "oauth", oauthStatus: "authorize", signInMode: "private", signIn: "needed" });
const github = toolRow({ id: "tool_github", name: "GitHub", auth: "none", catalogId: "github", signIn: "needed" });
const signIn = { kind: "tool-sign-in" as const, toolId: gmail.id, name: "Gmail" };
const settings = { kind: "tool-settings" as const, toolId: github.id, name: "GitHub" };
const runner = { kind: "runner" as const, name: "Developer", draft: true };
const asked = (id: string, title: string, more = {}) => ({
  id,
  title,
  note: null,
  instructions: [],
  required: true,
  state: "open" as const,
  otherwise: null,
  changedAt: null,
  manager: null,
  ...more,
});
type Setup = Awaited<ReturnType<typeof fake.tools.setupReadiness>>;
const setup = (more: Partial<Setup>): Setup => ({
  made: true,
  title: null,
  steps: [],
  done: [],
  asked: [],
  waiting: 0,
  ready: false,
  startsAlone: false,
  ...more,
});

function mount({ role = "owner", person, card = true }: { role?: "owner" | "member"; person?: string; card?: boolean } = {}) {
  fake.tools.get.mockImplementation(async ({ id }) => [gmail, github].find((t) => t.id === id)!);
  fake.tools.catalog.mockResolvedValue([]);
  const row = (id: string, rowRole: string, text: string, result?: unknown) => ({
    id,
    role: rowRole,
    text,
    createdAt: new Date(0),
    stepRunId: "s_chat",
    runId: "run_1",
    result,
  });
  const run = {
    run: { id: "run_1", status: "running", error: null, trigger: { type: "chat" } },
    steps: [{ id: "s_chat", status: "running", turnStatus: "unknown", turnId: null, interruptible: false, interactive: true, error: null }],
    messages: [row("m1", "user", "Set it up"), ...(card ? [row("c1", "tool", "setup", { kind: "setup", runId: "run_1" })] : [])],
    questions: [],
  } as unknown as RunSnapshot;
  const composer = (
    <div>
      <SetupBar runId="run_1" />
      <ChatInput aria-label="Message" />
    </div>
  );
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Acme", role, permissions: permissionsAt(role) }]} w="w">
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ChatThread run={run} chatStepId="s_chat" canSend onSend={async () => {}} person={person} composer={composer} />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  return userEvent.setup();
}
const bar = () => screen.findByRole("region", { name: "Next step" });
const noBar = () => expect(screen.queryByRole("region", { name: "Next step" })).toBeNull();

test("SetupBar › the next step, how many are done, and its sign-in at once; the whole list when opened", async () => {
  fake.tools.setupReadiness.mockResolvedValue(setup({ steps: [runner, signIn], asked: [asked("a1", "Add the sender")] }));
  fake.tools.authorize.mockResolvedValue({ url: "#signed-in" });
  const user = mount();
  const region = within(await bar());
  // The runner may wait for later, so it doesn't hide what can be done now.
  const open = region.getByRole("button", { name: /^Next: Sign in to Gmail.*0 of 3 done$/ });
  expect(region.queryByRole("listitem")).toBeNull();
  await user.click(open);
  expect(region.getAllByRole("listitem")).toHaveLength(3);

  // Refused: it says why, and the row takes over, with what else the sign-in may ask for.
  fake.tools.authorize.mockRejectedValueOnce(new Error("no"));
  await user.click(region.getByRole("button", { name: "Sign in" }));
  expect(await region.findByRole("alert")).toBeTruthy();
  await waitFor(() => expect((document.activeElement as HTMLElement).dataset.row).toBe("tool-sign-in:tool_gmail"));

  await user.click(region.getByRole("button", { name: "Sign in" }));
  expect(fake.tools.authorize).toHaveBeenLastCalledWith({ id: "tool_gmail", runId: "run_1" }, expect.anything());
  await waitFor(() => expect(window.location.hash).toBe("#signed-in"));
});

test("SetupBar › a sign-in that needs a client id opens its fields in the row, and says why once", async () => {
  fake.tools.setupReadiness.mockResolvedValue(setup({ steps: [signIn] }));
  fake.tools.authorize.mockRejectedValue(
    Object.assign(new Error("Enter the client id it gave you"), { code: "BAD_REQUEST", data: { key: "tools.fail.needsClient", values: {} } }),
  );
  // The card shows the same step: its row stays as it was.
  const user = mount();
  const region = within(await bar());
  expect(screen.queryByLabelText("Client id")).toBeNull();
  await user.click(region.getByRole("button", { name: "Sign in" }));
  expect(await region.findByLabelText("Client id")).toBeTruthy();
  expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual(["Enter the client id it gave you"]);
});

test("SetupBar › a sign-in that shares an account opens its row, which asks or says so first", async () => {
  fake.tools.setupReadiness.mockResolvedValue(setup({ steps: [signIn] }));
  const user = mount();
  fake.tools.get.mockResolvedValue({ ...gmail, signInMode: "shared", everConnected: true });
  await user.click(within(await bar()).getByRole("button", { name: "Sign in" }));
  expect((document.activeElement as HTMLElement).dataset.row).toBe("tool-sign-in:tool_gmail");
  expect((await within(await bar()).findAllByText(/It becomes a shared account\. Every agent given it reads it/)).length).toBe(1);
  expect(fake.tools.authorize).not.toHaveBeenCalled();
});

test("SetupBar › an action entered in its row opens the list there", async () => {
  fake.tools.setupReadiness.mockResolvedValue(setup({ steps: [settings] }));
  const user = mount();
  await user.click(within(await bar()).getByRole("button", { name: "Enter settings" }));
  expect((document.activeElement as HTMLElement).dataset.row).toBe("tool-settings:tool_github");
});

test("SetupBar › a manager's step opens its row to send it from: nobody ticks it", async () => {
  const manager = { managers: [{ userId: "u_mia", name: "Mia" }], sentTo: null };
  fake.tools.setupReadiness.mockResolvedValue(setup({ made: false, asked: [asked("m1", "A manager adds Gmail", { manager })] }));
  const user = mount({ role: "member" });
  await user.click(within(await bar()).getByRole("button", { name: "Send to a manager" }));
  expect((document.activeElement as HTMLElement).dataset.row).toBe("manager:m1");
  expect(fake.tools.tickSetupStep).not.toHaveBeenCalled();
});

test("SetupBar › marks the agent's steps done one by one, never two at once, and leaves the keyboard in the message box", async () => {
  const [first, last] = [asked("a1", "Add the sender"), asked("a2", "Find your VAT number")];
  const optional = asked("a3", "Write an auto-reply", { required: false });
  fake.tools.setupReadiness.mockResolvedValue(setup({ made: false, asked: [first, last, optional] }));
  fake.tools.tickSetupStep.mockImplementation(async () => {
    fake.tools.setupReadiness.mockResolvedValue(setup({ made: false, asked: [{ ...first, state: "done" }, last, optional] }));
    return {} as never;
  });
  const user = mount();
  await user.dblClick(within(await bar()).getByRole("button", { name: "Mark as done" }));
  expect(await screen.findByRole("button", { name: /^Next: Find your VAT number.*1 of 3 done$/ })).toBeTruthy();
  expect(fake.tools.tickSetupStep.mock.calls.map(([input]) => input)).toEqual([{ runId: "run_1", stepId: "a1", state: "done" }]);

  // Only an optional step is left: nothing to remind them of.
  fake.tools.tickSetupStep.mockImplementation(async () => {
    fake.tools.setupReadiness.mockResolvedValue(
      setup({ made: false, ready: true, startsAlone: false, asked: [{ ...first, state: "done" }, { ...last, state: "done" }, optional] }),
    );
    return {} as never;
  });
  await user.click(screen.getByRole("button", { name: "Mark as done" }));
  await waitFor(noBar);
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }));
});

test("SetupBar › a step that failed here and was done from the card leaves no error on the next one", async () => {
  const [first, last] = [asked("a1", "Add the sender"), asked("a2", "Find your VAT number")];
  fake.tools.setupReadiness.mockResolvedValue(setup({ made: false, asked: [first, last] }));
  fake.tools.tickSetupStep.mockRejectedValueOnce(new Error("offline"));
  const user = mount();
  await user.click(within(await bar()).getByRole("button", { name: "Mark as done" }));
  expect(await within(await bar()).findByRole("alert")).toBeTruthy();
  fake.tools.setupReadiness.mockResolvedValue(setup({ made: false, asked: [{ ...first, state: "done" }, last] }));
  await user.click(screen.getByRole("checkbox", { name: "Add the sender" }));
  expect(await screen.findByRole("button", { name: /^Next: Find your VAT number/ })).toBeTruthy();
  expect(within(await bar()).queryByRole("alert")).toBeNull();
});

test("SetupBar › shows nothing to another reader, without a card, or when what is left is someone else's to do", async () => {
  fake.tools.setupReadiness.mockResolvedValue(setup({ steps: [settings], asked: [asked("a1", "Add the sender", { state: "cant" })] }));
  mount({ role: "member" });
  expect(await screen.findByText(/A workspace manager finishes this/)).toBeTruthy();
  noBar();
  cleanup();

  mount({ person: "Ana" });
  expect(await screen.findByRole("region", { name: "Setup" })).toBeTruthy();
  await waitFor(() => expect(screen.getByText("Your setup")).toBeTruthy());
  noBar();
  cleanup();

  fake.tools.setupReadiness.mockClear();
  mount({ card: false });
  expect(await screen.findByText("Set it up")).toBeTruthy();
  noBar();
  expect(fake.tools.setupReadiness).not.toHaveBeenCalled();
});

test("SetupBar › a member's own mailbox is theirs to connect: the bar shows it, not a manager's step", async () => {
  const mailbox = toolRow({
    id: "tool_mail",
    name: "Mail (IMAP)",
    url: "mail+imap:",
    auth: "none",
    catalogId: "imap",
    signInMode: "private",
    signIn: "needed",
  });
  fake.tools.setupReadiness.mockResolvedValue(setup({ steps: [{ kind: "tool-settings", toolId: mailbox.id, name: mailbox.name, own: true }] }));
  mount({ role: "member" });
  fake.tools.get.mockImplementation(async () => mailbox);
  expect(within(await bar()).getByText(/Connect your mailbox to Mail \(IMAP\)/)).toBeTruthy();
});
