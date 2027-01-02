// @vitest-environment jsdom
import { say } from "@dispand/domain/messages/index.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import type { RunSnapshot } from "../../lib/run-state.ts";
import "../../test/jsdom-shims.ts";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("@tanstack/react-router", () => ({
  retainSearchParams: () => () => ({}),
  useNavigate: () => vi.fn(),
  Link: ({ children, to, search }: { children: unknown; to: string; search: { tool: string } }) => (
    <a href={`${to}?tool=${search.tool}`}>{children as string}</a>
  ),
}));
const { fake } = await import("../../test/fake-api.ts");
const { generatedPlugin, runnerRow, toolRow } = await import("../../test/fixtures.ts");
const { createQueryClient } = await import("../../lib/query-client.ts");
const { WorkspaceScope } = await import("../../lib/workspace.tsx");
const { ChatInput, ChatThread } = await import("./Thread.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  window.location.hash = "";
});

// Of private accounts: its sign-in is the person's own, so nothing is asked first.
const gmail = toolRow({ id: "tool_gmail", name: "Gmail", auth: "oauth", oauthStatus: "authorize", signInMode: "private", signIn: "needed" });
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
    run: { id: "run_1", status: "running", error: null, trigger: { type: "chat" } },
    steps: [{ id: "s_chat", status: "running", turnStatus: "unknown", turnId: null, interruptible: false, interactive: true, error: null }],
    messages: [message("m1", "user", "Set up a software factory", 1), message("c1", "tool", "setup", 2, { kind: "setup", runId: "run_1" }), ...more],
    questions: [],
  }) as unknown as RunSnapshot;

/** The conversation's thread, as a person with `role` in the workspace reads it. */
function mount(role: "owner" | "member", snapshot = run(), person?: string) {
  fake.tools.get.mockImplementation(async ({ id }) => [gmail, github, relay].find((t) => t.id === id)!);
  fake.tools.catalog.mockResolvedValue([
    { id: "github", name: "GitHub", kind: "http", settings: [{ key: "token", label: "Personal access token", help: "Its scopes." }] },
  ] as never);
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (snap: RunSnapshot) => (
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Acme", role, permissions: permissionsAt(role) }]} w="w">
      <QueryClientProvider client={client}>
        <ChatThread run={snap} chatStepId="s_chat" canSend onSend={onSend} person={person} composer={<ChatInput aria-label="Message" />} />
      </QueryClientProvider>
    </WorkspaceScope>
  );
  const rendered = render(view(snapshot));
  return { user: userEvent.setup(), update: (snap: RunSnapshot) => rendered.rerender(view(snap)) };
}
const onSend = vi.fn(async () => {});
const card = () => screen.getByRole("region", { name: "Setup" });

test("SetupPart › shows the server's steps, and a sign-in leaves with the conversation it comes back to", async () => {
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: "Software factory",
    steps,
    done: [],
    asked: [],
    waiting: 1,
    ready: false,
    startsAlone: false,
  });
  fake.tools.authorize.mockResolvedValue({ url: "#signed-in" });
  const { user } = mount("owner");
  expect(await screen.findByText("Software factory")).toBeTruthy();
  // Every step and waiting Question counts.
  expect(within(card()).getByRole("status").textContent).toBe("3 steps before it can run");
  // A Question has its own card: only what is done here is in the count.
  expect(within(card()).getByText("0 of 2 done")).toBeTruthy();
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

const one = (tool: typeof gmail) => {
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: "Mail",
    steps: [step(tool)],
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  const mounted = mount("member");
  fake.tools.get.mockResolvedValue(tool);
  return mounted;
};

