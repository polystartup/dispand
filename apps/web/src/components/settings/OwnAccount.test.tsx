// @vitest-environment jsdom
import { say } from "@dispand/domain/messages/index.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../../test/jsdom-shims.ts";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { orpc } = await import("../../lib/api.ts");
const { toolRow } = await import("../../test/fixtures.ts");
const { Accounts, RefreshDialog } = await import("./OwnAccount.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

type Row = ReturnType<typeof toolRow>;
const gmail = (given: Record<string, unknown> = {}) =>
  toolRow({ id: "tool_gmail", name: "Gmail", catalogId: "gmail", auth: "oauth", oauthStatus: "connected", signInMode: "shared", ...given } as never);
const priv = (given: Record<string, unknown> = {}) =>
  toolRow({
    id: "tool_gmail_private",
    name: "Gmail (private)",
    serverName: "Gmail",
    catalogId: "gmail",
    auth: "oauth",
    oauthStatus: "authorize",
    signInMode: "private",
    mine: null,
    ...given,
  } as never);
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

function accounts(rows: Row[], opened: Row = rows[0]!, agents: { id: string; name: string }[] = []) {
  fake.tools.allowedAgents.mockResolvedValue(agents);
  const [onSignIn, onFresh] = [vi.fn(), vi.fn()];
  const queries = client();
  queries.setQueryData(orpc.tools.list.queryKey(), rows as never);
  render(
    <QueryClientProvider client={queries}>
      <Accounts tool={opened} busy={false} onSignIn={onSignIn} onFresh={onFresh} />
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), onSignIn, onFresh };
}

const mineConnected = (extra: Record<string, unknown> = {}) => priv({ oauthStatus: "connected", mine: { status: "connected", error: null }, ...extra });

test("not connected: the status says so in words and Connect my account signs the person in privately", async () => {
  fake.tools.connect.mockResolvedValue({ toolId: "tool_gmail_private", url: "about:blank" });
  const { user } = accounts([gmail(), priv()]);
  const your = screen.getByRole("group", { name: "Your account" });
  expect(within(your).getAllByRole("status")[0]!.textContent).toBe("Not connected");
  expect(within(your).queryByRole("button", { name: "Disconnect my account" })).toBeNull();
  expect(within(your).queryByRole("button", { name: "Share this account" })).toBeNull();
  await user.click(within(your).getByRole("button", { name: "Connect my account" }));
  expect(fake.tools.connect.mock.calls[0]![0]).toEqual({ id: "tool_gmail", account: "private" });
});

test("connecting: the status and the busy button", async () => {
  fake.tools.connect.mockReturnValue(new Promise(() => {}));
  const { user } = accounts([gmail(), priv()]);
  await user.click(screen.getByRole("button", { name: "Connect my account" }));
  expect(within(screen.getByRole("group", { name: "Your account" })).getAllByRole("status")[0]!.textContent).toBe("Connecting…");
  expect((screen.getByRole("button", { name: "Connect my account" }) as HTMLButtonElement).disabled).toBe(true);
});

test("a sign-in that stopped working says so in words, with a warning icon, and offers Sign in again; the allowed agents are kept", async () => {
  accounts([gmail(), priv({ oauthStatus: "reauthorize", mine: { status: "reauthorize", error: null } })], undefined, [{ id: "agent_1", name: "Mail desk" }]);
  const your = screen.getByRole("group", { name: "Your account" });
  expect(within(your).getAllByRole("status")[0]!.textContent).toBe("Sign-in stopped working");
  expect(your.querySelector("svg")).toBeTruthy();
  expect(within(your).getByRole("button", { name: "Sign in again" })).toBeTruthy();
  expect(await within(your).findByText("Mail desk")).toBeTruthy();
});

test("the tool's address must be replaced: a manager must give it first, and no Sign in again is offered", () => {
  // Whatever became of their own sign-in.
  accounts([gmail(), priv({ oauthStatus: "reauthorize", needsAddress: true, mine: { status: "reauthorize", error: null } })]);
  const your = screen.getByRole("group", { name: "Your account" });
  expect(within(your).getByText("A manager must give this tool its new address first.")).toBeTruthy();
  expect(within(your).queryByRole("button", { name: /Sign in again|Connect my account/ })).toBeNull();
});

test("an address or a client that changed leaves the person not connected, with Connect again", async () => {
  accounts([gmail(), priv({ oauthStatus: "authorize", mine: null })]);
  expect(within(screen.getByRole("group", { name: "Your account" })).getAllByRole("status")[0]!.textContent).toBe("Not connected");
  expect(screen.getByRole("button", { name: "Connect my account" })).toBeTruthy();
});

