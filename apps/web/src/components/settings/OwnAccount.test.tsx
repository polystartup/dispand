// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../../test/jsdom-shims.ts";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { toolRow } = await import("../../test/fixtures.ts");
const workspace = { role: "manager" };
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({ workspaces: [], current: { organizationId: "o", workspaceId: "w", name: "W", role: workspace.role } }),
}));
const { ChangeWho, OwnAccount } = await import("./OwnAccount.tsx");
const { WhoSignsIn, defaultSignInMode } = await import("./WhoSignsIn.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  workspace.role = "manager";
});

const each = (given: Record<string, unknown> = {}) => toolRow({ auth: "oauth", oauthStatus: "authorize", signInMode: "each", mine: null, ...given } as never);
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

function account(tool = each(), props: { connecting?: boolean } = {}) {
  const onConnect = vi.fn();
  const onChanged = vi.fn();
  render(
    <QueryClientProvider client={client()}>
      <OwnAccount tool={tool} busy={false} connecting={props.connecting ?? false} onConnect={onConnect} onChanged={onChanged} />
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), onConnect, onChanged };
}

test("not connected: the status says so and Connect starts the sign-in", async () => {
  const { user, onConnect } = account();
  expect(screen.getByRole("status").textContent).toBe("Not connected yet");
  expect(screen.queryByRole("checkbox")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Connect my account" }));
  expect(onConnect).toHaveBeenCalled();
});

test("connecting: the status and the busy button", () => {
  account(each({ mine: { status: "authorize", forTriggers: false } }), { connecting: true });
  expect(screen.getByRole("status").textContent).toBe("Connecting…");
  expect((screen.getByRole("button", { name: "Connect my account" }) as HTMLButtonElement).disabled).toBe(true);
});

test("a sign-in that stopped working says so in words and offers Sign in again; the tick keeps its value", () => {
  account(each({ mine: { status: "reauthorize", forTriggers: true } }));
  expect(screen.getByRole("status").textContent).toBe("Sign-in stopped working");
  expect(screen.getByRole("button", { name: "Sign in again" })).toBeTruthy();
  expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(true);
});

test("connected: Disconnect ends only the caller's own sign-in", async () => {
  fake.tools.disconnectMine.mockResolvedValue(each());
  const { user, onChanged } = account(each({ oauthStatus: "connected", mine: { status: "connected", forTriggers: false } }));
  expect(screen.getByRole("status").textContent).toBe("Connected");
  await user.click(screen.getByRole("button", { name: "Disconnect my account" }));
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
  expect(fake.tools.disconnectMine.mock.calls[0]![0]).toEqual({ id: "tool_mail" });
});

test("the tick is a native checkbox that saves, and reverts with its failure said", async () => {
  fake.tools.setForTriggers.mockRejectedValue(new Error("no"));
  const { user, onChanged } = account(each({ mine: { status: "connected", forTriggers: false } }));
  const box = screen.getByRole("checkbox", { name: /Use it for the triggers I own/ }) as HTMLInputElement;
  expect(box.getAttribute("aria-describedby")).toBeTruthy();
  await user.click(box);
  expect(fake.tools.setForTriggers.mock.calls[0]![0]).toEqual({ id: "tool_mail", on: true });
  expect((await screen.findByRole("alert")).textContent).toBe("Could not save. Try again.");
  expect(box.checked).toBe(false);
  expect(onChanged).not.toHaveBeenCalled();
});

test("a manager reads who connected, by name, as two lists; Show all expands a long one", async () => {
  const people = Array.from({ length: 10 }, (_, i) => ({ name: `Person ${i}`, connected: i < 2 }));
  const { user } = account(each({ people }));
  expect(screen.getByRole("heading", { name: "Who connected" })).toBeTruthy();
  const lists = screen.getAllByRole("list");
  expect(lists.map((l) => l.getAttribute("aria-label") ?? "")).toHaveLength(2);
  expect(screen.getByRole("list", { name: "Connected:" }).textContent).toContain("Person 0");
  expect(within(screen.getByRole("list", { name: "Not connected yet:" })).getAllByRole("listitem")).toHaveLength(8);
  const more = screen.getByRole("button", { name: "Show all" });
  expect(more.getAttribute("aria-expanded")).toBe("false");
  await user.click(more);
  expect(screen.getByRole("button", { name: "Show less" }).getAttribute("aria-expanded")).toBe("true");
});

test("a person who is not a manager gets no list of who connected", () => {
  account(each({ mine: { status: "connected", forTriggers: false } }));
  expect(screen.queryByRole("heading", { name: "Who connected" })).toBeNull();
});

function change(tool = each()) {
  const onChanged = vi.fn();
  render(
    <QueryClientProvider client={client()}>
      <ChangeWho tool={tool} onChanged={onChanged} />
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), onChanged };
}