test("SetupPart › a shared tool never connected asks Private or shared?, and either answer comes back to the conversation", async () => {
  fake.tools.authorize.mockResolvedValue({ url: "#signed-in" });
  fake.tools.connect.mockResolvedValue({ toolId: "tool_x", url: "#signed-in" });
  const { user } = one({ ...gmail, signInMode: "shared", catalogId: "gmail" });
  await user.click(await within(card()).findByRole("button", { name: "Sign in to Gmail" }));
  expect(fake.tools.authorize).not.toHaveBeenCalled();
  const dialog = within(screen.getByRole("dialog", { name: "Connect Gmail" }));
  await user.click(dialog.getByRole("button", { name: "Connect" }));
  expect(fake.tools.connect.mock.calls[0]![0]).toEqual({ id: "tool_gmail", account: "private", runId: "run_1" });
  await user.click(dialog.getByRole("radio", { name: /Shared with the workspace/ }));
  await user.click(dialog.getByRole("button", { name: "Connect" }));
  expect(fake.tools.authorize.mock.calls[0]![0]).toEqual({ id: "tool_gmail", runId: "run_1" });
});

test("SetupPart › a disconnected shared account says what signing in shares; somebody else's says whom to ask instead", async () => {
  one({ ...gmail, signInMode: "shared", everConnected: true });
  expect(await within(card()).findByText(/It becomes a shared account\. Every agent given it reads it/)).toBeTruthy();
  expect(within(card()).getByRole("button", { name: "Sign in to Gmail" })).toBeTruthy();
  cleanup();
  one({ ...gmail, signInMode: "shared", everConnected: true, askToSignIn: say("tools.askToReconnect", { name: "Ana" }) });
  expect(await within(card()).findByText("Ask Ana or a manager to reconnect it.")).toBeTruthy();
  expect(within(card()).queryByRole("button", { name: "Sign in to Gmail" })).toBeNull();
  expect(within(card()).queryByText(/It becomes a shared account/)).toBeNull();
});

test("SetupPart › a later proposal's tool shows up without a reload, as the conversation goes on", async () => {
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: "Software factory",
    steps: [],
    done: [],
    asked: [],
    waiting: 0,
    ready: true,
    startsAlone: false,
  });
  const { update } = mount("owner");
  expect(await within(card()).findByText("Ready to run")).toBeTruthy();
  expect(within(card()).queryByRole("button")).toBeNull();

  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: "Software factory",
    steps: [step(gmail)],
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  update(run(message("m2", "tool", "proposal_apply", 3), message("m3", "assistant", "One step is left.", 4)));
  expect(await within(card()).findByRole("button", { name: "Sign in to Gmail" })).toBeTruthy();
  expect(within(card()).getByText("1 step before it can run")).toBeTruthy();
});