test("connected: Disconnect ends only the person's own sign-in, and its page then says Not connected", async () => {
  fake.tools.disconnectMine.mockResolvedValue(priv());
  // Opened on the private tool itself, as its sign-in comes back to it.
  const { user, onFresh } = accounts([mineConnected(), gmail()]);
  fake.tools.list.mockResolvedValue([priv(), gmail()] as never);
  expect(within(screen.getByRole("group", { name: "Your account" })).getAllByRole("status")[0]!.textContent).toBe("Connected");
  await user.click(screen.getByRole("button", { name: "Disconnect my account" }));
  await waitFor(() => expect(fake.tools.disconnectMine).toHaveBeenCalled());
  expect(fake.tools.disconnectMine.mock.calls[0]![0]).toEqual({ id: "tool_gmail_private" });
  await waitFor(() => expect(onFresh).toHaveBeenCalledWith(expect.objectContaining({ id: "tool_gmail_private", mine: null })));
  // Its button is gone: the keyboard stays in the section.
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Your account" })));
});

test("a Disconnect that fails says so, on a private account and on a shared one", async () => {
  fake.tools.disconnectMine.mockRejectedValue(new Error("no"));
  const { user } = accounts([gmail({ connectedByMe: true }), mineConnected()]);
  for (const name of ["Disconnect my account", "Disconnect"]) await user.click(screen.getByRole("button", { name }));
  await waitFor(() => expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual(Array(2).fill("Could not disconnect this account. Try again.")));
});

test("the agents allowed that can't be read say so", async () => {
  const queries = client();
  queries.setQueryData(orpc.tools.list.queryKey(), [gmail(), mineConnected()] as never);
  fake.tools.allowedAgents.mockRejectedValue(new Error("no"));
  render(
    <QueryClientProvider client={queries}>
      <Accounts tool={gmail()} busy={false} onSignIn={() => {}} onFresh={() => {}} />
    </QueryClientProvider>,
  );
  expect((await screen.findByRole("alert")).textContent).toBe("Could not load the agents allowed. Reload the page to try again.");
});

