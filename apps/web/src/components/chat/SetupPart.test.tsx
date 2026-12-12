// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import type { RunSnapshot } from "../../lib/run-state.ts";
import "../../test/jsdom-shims.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("@tanstack/react-router", () => ({
  retainSearchParams: () => () => ({}),
  useNavigate: () => vi.fn(),
  Link: ({ children, to, search }: { children: unknown; to: string; search: { tool: string } }) => (
    <a href={`${to}?tool=${search.tool}`}>{children as string}</a>
  ),
}));
const { fake } = await import("../../test/fake-api.ts");
const { toolRow } = await import("../../test/fixtures.ts");
const { WorkspaceScope } = await import("../../lib/workspace.tsx");
const { ChatThread } = await import("./Thread.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  window.location.hash = "";
});

const gmail = toolRow({ id: "tool_gmail", name: "Gmail", auth: "oauth", oauthStatus: "authorize", signIn: "needed" });
const github = toolRow({ id: "tool_github", name: "GitHub", auth: "none", catalogId: "github", signIn: "needed" });
const relay = toolRow({ id: "tool_relay", name: "Relay", auth: "none", signIn: "needed" });
const step = (tool: typeof gmail) => ({
  kind: tool.auth === "oauth" ? ("tool-sign-in" as const) : ("tool-settings" as const),
  toolId: tool.id,
  name: tool.name,
});
const steps = [step(github), step(gmail)];

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
const message = (id: string, role: "assistant" | "user" | "tool", text: string, s: number, result?: unknown) => ({
  id,
  role,
  text,
  createdAt: at(s),
  stepRunId: "s_chat",
  runId: "run_1",
  ...(result ? { result } : {}),
});
/** Conversation `run_1` with its setup card, and `more` rows after it. */
const run = (...more: unknown[]) =>
  ({
    run: { id: "run_1", status: "running", error: null },
    steps: [{ id: "s_chat", status: "running", turnStatus: "unknown", turnId: null, interruptible: false, interactive: true, error: null }],
    messages: [message("m1", "user", "Set up a software factory", 1), message("c1", "tool", "setup", 2, { kind: "setup", runId: "run_1" }), ...more],
    questions: [],
  }) as unknown as RunSnapshot;