test("SetupPart › a member signs in and is told a manager finishes the settings; a manager opens a server with no declared fields on its page", async () => {
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: null,
    steps: [...steps, step(relay)],
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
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

test("SetupPart › a drafted agent that needs a runner offers to connect one now, with the Add Runner flow inline, or to keep the draft for later", async () => {
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: "Software factory",
    steps: [{ kind: "runner", name: "Developer", draft: true }],
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  fake.runners.list.mockResolvedValue([]);
  fake.runners.setup.mockResolvedValue({ pairCommand: "dispand-runner pair", image: "ghcr.io/polystartup/dispand-runner:sha-0123456", ref: "main" });
  const { user } = mount("owner");
  expect(
    await within(card()).findByText("Developer needs to run code, so it works through Claude Code or Codex on a machine of yours, connected by a runner."),
  ).toBeTruthy();

  await user.click(within(card()).getByRole("button", { name: "Create it later" }));
  expect(within(card()).getByText("Developer waits for a runner.")).toBeTruthy();
  // Still a step: the draft waits, so the setup isn't ready.
  expect(within(card()).getByText("1 step before it can run")).toBeTruthy();

  await user.click(within(card()).getByRole("button", { name: "Connect a runner" }));
  // The in-app Add Runner flow, in the card: each target, then the command that pairs it.
  expect(await within(card()).findByRole("radiogroup", { name: "Where the runner goes" })).toBeTruthy();
  expect(within(card()).getByLabelText("Pair command")).toBeTruthy();
});

test("SetupPart › a draft waiting for a model shows the key step; a member reads that a manager finishes it", async () => {
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: null,
    steps: [{ kind: "harness", name: "Writer", draft: true }],
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  mount("owner");
  expect(await within(card()).findByText("Writer needs an AI model.")).toBeTruthy();
  expect(within(card()).getByLabelText("API key")).toBeTruthy();
  expect(within(card()).getByRole("button", { name: "Connect" })).toBeTruthy();
  cleanup();

  mount("member");
  expect(await within(card()).findByText("Writer needs an AI model. A workspace manager finishes this.")).toBeTruthy();
  expect(within(card()).queryByLabelText("API key")).toBeNull();
  expect(within(card()).queryByRole("button")).toBeNull();
});

test("SetupPart › the runner flow stays open as the step turns to set-up, and a failed later read keeps the card", async () => {
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: null,
    steps: [{ kind: "runner", name: "Developer", draft: true }],
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  fake.runners.list.mockResolvedValue([]);
  fake.runners.setup.mockResolvedValue({ pairCommand: "dispand-runner pair", image: "ghcr.io/polystartup/dispand-runner:sha-0123456", ref: "main" });
  const { user, update } = mount("owner");
  await user.click(await within(card()).findByRole("button", { name: "Connect a runner" }));
  expect(await within(card()).findByRole("radiogroup", { name: "Where the runner goes" })).toBeTruthy();

  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: null,
    steps: [{ kind: "set-up", name: "Developer", pluginId: "plugin_1" }],
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  update(run(message("m2", "assistant", "Waiting for the runner.", 3)));
  await waitFor(() => expect(fake.tools.setupReadiness).toHaveBeenCalledTimes(2));
  expect(within(card()).getByRole("radiogroup", { name: "Where the runner goes" })).toBeTruthy();

  fake.tools.setupReadiness.mockRejectedValue(new Error("offline"));
  update(run(message("m2", "assistant", "Waiting for the runner.", 3), message("m3", "assistant", "Still waiting.", 4)));
  await waitFor(() => expect(fake.tools.setupReadiness).toHaveBeenCalledTimes(3));
  expect(within(card()).getByRole("radiogroup", { name: "Where the runner goes" })).toBeTruthy();
  expect(within(card()).queryByText("Could not read what the setup needs.")).toBeNull();
});

test("SetupPart › a draft that can run now opens its plugin's Set up; a connected runner goes straight to its CLI; one model form serves every draft", async () => {
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: null,
    steps: [
      { kind: "set-up", name: "Developer", pluginId: "plugin_1" },
      { kind: "runner", name: "Tester", draft: true },
      { kind: "harness", name: "Writer", draft: true },
      { kind: "harness", name: "Editor", draft: true },
    ],
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  fake.plugins.list.mockResolvedValue([generatedPlugin({ id: "plugin_1", name: "Generated: Software factory" })]);
  fake.runners.list.mockResolvedValue([runnerRow({ id: "runner_1", name: "Workstation" })]);
  fake.harnesses.list.mockResolvedValue([]);
  const { user } = mount("owner");
  expect(await within(card()).findByText("Developer is a draft that can run now: set it up.")).toBeTruthy();
  // One key step for the model both drafts wait for.
  expect(within(card()).getByText("Editor needs an AI model.")).toBeTruthy();
  expect(within(card()).getAllByLabelText("API key")).toHaveLength(1);

  await user.click(within(card()).getByRole("button", { name: "Connect a runner" }));
  expect(await screen.findByRole("dialog", { name: "New CLI harness" })).toBeTruthy();
  await user.keyboard("{Escape}");

  await user.click(within(card()).getByRole("button", { name: "Set up" }));
  expect(await screen.findByRole("dialog", { name: /Generated: Software factory/ })).toBeTruthy();
  expect(fake.plugins.list).toHaveBeenCalled();
});

test("SetupPart › an item a partly applied proposal didn't make is a step, with why", async () => {
  const unmade = [
    { kind: "item-refused" as const, tool: "tables_create", name: "Issues" },
    { kind: "item-not-made" as const, tool: "fields_create", name: null },
    { kind: "item-refused" as const, tool: "agents_create", name: "Mailer", interrupted: true as const },
  ];
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: "Software factory",
    steps: unmade,
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  mount("owner");
  expect(await within(card()).findByText("Create a table: Issues")).toBeTruthy();
  expect(within(card()).getByText("Refused when it was made. Ask in this conversation to propose it again.")).toBeTruthy();
  expect(within(card()).getByText("Add a field to a table")).toBeTruthy();
  expect(within(card()).getByText("Not made yet. Ask in this conversation to go on.")).toBeTruthy();
  expect(within(card()).getByText("Cut short when the server stopped, so it may have been made. Ask in this conversation to check.")).toBeTruthy();
  expect(within(card()).getByRole("status").textContent).toBe("3 steps before it can run");
  // The agent's to propose again, not a person's to do.
  expect(within(card()).queryByText(/ of \d done/)).toBeNull();
});

test("SetupPart › a colleague of a shared conversation's person may clear a step, which wakes nobody's agent, and is told nothing waits for them", async () => {
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: "Software factory",
    ready: false,
    startsAlone: false,
    done: [],
    asked: [],
    waiting: 2,
    steps: [step(gmail), { kind: "item-not-made", tool: "agents_create", name: "Clerk" }],
  });
  fake.tools.authorize.mockResolvedValue({ url: `${window.location.href}#gone` });
  const { user } = mount("member", run(), "Ada");
  expect(await within(card()).findByText(/Clerk/)).toBeTruthy();
  expect(card().textContent).not.toMatch(/Ask in this conversation|waits? for your answer/);
  await user.click(await within(card()).findByRole("button", { name: /Sign in/ }));
  await waitFor(() => expect(fake.tools.authorize).toHaveBeenCalledWith({ id: "tool_gmail" }, expect.anything()));
});

