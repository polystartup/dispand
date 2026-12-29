// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import "../../test/jsdom-shims.ts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { createQueryClient } from "../../lib/query-client.ts";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
const workspace = { role: "member" };
vi.mock("../../lib/workspace.tsx", () => ({ useWorkspaces: () => ({ current: { role: workspace.role, permissions: permissionsAt(workspace.role) } }) }));
const { PrivateCopy } = await import("./PrivateCopy.tsx");

/** An agent's own budget and limit per Job, as its page reads them. */
const limits = (budget: number | null, jobLimit: number | null) =>
  ({ budget: budget && { cents: budget, period: "month" }, jobLimit: { cents: jobLimit, workspaceCents: 500 }, others: [] }) as never;

beforeEach(() => {
  workspace.role = "member";
  fake.agents.nativePlugins.mockResolvedValue([]);
  fake.agents.privateCopy.mockResolvedValue({ id: "agent_2" });
  fake.spending.agent.mockResolvedValue(limits(null, null));
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const show = (agent: { name: string; builtIn?: string }, language: "en" | "fr" = "en") => {
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <PrivateCopy agent={{ id: "agent_1", ...agent }} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return userEvent.setup();
};

test("it says what won't come along before the copy is made, its title focused, and Escape makes none", async () => {
  const user = show({ name: "Clerk" });
  const button = screen.getByRole("button", { name: "Make a private copy" });
  await user.click(button);
  const dialog = await screen.findByRole("dialog", { name: "Make a private copy of Clerk?" });
  await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("heading")));
  expect(within(dialog).getByText("Its triggers and Jobs, other people's private accounts and notes you can't read won't come along.")).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(button);
  expect(fake.agents.privateCopy).not.toHaveBeenCalled();
});

test("its name can be changed first, and the copy's page opens once it is made", async () => {
  const user = show({ name: "Clerk" });
  await user.click(screen.getByRole("button", { name: "Make a private copy" }));
  const name = await screen.findByLabelText<HTMLInputElement>("Name of the copy");
  expect(name.value).toBe("Clerk (private copy)");
  await user.clear(name);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Make the copy" }).disabled).toBe(true);
  await user.type(name, "Mine");
  await user.click(screen.getByRole("button", { name: "Make the copy" }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/settings/agents/$id", params: { id: "agent_2" } }));
  expect(fake.agents.privateCopy.mock.calls[0]?.[0]).toEqual({ id: "agent_1", name: "Mine" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("in French, the longest name still says it is a copy, and why it couldn't be made is said", async () => {
  fake.agents.privateCopy.mockRejectedValue(new Error("down"));
  const user = show({ name: "x".repeat(100) }, "fr");
  await user.click(screen.getByRole("button", { name: "Faire une copie privée" }));
  const name = await screen.findByLabelText<HTMLInputElement>("Nom de la copie");
  expect(name.value).toHaveLength(100);
  expect(name.value).toMatch(/^x+ \(copie privée\)$/);
  const confirm = screen.getByRole<HTMLButtonElement>("button", { name: "Faire la copie" });
  await waitFor(() => expect(confirm.disabled).toBe(false));
  await user.click(confirm);
  expect((await screen.findByRole("alert")).textContent).toBe("Impossible de faire la copie. Réessayez.");
});

test("a member is told that its native plugins stay behind; a manager, whose copy has them, isn't", async () => {
  fake.agents.nativePlugins.mockResolvedValue(["plugin_1"]);
  const user = show({ name: "Clerk" });
  await user.click(screen.getByRole("button", { name: "Make a private copy" }));
  expect(await screen.findByText(/Nor will its native plugins, which only someone who can install plugins grants\./)).toBeTruthy();
  cleanup();
  workspace.role = "manager";
  const manager = show({ name: "Clerk" });
  await manager.click(screen.getByRole("button", { name: "Make a private copy" }));
  await screen.findByRole("dialog");
  expect(screen.queryByText(/native plugins/)).toBeNull();
});

test("the default name of an agent with a long name never ends its cut in half an emoji", async () => {
  // The cut falls in the middle of one.
  const user = show({ name: `${"x".repeat(84)}${"😀".repeat(8)}` });
  await user.click(screen.getByRole("button", { name: "Make a private copy" }));
  const { value } = await screen.findByLabelText<HTMLInputElement>("Name of the copy");
  expect(value).toBe(`${"x".repeat(84)} (private copy)`);
  expect(value.isWellFormed()).toBe(true);
});

test("a budget or a limit per Job of its own is said to stay behind, and nothing without one", async () => {
  const line = "A budget or limit per Job of its own won't come along either: the workspace's limits apply to the copy.";
  for (const [budget, jobLimit, said] of [
    [900, null, true],
    [null, 90, true],
    [null, null, false],
  ] as const) {
    fake.spending.agent.mockResolvedValue(limits(budget, jobLimit));
    const user = show({ name: "Clerk" });
    await user.click(screen.getByRole("button", { name: "Make a private copy" }));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Make the copy" }).disabled).toBe(false));
    expect(!!screen.queryByText(line), `${budget} ${jobLimit}`).toBe(said);
    cleanup();
  }
});

test("Stem has no such action", () => {
  show({ name: "Stem", builtIn: "assistant" });
  expect(screen.queryByRole("button")).toBeNull();
});