test("agents allowed is a list under a visible heading; each Remove names its agent, the row is busy, then gone, announced", async () => {
  let release!: () => void;
  fake.tools.removeAllowedAgent.mockReturnValue(new Promise((resolve) => (release = () => resolve(undefined as never))));
  const { user } = accounts([gmail(), mineConnected()], undefined, [
    { id: "agent_1", name: "Mail desk" },
    { id: "agent_2", name: "Sales" },
  ]);
  fake.tools.allowedAgents.mockResolvedValue([{ id: "agent_2", name: "Sales" }]);
  const list = await screen.findByRole("list", { name: "Agents allowed to use it" });
  expect(within(list).getAllByRole("listitem")).toHaveLength(2);
  await user.click(within(list).getByRole("button", { name: "Remove Mail desk" }));
  expect(fake.tools.removeAllowedAgent.mock.calls[0]![0]).toEqual({ id: "tool_gmail_private", agentId: "agent_1" });
  expect(within(list).getByText("Mail desk").closest("li")!.getAttribute("aria-busy")).toBe("true");
  release();
  expect(await screen.findByText("Mail desk removed.")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Remove Mail desk" })).toBeNull());
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Agents allowed to use it" }));
});

test("of two agents of one name, Remove removes the one of its row", async () => {
  fake.tools.removeAllowedAgent.mockResolvedValue(undefined);
  const { user } = accounts([gmail(), mineConnected()], undefined, [
    { id: "agent_1", name: "Mail desk" },
    { id: "agent_2", name: "Mail desk" },
  ]);
  await user.click((await screen.findAllByRole("button", { name: "Remove Mail desk" }))[1]!);
  expect(fake.tools.removeAllowedAgent.mock.calls[0]![0]).toEqual({ id: "tool_gmail_private", agentId: "agent_2" });
});

test("after Sign in again, the page says whether what the person allowed was kept or ended, until they allow an agent again", async () => {
  const kept =
    "You signed in again to the same account: the agents you allowed to use it are kept, and so are the triggers that still had it. Allow it again in any trigger that dropped it.";
  const ended = "Your agents and triggers need your permission again, because Dispand couldn't confirm it is the same account.";
  const empty = "No agent has used it yet.";
  const desk = [{ id: "agent_1", name: "Mail desk" }];
  const shown = async (mine: object, agents: typeof desk) => {
    accounts([gmail(), mineConnected({ mine: { status: "connected", error: null, ...mine } })], undefined, agents);
    await (agents.length ? screen.findByText("Mail desk") : waitFor(() => expect(screen.queryByText(empty) ?? screen.queryByText(ended)).toBeTruthy()));
    const lines = [kept, ended, empty].filter((line) => screen.queryByText(line));
    cleanup();
    return lines;
  };
  expect(await shown({ renewed: "kept" }, desk)).toEqual([kept]);
  expect(await shown({ renewed: "kept" }, [])).toEqual([kept, empty]);
  expect(await shown({ renewed: "ended" }, [])).toEqual([ended]);
  expect(await shown({ renewed: "ended" }, desk)).toEqual([]);
  expect(await shown({}, desk)).toEqual([]);
  // It stopped working since.
  expect(await shown({ renewed: "kept", status: "reauthorize" }, desk)).toEqual([]);
});

test("no agent allowed yet says so", async () => {
  accounts([gmail(), mineConnected()]);
  expect(await screen.findByText("No agent has used it yet.")).toBeTruthy();
});

test("Share this account asks first with its sentence, names the account, and the safe button closes it and returns focus", async () => {
  fake.tools.shareMine.mockResolvedValue(gmail({ name: "support@" }) as never);
  const { user } = accounts([gmail(), mineConnected()]);
  const open = screen.getByRole("button", { name: "Share this account" });
  await user.click(open);
  const dialog = screen.getByRole("dialog", { name: "Share your Gmail account with the workspace?" });
  expect(within(dialog).getByText(/It becomes a shared account\. Every agent given it reads it, whoever runs that agent/)).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("heading")));
  await user.type(within(dialog).getByLabelText("Name of this account"), "support@");
  await user.click(within(dialog).getByRole("button", { name: "Share this account" }));
  expect(fake.tools.shareMine.mock.calls[0]![0]).toEqual({ id: "tool_gmail_private", name: "support@" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("Keep it private and Escape close the dialog, share nothing and return focus", async () => {
  const { user } = accounts([gmail(), mineConnected()]);
  const open = screen.getByRole("button", { name: "Share this account" });
  await user.click(open);
  await user.click(screen.getByRole("button", { name: "Keep it private" }));
  await waitFor(() => expect(document.activeElement).toBe(open));
  await user.click(open);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(fake.tools.shareMine).not.toHaveBeenCalled();
});

test("a share that fails says so inside the dialog, which stays open to retry or keep it private", async () => {
  fake.tools.shareMine.mockRejectedValue(new Error("no"));
  const { user } = accounts([gmail(), mineConnected()]);
  await user.click(screen.getByRole("button", { name: "Share this account" }));
  const dialog = screen.getByRole("dialog");
  await user.type(within(dialog).getByLabelText("Name of this account"), "support@");
  await user.click(within(dialog).getByRole("button", { name: "Share this account" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("Could not share this account. Try again.");
  expect(within(dialog).getByRole("button", { name: "Keep it private" })).toBeTruthy();
});

test("a share refused for its name says why", async () => {
  fake.tools.shareMine.mockRejectedValue(Object.assign(new Error("A tool is already called “support@”."), { code: "CONFLICT" }));
  const { user } = accounts([gmail(), mineConnected()]);
  await user.click(screen.getByRole("button", { name: "Share this account" }));
  await user.type(screen.getByLabelText("Name of this account"), "support@");
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Share this account" }));
  expect((await within(screen.getByRole("dialog")).findByRole("alert")).textContent).toBe("A tool is already called “support@”.");
});

test("a manager reads who connected, by name, as two lines; Show all expands a long one", async () => {
  const people = Array.from({ length: 10 }, (_, i) => ({ name: `Person ${i}`, connected: i < 3 }));
  const { user } = accounts([gmail(), mineConnected({ people })]);
  expect(screen.getByRole("heading", { name: "Who connected" })).toBeTruthy();
  expect(screen.getByText("Connected: Person 0, Person 1, and Person 2")).toBeTruthy();
  const more = screen.getByRole("button", { name: "Show all" });
  expect(more.getAttribute("aria-expanded")).toBe("false");
  await user.click(more);
  expect(screen.getByRole("button", { name: "Show less" }).getAttribute("aria-expanded")).toBe("true");
});

test("a member sees no Who connected", () => {
  accounts([gmail(), mineConnected()]);
  expect(screen.queryByRole("heading", { name: "Who connected" })).toBeNull();
});

test("shared accounts are listed by name with their status in words; who connected one can disconnect it", async () => {
  fake.tools.disconnectMine.mockResolvedValue(gmail() as never);
  const { user, onSignIn } = accounts(
    [gmail(), gmail({ id: "tool_s", name: "support@", connectedByMe: true }), gmail({ id: "tool_t", name: "sales@", oauthStatus: "reauthorize" }), priv()],
    gmail(),
  );
  // The opened one too, first.
  expect(within(screen.getByRole("list", { name: "Accounts" })).getAllByRole("listitem")[0]!.textContent).toBe("Gmail Connected");
  const list = screen.getByRole("list", { name: "Accounts" });
  expect(within(list).getByText("support@").parentElement!.textContent).toContain("Connected");
  await user.click(within(list).getByRole("button", { name: "Disconnect" }));
  expect(fake.tools.disconnectMine.mock.calls[0]![0]).toEqual({ id: "tool_s" });
  await user.click(within(list).getByRole("button", { name: "Sign in again" }));
  expect(onSignIn.mock.calls[0]![0].id).toBe("tool_t");
});

test("a manager's Refresh dialog returns focus to its opener on the safe button", async () => {
  const opener = { current: null as HTMLButtonElement | null };
  const onConfirm = vi.fn();
  const user = userEvent.setup();
  const page = (open: boolean) => (
    <>
      <button ref={opener}>opener</button>
      {open && <RefreshDialog opener={opener} onConfirm={onConfirm} onClose={() => rerender(page(false))} />}
    </>
  );
  const { rerender } = render(page(true));
  await user.click(screen.getByRole("button", { name: "Keep the current list" }));
  expect(onConfirm).not.toHaveBeenCalled();
  await waitFor(() => expect(document.activeElement).toBe(opener.current));
});

const away = (given: Record<string, unknown> = {}) => gmail({ id: "tool_s", name: "support@", oauthStatus: "authorize", everConnected: true, ...given });

test("the opened shared account has its own row, with Disconnect for who connected it and no second sign-in", async () => {
  fake.tools.disconnectMine.mockResolvedValue(gmail() as never);
  const { user, onFresh } = accounts([gmail({ connectedByMe: true })]);
  fake.tools.list.mockResolvedValue([gmail({ oauthStatus: "authorize", everConnected: true })] as never);
  await user.click(screen.getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(onFresh).toHaveBeenCalledWith(expect.objectContaining({ id: "tool_gmail", oauthStatus: "authorize" })));
  cleanup();
  accounts([away()]);
  expect(screen.getByRole("list", { name: "Accounts" }).textContent).toContain("support@");
  expect(screen.queryByRole("button", { name: "Sign in again" })).toBeNull();
});

test("a disconnected shared account's row says what sharing means before it signs in again, and Cancel signs in to nothing", async () => {
  const { user, onSignIn } = accounts([gmail(), away()]);
  const again = screen.getByRole("button", { name: "Sign in again" });
  await user.click(again);
  const dialog = screen.getByRole("dialog", { name: "Sign in to support@ again?" });
  expect(within(dialog).getByText(/It becomes a shared account\. Every agent given it reads it/)).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(document.activeElement).toBe(again));
  expect(onSignIn).not.toHaveBeenCalled();
  await user.click(again);
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign in again" }));
  expect(onSignIn.mock.calls[0]![0].id).toBe("tool_s");
});

test("the row of a shared account never connected asks Private or shared?", async () => {
  const { user, onSignIn } = accounts([gmail(), away({ everConnected: false })]);
  await user.click(within(screen.getByRole("list", { name: "Accounts" })).getByRole("button", { name: "Connect" }));
  expect(within(screen.getByRole("dialog", { name: "Connect support@" })).getByRole("group", { name: "Private or shared?" })).toBeTruthy();
  expect(onSignIn).not.toHaveBeenCalled();
});

test("a member reads whom to ask on somebody else's disconnected account, with nothing to press", () => {
  accounts([gmail(), away({ askToSignIn: say("tools.askToReconnect", { name: "Ana" }) })]);
  const row = within(screen.getByRole("list", { name: "Accounts" }))
    .getByText("support@")
    .closest("li")!;
  expect(within(row).getByText("Ask Ana or a manager to reconnect it.")).toBeTruthy();
  expect(within(row).queryByRole("button")).toBeNull();
});