test("SetupPart › settings saved on the card name its conversation, and the step done shows as Dispand's line, never as the owner's message", async () => {
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: "Software factory",
    steps: [step(github)],
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  fake.tools.fillSettings.mockResolvedValue(github as never);
  const { user, update } = mount("owner");
  await user.type(await within(card()).findByLabelText("Personal access token"), "t");
  await user.click(within(card()).getByRole("button", { name: "Save settings" }));
  // The server wakes this conversation once the step is done.
  expect(fake.tools.fillSettings).toHaveBeenCalledWith(
    { id: "tool_github", settings: { token: "t" }, reviewed: "as-opened", runId: "run_1" },
    expect.anything(),
  );

  const event = { kind: "event", event: "settings-saved", toolId: "tool_github", name: "GitHub" };
  update(run(message("e1", "user", "[Dispand, not the person] …", 3, event)));
  expect(await screen.findByText("GitHub’s settings are saved")).toBeTruthy();
  expect(screen.queryByText("[Dispand, not the person] …")).toBeNull();
});

test("SetupPart › a model or a runner connected from the card shows as Dispand's line", async () => {
  fake.tools.setupReadiness.mockResolvedValue({ made: true, title: null, steps: [], done: [], asked: [], waiting: 0, ready: true, startsAlone: false });
  const event = { kind: "event", event: "runner-connected", harnessId: "harness_1", name: "Codex" };
  mount("owner", run(message("e1", "user", "[Dispand, not the person] …", 3, event)));
  expect(await screen.findByText("Codex is connected on its runner")).toBeTruthy();
  expect(screen.queryByText("[Dispand, not the person] …")).toBeNull();
});

test("SetupPart › a drafted agent set up from the card shows as Dispand's line", async () => {
  fake.tools.setupReadiness.mockResolvedValue({ made: true, title: null, steps: [], done: [], asked: [], waiting: 0, ready: true, startsAlone: false });
  const event = { kind: "event", event: "agent-set-up", agentId: "agent_1", name: "Developer" };
  mount("owner", run(message("e1", "user", "[Dispand, not the person] …", 3, event)));
  expect(await screen.findByText("Developer is set up")).toBeTruthy();
});

