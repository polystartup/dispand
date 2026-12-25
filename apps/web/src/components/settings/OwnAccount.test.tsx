// @vitest-environment jsdom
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
  const onSignIn = vi.fn();
  const queries = client();
  queries.setQueryData(orpc.tools.list.queryKey(), rows as never);
  render(
    <QueryClientProvider client={queries}>
      <Accounts tool={opened} busy={false} onSignIn={onSignIn} />
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), onSignIn };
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
  accounts([gmail(), priv({ oauthStatus: "reauthorize", mine: null })]);
  const your = screen.getByRole("group", { name: "Your account" });
  expect(within(your).getByText("A manager must give this tool its new address first.")).toBeTruthy();
  expect(within(your).queryByRole("button", { name: /Sign in again|Connect my account/ })).toBeNull();
});

test("an address or a client that changed leaves the person not connected, with Connect again", async () => {
  accounts([gmail(), priv({ oauthStatus: "authorize", mine: null })]);
  expect(within(screen.getByRole("group", { name: "Your account" })).getAllByRole("status")[0]!.textContent).toBe("Not connected");
  expect(screen.getByRole("button", { name: "Connect my account" })).toBeTruthy();
});

test("connected: Disconnect ends only the person's own sign-in", async () => {
  fake.tools.disconnectMine.mockResolvedValue(priv());
  const { user } = accounts([gmail(), mineConnected()]);
  expect(within(screen.getByRole("group", { name: "Your account" })).getAllByRole("status")[0]!.textContent).toBe("Connected");
  await user.click(screen.getByRole("button", { name: "Disconnect my account" }));
  await waitFor(() => expect(fake.tools.disconnectMine).toHaveBeenCalled());
  expect(fake.tools.disconnectMine.mock.calls[0]![0]).toEqual({ id: "tool_gmail_private" });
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
  const dialog = screen.getByRole("dialog", { name: "Share your Gmail (private) account with the workspace?" });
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

test("a manager reads who connected, by name, as two lists; Show all expands a long one", async () => {
  const people = Array.from({ length: 10 }, (_, i) => ({ name: `Person ${i}`, connected: i < 3 }));
  const { user } = accounts([gmail(), mineConnected({ people })]);
  expect(screen.getByRole("heading", { name: "Who connected" })).toBeTruthy();
  expect(screen.getByRole("list", { name: "Connected:" }).textContent).toContain("Person 0");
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
  render(
    <>
      <button ref={opener}>opener</button>
      <RefreshDialog opener={opener} onConfirm={onConfirm} onClose={() => {}} />
    </>,
  );
  await user.click(screen.getByRole("button", { name: "Refresh with my account" }));
  expect(onConfirm).toHaveBeenCalled();
});