/** The conversation's thread, as a person with `role` in the workspace reads it. */
function mount(role: "owner" | "member", snapshot = run()) {
  fake.tools.get.mockImplementation(async ({ id }) => [gmail, github, relay].find((t) => t.id === id)!);
  fake.tools.catalog.mockResolvedValue([
    { id: "github", name: "GitHub", kind: "http", settings: [{ key: "token", label: "Personal access token", help: "Its scopes." }] },
  ] as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (snap: RunSnapshot) => (
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Acme", role }]} w="w">
      <QueryClientProvider client={client}>
        <ChatThread run={snap} chatStepId="s_chat" canSend onSend={async () => {}} />
      </QueryClientProvider>
    </WorkspaceScope>
  );
  const rendered = render(view(snapshot));
  return { user: userEvent.setup(), update: (snap: RunSnapshot) => rendered.rerender(view(snap)) };
}
const card = () => screen.getByRole("region", { name: "Setup" });

test("SetupPart › shows the server's steps, and a sign-in leaves with the conversation it comes back to", async () => {
  fake.tools.setupReadiness.mockResolvedValue({ made: true, title: "Software factory", steps, waiting: 1, ready: false });
  fake.tools.authorize.mockResolvedValue({ url: "#signed-in" });
  const { user } = mount("owner");
  expect(await screen.findByText("Software factory")).toBeTruthy();
  // Every step and waiting Question counts.
  expect(within(card()).getByRole("status").textContent).toBe("3 steps before it can run");
  expect(within(card()).getByText("Not ready")).toBeTruthy();
  expect(fake.tools.setupReadiness).toHaveBeenCalledWith({ runId: "run_1" }, expect.anything());
  expect(within(card()).getByText("1 Question waits for your answer in this conversation.")).toBeTruthy();

  // A manager enters the settings in place, masked, sent straight to the tool.
  expect(await within(card()).findByRole("heading", { name: "GitHub needs its settings" })).toBeTruthy();
  expect((await within(card()).findByLabelText<HTMLInputElement>("Personal access token")).type).toBe("password");
  expect(within(card()).getByText("Sent straight to the tool: the agent never sees it.")).toBeTruthy();

  await user.click(await within(card()).findByRole("button", { name: "Sign in to Gmail" }));
  expect(fake.tools.authorize).toHaveBeenCalledWith({ id: "tool_gmail", runId: "run_1" }, expect.anything());
  await waitFor(() => expect(window.location.hash).toBe("#signed-in"));
});

test("SetupPart › a later proposal's tool shows up without a reload, as the conversation goes on", async () => {
  fake.tools.setupReadiness.mockResolvedValue({ made: true, title: "Software factory", steps: [], waiting: 0, ready: true });
  const { update } = mount("owner");
  expect(await within(card()).findByText("Ready to run")).toBeTruthy();
  expect(within(card()).getByText("Ready")).toBeTruthy();
  expect(within(card()).queryByRole("button")).toBeNull();

  fake.tools.setupReadiness.mockResolvedValue({ made: true, title: "Software factory", steps: [step(gmail)], waiting: 0, ready: false });
  update(run(message("m2", "tool", "proposal_apply", 3), message("m3", "assistant", "One step is left.", 4)));
  expect(await within(card()).findByRole("button", { name: "Sign in to Gmail" })).toBeTruthy();
  expect(within(card()).getByText("1 step before it can run")).toBeTruthy();
});

test("SetupPart › a member signs in and is told a manager finishes the settings; a manager opens a server with no declared fields on its page", async () => {
  fake.tools.setupReadiness.mockResolvedValue({ made: true, title: null, steps: [...steps, step(relay)], waiting: 0, ready: false });
  mount("member");
  expect(await within(card()).findByText("GitHub needs its settings. A workspace manager finishes this.")).toBeTruthy();
  expect(within(card()).queryByLabelText("Personal access token")).toBeNull();
  expect(await within(card()).findByRole("button", { name: "Sign in to Gmail" })).toBeTruthy();
  expect(within(card()).getByText("Your setup")).toBeTruthy();
  cleanup();

  mount("owner");
  const open = await within(card()).findByRole("link", { name: "Open its settings" });
  expect(open.getAttribute("href")).toBe("/settings/tools?tool=tool_relay");
});

test("SetupPart › an item a partly applied proposal didn't make is a step, with why", async () => {
  const unmade = [
    { kind: "item-refused" as const, tool: "tables_create", name: "Issues" },
    { kind: "item-not-made" as const, tool: "fields_create", name: null },
  ];
  fake.tools.setupReadiness.mockResolvedValue({ made: true, title: "Software factory", steps: unmade, waiting: 0, ready: false });
  mount("owner");
  expect(await within(card()).findByText("Create a table: Issues")).toBeTruthy();
  expect(within(card()).getByText("Refused when it was made. Ask in this conversation to propose it again.")).toBeTruthy();
  expect(within(card()).getByText("Add a field to a table")).toBeTruthy();
  expect(within(card()).getByText("Not made yet. Ask in this conversation to go on.")).toBeTruthy();
  expect(within(card()).getByRole("status").textContent).toBe("2 steps before it can run");
  expect(within(card()).getByText("Not ready")).toBeTruthy();
});

test("SetupPart › settings saved on the card name its conversation, and the step done shows as Dispand's line, never as the owner's message", async () => {
  fake.tools.setupReadiness.mockResolvedValue({ made: true, title: "Software factory", steps: [step(github)], waiting: 0, ready: false });
  fake.tools.fillSettings.mockResolvedValue(github as never);
  const { user, update } = mount("owner");
  await user.type(await within(card()).findByLabelText("Personal access token"), "t");
  await user.click(within(card()).getByRole("button", { name: "Save settings" }));
  // The server wakes this conversation once the step is done.
  expect(fake.tools.fillSettings).toHaveBeenCalledWith({ id: "tool_github", settings: { token: "t" }, runId: "run_1" }, expect.anything());

  const event = { kind: "event", event: "settings-saved", toolId: "tool_github", name: "GitHub" };
  update(run(message("e1", "user", "[Dispand, not the person] …", 3, event)));
  expect(await screen.findByText("GitHub’s settings are saved")).toBeTruthy();
  expect(screen.queryByText("[Dispand, not the person] …")).toBeNull();
});