const asked = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: "Add a sender",
  note: null,
  instructions: ["Open [the settings](https://mail.example/settings).", "Choose **Add**."],
  otherwise: null,
  required: true,
  state: "open" as const,
  changedAt: null,
  manager: null,
  ...over,
});

test("SetupPart › the person opens an asked step's instructions without ticking it, then ticks it", async () => {
  const optional = asked("sts_2", { title: "Turn off the responder", note: "People get two replies.", instructions: [], required: false });
  fake.tools.setupReadiness.mockResolvedValue({
    made: false,
    title: null,
    steps: [],
    done: [],
    asked: [asked("sts_1"), optional],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  fake.tools.tickSetupStep.mockResolvedValue(undefined as never);
  const { user } = mount("member");
  const box = await within(card()).findByRole<HTMLInputElement>("checkbox", { name: "Add a sender" });
  // An optional step holds nothing back, so it isn't among those left.
  expect(within(card()).getByText("0 of 2 done")).toBeTruthy();
  expect(within(card()).getByText("1 step before it can run")).toBeTruthy();
  expect(within(card()).getByText("Optional. People get two replies.")).toBeTruthy();

  const how = within(card()).getByRole("button", { name: /Add a sender/ });
  expect(how.getAttribute("aria-expanded")).toBe("false");
  await user.click(how);
  expect(within(card()).getByText("Add").tagName).toBe("STRONG");
  // A link says where it goes, as in the agent's messages.
  expect(within(card()).getByText("(https://mail.example/settings)")).toBeTruthy();
  expect(box.checked).toBe(false);
  expect(fake.tools.tickSetupStep).not.toHaveBeenCalled();

  fake.tools.setupReadiness.mockResolvedValue({
    made: false,
    title: null,
    steps: [],
    done: [],
    asked: [asked("sts_1", { state: "done" }), optional],
    waiting: 0,
    ready: true,
    startsAlone: false,
  });
  await user.click(box);
  expect(fake.tools.tickSetupStep).toHaveBeenCalledWith({ runId: "run_1", stepId: "sts_1", state: "done" }, expect.anything());
  expect(await within(card()).findByText("Everything needed is done")).toBeTruthy();
  expect(box.checked).toBe(true);
  expect(how.getAttribute("aria-expanded")).toBe("true");
});

test("SetupPart › a list its agent took back whole leaves no card", async () => {
  fake.tools.setupReadiness.mockResolvedValue({
    made: false,
    title: null,
    steps: [],
    done: [],
    asked: [asked("sts_1")],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  const { update } = mount("owner");
  expect(await within(card()).findByText("Add a sender")).toBeTruthy();
  fake.tools.setupReadiness.mockResolvedValue({ made: false, title: null, steps: [], done: [], asked: [], waiting: 0, ready: false, startsAlone: false });
  update(run(message("m2", "assistant", "No need for it any more.", 3)));
  await waitFor(() => expect(screen.queryByRole("region", { name: "Setup" })).toBeNull());
});

test("SetupPart › a tick that fails says so and leaves the box as it was", async () => {
  fake.tools.setupReadiness.mockResolvedValue({
    made: false,
    title: null,
    steps: [],
    done: [],
    asked: [asked("sts_1")],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  fake.tools.tickSetupStep.mockRejectedValue(new Error("offline"));
  const { user } = mount("owner");
  const box = await within(card()).findByRole<HTMLInputElement>("checkbox", { name: "Add a sender" });
  await user.click(box);
  expect((await within(card()).findByRole("alert")).textContent).toBeTruthy();
  expect(box.checked).toBe(false);
});

test("SetupPart › a colleague reads the asked steps and their instructions, with nothing to tick", async () => {
  const done = asked("sts_2", { title: "Open an account", state: "done" });
  fake.tools.setupReadiness.mockResolvedValue({
    made: false,
    title: null,
    steps: [],
    done: [],
    asked: [asked("sts_1"), done],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  const { user } = mount("owner", run(), "Ada");
  await user.click(await within(card()).findByRole("button", { name: /Add a sender/ }));
  expect(within(card()).getByText("Add")).toBeTruthy();
  expect(within(card()).queryByRole("checkbox")).toBeNull();
  expect(within(card()).getByText("To do")).toBeTruthy();
  expect(within(card()).getByText("Done")).toBeTruthy();
});

test("SetupPart › a step Dispand checks has no box to tick, says how to do it to who can, and what the tool refused", async () => {
  const refused = [
    { ...step(github), refused: true as const },
    { ...step(gmail), refused: true as const },
  ];
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: "Software factory",
    steps: refused,
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  const { user } = mount("owner");
  expect(await within(card()).findByText("GitHub refused this key. Copy it again and check nothing is missing.")).toBeTruthy();
  expect(await within(card()).findByText("Gmail refused this sign-in. Sign in again.")).toBeTruthy();
  expect(within(card()).queryByText(/^Connected/)).toBeNull();
  expect(within(card()).queryByRole("checkbox")).toBeNull();
  const [how] = within(card()).getAllByRole("button", { name: /How to do this/ });
  await user.click(how!);
  expect(within(card()).getByText("Create one, or copy the one you have, whole.")).toBeTruthy();
  cleanup();

  // A member signs in themselves, and a manager enters the key.
  mount("member");
  expect(await within(card()).findAllByRole("button", { name: /How to do this/ })).toHaveLength(1);
});

test("SetupPart › finished steps stay, ticked and counted; a list done whole is folded when the conversation opens again, not as it is finished", async () => {
  const done = [{ kind: "tool" as const, id: "tool_gmail", name: "Gmail", at: at(1) }];
  const one = { made: true, title: "Software factory", steps: [], done, waiting: 0 };
  fake.tools.setupReadiness.mockResolvedValue({ ...one, asked: [asked("sts_1")], ready: false, startsAlone: false });
  fake.tools.tickSetupStep.mockResolvedValue(undefined as never);
  const { user } = mount("owner");
  expect(await within(card()).findByText("1 of 2 done")).toBeTruthy();
  expect(within(card()).getByText("Connected")).toBeTruthy();

  fake.tools.setupReadiness.mockResolvedValue({ ...one, asked: [asked("sts_1", { state: "done", changedAt: at(2) })], ready: true, startsAlone: false });
  const box = within(card()).getByRole("checkbox", { name: "Add a sender" });
  await user.click(box);
  const all = await within(card()).findByRole("button", { name: "2 of 2 done" });
  expect(all.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(box);
  cleanup();

  mount("owner");
  const folded = await within(card()).findByRole("button", { name: "2 of 2 done" });
  expect(folded.getAttribute("aria-expanded")).toBe("false");
  expect(within(card()).getByText(/^Finished Jan 1, 2026/)).toBeTruthy();
  expect(within(card()).queryByText("Gmail")).toBeNull();
  await user.click(folded);
  expect(within(card()).getByText("Gmail")).toBeTruthy();
});

test("SetupPart › the person says they can't do a step: the card says what the agent does instead, until they can after all", async () => {
  const base = { made: false, title: null, steps: [], done: [], waiting: 0 };
  const other = asked("sts_2", { title: "Find your VAT number", instructions: [] });
  fake.tools.setupReadiness.mockResolvedValue({ ...base, asked: [asked("sts_1"), other], ready: false, startsAlone: false });
  fake.tools.tickSetupStep.mockResolvedValue(undefined as never);
  const { user } = mount("owner");
  await user.click(await within(card()).findByRole("button", { name: /Add a sender/ }));
  const cant = { state: "cant" as const, otherwise: "I’ll reply from your own address instead." };
  fake.tools.setupReadiness.mockResolvedValue({
    ...base,
    asked: [asked("sts_1", cant), asked("sts_2", { ...other, state: "cant" })],
    ready: false,
    startsAlone: false,
  });
  await user.click(within(card()).getByRole("button", { name: "I can’t do this" }));
  expect(fake.tools.tickSetupStep).toHaveBeenCalledWith({ runId: "run_1", stepId: "sts_1", state: "cant" }, expect.anything());
  expect(await within(card()).findByText("You said you can’t. I’ll reply from your own address instead.")).toBeTruthy();
  // No other way known yet for the second: it is still to do.
  expect(within(card()).getByText("You said you can’t. The agent looks for another way.")).toBeTruthy();
  expect(within(card()).getByText("1 step before it can run")).toBeTruthy();
  expect(within(card()).getByText("0 of 1 done")).toBeTruthy();

  const can = within(card()).getByRole("button", { name: "I can do it after all" });
  expect(document.activeElement).toBe(can);
  await user.click(can);
  expect(fake.tools.tickSetupStep).toHaveBeenLastCalledWith({ runId: "run_1", stepId: "sts_1", state: "open" }, expect.anything());
});

test("SetupPart › a manager's step has no tick: its person picks a manager and sends it, then reads whom it waits for", async () => {
  const managers = [
    { userId: "ada", name: "Ada" },
    { userId: "mia", name: "Mia" },
  ];
  const held = asked("sts_m", {
    title: "A manager adds Gmail",
    note: "Only a person who manages the workspace can approve these: send them to one.",
    instructions: [],
  });
  fake.tools.setupReadiness.mockResolvedValue({
    made: false,
    title: null,
    steps: [],
    done: [],
    asked: [{ ...held, manager: { managers, sentTo: null } }],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  fake.tools.sendSetupStep.mockResolvedValue(undefined as never);
  const { user } = mount("member");
  expect(await within(card()).findByText("A manager adds Gmail")).toBeTruthy();
  expect(within(card()).queryByRole("checkbox")).toBeNull();
  const send = within(card()).getByRole<HTMLButtonElement>("button", { name: "Send" });
  expect(send.disabled).toBe(true);
  await user.click(within(card()).getByRole("combobox", { name: "Pick a manager" }));
  await user.click(await screen.findByRole("option", { name: "Mia" }));
  fake.tools.setupReadiness.mockResolvedValue({
    made: false,
    title: null,
    steps: [],
    done: [],
    asked: [{ ...held, manager: { managers, sentTo: "mia" } }],
    waiting: 1,
    ready: false,
    startsAlone: false,
  });
  await user.click(send);
  expect(fake.tools.sendSetupStep).toHaveBeenCalledWith({ runId: "run_1", stepId: "sts_m", managerId: "mia" }, expect.anything());
  expect(await within(card()).findByText("Sent to Mia: it waits for their approval in their Inbox.")).toBeTruthy();
  expect(within(card()).queryByRole("button", { name: "Send" })).toBeNull();
});

test("SetupPart › a manager's step that failed to send clears its error when another manager is picked", async () => {
  const managers = [
    { userId: "ada", name: "Ada" },
    { userId: "mia", name: "Mia" },
  ];
  const held = asked("sts_m", { title: "A manager adds Gmail", note: "Send it to a manager.", instructions: [] });
  fake.tools.setupReadiness.mockResolvedValue({
    made: false,
    title: null,
    steps: [],
    done: [],
    asked: [{ ...held, manager: { managers, sentTo: null } }],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  fake.tools.sendSetupStep.mockRejectedValue(new Error("offline"));
  const { user } = mount("member");
  await within(card()).findByText("A manager adds Gmail");
  await user.click(within(card()).getByRole("combobox", { name: "Pick a manager" }));
  await user.click(await screen.findByRole("option", { name: "Ada" }));
  await user.click(within(card()).getByRole("button", { name: "Send" }));
  expect(await within(card()).findByRole("alert")).toBeTruthy();
  await user.click(within(card()).getByRole("combobox", { name: "Pick a manager" }));
  await user.click(await screen.findByRole("option", { name: "Mia" }));
  expect(within(card()).queryByRole("alert")).toBeNull();
});

test("SetupPart › asking about a step adds to the draft and takes the person to it, sending nothing", async () => {
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: null,
    steps: [step(gmail)],
    done: [],
    asked: [asked("sts_1")],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  const { user } = mount("owner");
  const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
  await user.type(input, "Thanks");
  await user.click(await within(card()).findByRole("button", { name: /Add a sender/ }));
  await user.click(within(card()).getByRole("button", { name: "Ask about this" }));
  expect(input.value).toBe("Thanks\n\nAbout “Add a sender”: ");
  expect(document.activeElement).toBe(input);
  await user.click(within(card()).getByRole("button", { name: /How to do this/ }));
  await user.click(within(card()).getAllByRole("button", { name: "Ask about this" })[0]!);
  expect(input.value).toContain("About “Sign in to Gmail”: ");
  expect(onSend).not.toHaveBeenCalled();
});

test("SetupPart › a keyless catalog tool that refused its listing says why and lets the person try again", async () => {
  const exa = toolRow({
    id: "tool_exa",
    name: "Exa",
    auth: "none",
    catalogId: "exa",
    signIn: "none",
    actionsError: JSON.stringify({ key: "tools.fail.refusedHeaders", values: { host: "mcp.exa.ai", status: 403 } }),
  });
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: "Research desk",
    steps: [step(exa)],
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  const { user } = mount("owner");
  fake.tools.get.mockImplementation(async () => exa);
  fake.tools.catalog.mockResolvedValue([{ id: "exa", name: "Exa", kind: "http", settings: [] }] as never);
  fake.tools.refresh.mockResolvedValue({ ...exa, actionsError: null } as never);
  expect(await within(card()).findByText(/mcp\.exa\.ai refused the request \(403\)/)).toBeTruthy();
  // Nothing to fill in here: no field, and its page stays one click away.
  expect(within(card()).queryByRole("textbox")).toBeNull();
  expect(within(card()).getByRole("link", { name: "Open its settings" }).getAttribute("href")).toBe("/settings/tools?tool=tool_exa");
  await user.click(within(card()).getByRole("button", { name: "Try again" }));
  expect(fake.tools.refresh).toHaveBeenCalledWith({ id: "tool_exa" }, expect.anything());
});

test("SetupPart › a tool of private mailboxes: any member connects their own on the card, never asked for a manager", async () => {
  const APP_CODE = "pat-app-pass"; // invented
  const mailbox = toolRow({
    id: "tool_mail",
    name: "Mail (IMAP)",
    url: "mail+imap:",
    auth: "none",
    catalogId: "imap",
    signInMode: "private",
    signIn: "needed",
  });
  fake.tools.setupReadiness.mockResolvedValue({
    made: true,
    title: null,
    steps: [{ ...step(mailbox), own: true }],
    done: [],
    asked: [],
    waiting: 0,
    ready: false,
    startsAlone: false,
  });
  const { user } = mount("member");
  fake.tools.get.mockImplementation(async () => mailbox);
  fake.tools.catalog.mockResolvedValue([{ id: "imap", name: "Mail (IMAP)", kind: "http", settings: [] }] as never);
  fake.tools.connectMailbox.mockResolvedValue(mailbox);
  await user.type(await within(card()).findByLabelText("Email address"), "pat@gmx.net");
  await user.type(within(card()).getByLabelText("App password"), APP_CODE);
  expect(within(card()).queryByText(/A workspace manager finishes this/)).toBeNull();
  await user.click(within(card()).getByRole("button", { name: "Connect" }));
  // How to do it is theirs to read too.
  expect(within(card()).getByText("How to do this")).toBeTruthy();
  // The server wakes this conversation once the step is done.
  expect(fake.tools.connectMailbox.mock.calls[0]![0]).toEqual({
    id: "tool_mail",
    settings: { address: "pat@gmx.net", password: APP_CODE },
    runId: "run_1",
  });
});