test("only a manager sees Change who signs in", () => {
  workspace.role = "member";
  change();
  expect(screen.queryByRole("button", { name: "Change who signs in" })).toBeNull();
});

test.each([
  ["each", "Switch to one account for the whole workspace?", "Switch to one account", "shared"],
  ["shared", "Switch to each person's own account?", "Switch to each person", "each"],
])("from %s the dialog asks, keeps the focus on its title and switches", async (from, title, confirm, mode) => {
  fake.tools.setSignInMode.mockResolvedValue(each({ signInMode: mode }));
  const { user, onChanged } = change(each({ signInMode: from }));
  await user.click(screen.getByRole("button", { name: "Change who signs in" }));
  const dialog = await screen.findByRole("dialog");
  expect(document.activeElement).toBe(within(dialog).getByText(title));
  await user.click(within(dialog).getByRole("button", { name: confirm }));
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
  expect(fake.tools.setSignInMode.mock.calls[0]![0]).toEqual({ id: "tool_mail", mode });
});

test("Escape and Keep it as it is close the dialog and return the focus to the button", async () => {
  const { user } = change();
  const opener = screen.getByRole("button", { name: "Change who signs in" });
  await user.click(opener);
  await screen.findByRole("dialog");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(opener);
  await user.click(opener);
  await user.click(await screen.findByRole("button", { name: "Keep it as it is" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(opener);
  expect(fake.tools.setSignInMode).not.toHaveBeenCalled();
});

test("a failed switch is said inside the dialog, which stays open", async () => {
  fake.tools.setSignInMode.mockRejectedValue(new Error("no"));
  const { user } = change();
  await user.click(screen.getByRole("button", { name: "Change who signs in" }));
  await user.click(await screen.findByRole("button", { name: "Switch to one account" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not change who signs in. Try again.");
  expect(screen.getByRole("dialog")).toBeTruthy();
});

test("the radio group: Each person for mail and calendar, One account for the rest", async () => {
  expect(["gmail", "microsoft-mail", "microsoft-calendar"].map(defaultSignInMode)).toEqual(["each", "each", "each"]);
  expect(["github", "imap", null].map((id) => defaultSignInMode(id))).toEqual(["shared", "shared", "shared"]);
  const onChange = vi.fn();
  render(<WhoSignsIn value="each" onChange={onChange} />);
  const group = screen.getByRole("group", { name: "Who signs in" });
  const each_ = within(group).getByRole("radio", { name: /Each person, with their own account/ }) as HTMLInputElement;
  expect(each_.checked).toBe(true);
  expect(each_.getAttribute("aria-describedby")).toBeTruthy();
  await userEvent.click(within(group).getByRole("radio", { name: /One account for the whole workspace/ }));
  expect(onChange).toHaveBeenCalledWith("shared");
});

test("why the caller's own sign-in failed shows under the status, with Sign in again", () => {
  account(each({ mine: { status: "authorize", forTriggers: false, error: JSON.stringify({ key: "tools.fail.signInRefused" }) } }));
  expect(screen.getByRole("status").textContent).toContain("The sign-in was refused or cancelled: connect the tool again.");
  expect(screen.getByRole("button", { name: "Sign in again" })).toBeTruthy();
});
