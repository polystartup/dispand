// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { formatters } from "../../lib/format.ts";
import { createQueryClient } from "../../lib/query-client.ts";
import { ORPCError } from "@orpc/client";
import { createI18n } from "../../lib/i18n.ts";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const role = vi.hoisted(() => ({ current: "member" as "member" | "manager" | "reader", extra: [] as string[] }));
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "Operations", role: role.current, permissions: [...permissionsAt(role.current), ...role.extra] },
  }),
}));
const { fake } = await import("../../test/fake-api.ts");
const { AccessTokens } = await import("./AccessTokens.tsx");

const { date } = formatters("en");
const at = new Date("2026-12-01T10:00:00Z");
const ends = new Date("2027-03-01T10:00:00Z");
type Group = "jobs" | "rows" | "audit" | "usage";
const row = { id: "tok_1", name: "Monthly report", groups: ["jobs", "rows"] as Group[], prefix: "dpt_k3J9", createdAt: at, endsAt: ends, lastUsedAt: null };
const made = { ...row, id: "tok_2", name: "Weekly", groups: ["jobs"] as Group[], token: "dpt_k3J9-the-whole-secret-token" };

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  role.current = "member";
  role.extra = [];
});

function mount() {
  // The app's own client: it reads the list again before a dialog's own onSuccess runs.
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AccessTokens />
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

test("no tokens says so and offers New token; a reader sees their own tokens, can revoke them, and has no New token", async () => {
  fake.accessTokens.list.mockResolvedValue({ mine: [], others: null });
  mount();
  expect(await screen.findByText("No access tokens. Make one to let a script read this workspace.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "New token" })).toBeTruthy();
  cleanup();
  role.current = "reader";
  fake.accessTokens.list.mockResolvedValue({ mine: [row], others: null });
  mount();
  expect(await screen.findByText("Monthly report")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "New token" })).toBeNull();
  expect(screen.getByRole("button", { name: "Revoke Monthly report (dpt_k3J9)" })).toBeTruthy();
});

test("a reader's empty list does not invite them to make a token", async () => {
  role.current = "reader";
  fake.accessTokens.list.mockResolvedValue({ mine: [], others: null });
  mount();
  expect(await screen.findByText("No access tokens. A token is made by someone who can change this workspace.")).toBeTruthy();
  expect(screen.queryByText(/Make one/)).toBeNull();
});

test("the dialog and its token survive the list turning from empty into one row, and Done leaves focus on New token", async () => {
  fake.accessTokens.list.mockResolvedValue({ mine: [], others: null });
  fake.accessTokens.create.mockResolvedValue(made);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={client}>
        <AccessTokens />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "New token" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Weekly" } });
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Table rows" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Make token" }));
  await within(dialog).findByLabelText("Your token");
  fake.accessTokens.list.mockResolvedValue({ mine: [{ ...row, id: "tok_2", name: "Weekly" }], others: null });
  await client.invalidateQueries();
  await waitFor(() => expect(fake.accessTokens.list).toHaveBeenCalledTimes(2));
  expect((await within(screen.getByRole("dialog")).findByLabelText<HTMLInputElement>("Your token")).value).toBe(made.token);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "New token" })));
});

test("a use later than now reads as just now, never in the future", async () => {
  fake.accessTokens.list.mockResolvedValue({ mine: [{ ...row, lastUsedAt: new Date(Date.now() + 600_000) }], others: null });
  mount();
  expect(await screen.findByText(`ends ${date(ends)}, last used this minute`)).toBeTruthy();
});

test("two tokens with one name are told apart by prefix and person, on the button and in the confirmation", async () => {
  role.current = "manager";
  fake.accessTokens.list.mockResolvedValue({
    mine: [row],
    others: [{ ...row, id: "tok_9", prefix: "dpt_Zz11", person: "Pat" }],
  });
  fake.accessTokens.revoke.mockResolvedValue({ revoked: true });
  mount();
  expect((await screen.findAllByRole("button", { name: "Revoke Monthly report (dpt_k3J9)" })).length).toBe(1);
  fireEvent.click(await screen.findByRole("button", { name: "Revoke Pat's Monthly report (dpt_Zz11)" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("Revoke Pat's Monthly report (dpt_Zz11)?")).toBeTruthy();
});

test("after a revoke, focus moves to the section heading", async () => {
  fake.accessTokens.list.mockResolvedValueOnce({ mine: [row], others: null }).mockResolvedValue({ mine: [], others: null });
  fake.accessTokens.revoke.mockResolvedValue({ revoked: true });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Revoke Monthly report (dpt_k3J9)" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke token" }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Access tokens" })));
});

test("a revoke answered NOT_FOUND closes the dialog and moves focus to the heading", async () => {
  fake.accessTokens.list.mockResolvedValueOnce({ mine: [row], others: null }).mockResolvedValue({ mine: [], others: null });
  fake.accessTokens.revoke.mockRejectedValue(new ORPCError("NOT_FOUND", { message: "gone" }));
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Revoke Monthly report (dpt_k3J9)" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke token" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Access tokens" })));
});

test("a revoke that fails for another reason keeps the dialog and, once closed, returns focus to the Revoke button", async () => {
  fake.accessTokens.list.mockResolvedValue({ mine: [row], others: null });
  fake.accessTokens.revoke.mockRejectedValue(new Error("down"));
  mount();
  const button = await screen.findByRole("button", { name: "Revoke Monthly report (dpt_k3J9)" });
  fireEvent.click(button);
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Revoke token" }));
  await within(dialog).findByRole("alert");
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(button));
});

test("a list that fails to refresh while rows are shown says it may be out of date", async () => {
  fake.accessTokens.list.mockResolvedValueOnce({ mine: [row, { ...row, id: "tok_3", name: "Other" }], others: null }).mockRejectedValue(new Error("down"));
  fake.accessTokens.revoke.mockResolvedValue({ revoked: true });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Revoke Monthly report (dpt_k3J9)" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke token" }));
  expect((await screen.findByRole("alert")).textContent).toBe("This list may be out of date. Reload the page.");
  expect(screen.getByText("Monthly report")).toBeTruthy();
});

test("a failed list says to reload", async () => {
  fake.accessTokens.list.mockRejectedValue(new Error("down"));
  mount();
  expect((await screen.findByRole("alert")).textContent).toBe("Access tokens couldn't load. Reload the page.");
});

test("the dialog offers Audit and Usage to whoever holds Audit and Budgets, shows the workspace, and wants a name and one group", async () => {
  fake.accessTokens.list.mockResolvedValue({ mine: [], others: [] });
  role.current = "manager";
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "New token" }));
  let dialog = await screen.findByRole("dialog");
  for (const label of ["Jobs: status and results", "Table rows", "Audit", "Usage"]) expect(within(dialog).getByRole("checkbox", { name: label })).toBeTruthy();
  expect(within(dialog).getByText("Only what you may see yourself. If your role changes, the token follows it.")).toBeTruthy();
  expect(within(dialog).getByText("So you know which script uses it, like Monthly report")).toBeTruthy();
  expect(within(dialog).getByLabelText<HTMLInputElement>("Workspace").value).toBe("Operations");
  expect(within(dialog).getByLabelText<HTMLSelectElement>("Ends").value).toBe("90");
  expect(within(dialog).getByLabelText<HTMLInputElement>("Name").maxLength).toBe(100);
  fireEvent.click(within(dialog).getByRole("button", { name: "Make token" }));
  expect(fake.accessTokens.create).not.toHaveBeenCalled();
  cleanup();
  role.current = "member";
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "New token" }));
  dialog = await screen.findByRole("dialog");
  expect(
    within(dialog)
      .getAllByRole("checkbox")
      .map((c) => (c as HTMLInputElement).name),
  ).toEqual(["jobs", "rows"]);
  cleanup();
  role.extra = ["audit"];
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "New token" }));
  dialog = await screen.findByRole("dialog");
  expect(
    within(dialog)
      .getAllByRole("checkbox")
      .map((c) => (c as HTMLInputElement).name),
  ).toEqual(["jobs", "rows", "audit"]);
});

test("a failed make keeps the fields; a made token shows once and is gone after Done, the list read again", async () => {
  fake.accessTokens.list.mockResolvedValue({ mine: [], others: null });
  fake.accessTokens.create.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(made);
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "New token" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Weekly" } });
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Jobs: status and results" }));
  fireEvent.change(within(dialog).getByLabelText("Ends"), { target: { value: "365" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Make token" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("The token wasn't made. Try again.");
  expect(within(dialog).getByLabelText<HTMLInputElement>("Name").value).toBe("Weekly");
  expect(within(dialog).getByRole<HTMLInputElement>("checkbox", { name: "Jobs: status and results" }).checked).toBe(true);
  fireEvent.click(within(dialog).getByRole("button", { name: "Make token" }));
  expect((await within(dialog).findByLabelText<HTMLInputElement>("Your token")).value).toBe(made.token);
  expect(fake.accessTokens.create).toHaveBeenLastCalledWith({ name: "Weekly", days: 365, groups: ["jobs"] });
  expect(within(dialog).getByText("Copy your token now. You won't see it again.")).toBeTruthy();
  expect(within(dialog).getByText(/Authorization: Bearer <token>/)).toBeTruthy();
  expect(within(dialog).getByRole("link", { name: "API reference" }).getAttribute("href")).toMatch(/docs\/user\/reference\/api\.md$/);
  fake.accessTokens.list.mockResolvedValue({ mine: [{ ...row, id: "tok_2", name: "Weekly", groups: ["jobs"] as Group[] }], others: null });
  fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.body.textContent).not.toContain(made.token);
  expect(await screen.findByText("Weekly")).toBeTruthy();
});

test("Copy says Token copied; a refused copy selects the field and says how to copy by hand", async () => {
  fake.accessTokens.list.mockResolvedValue({ mine: [], others: null });
  fake.accessTokens.create.mockResolvedValue(made);
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("no"));
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "New token" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Weekly" } });
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Table rows" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Make token" }));
  await within(dialog).findByLabelText("Your token");
  fireEvent.click(within(dialog).getByRole("button", { name: "Copy" }));
  await waitFor(() => expect(within(dialog).getByRole("status").textContent).toBe("Token copied"));
  expect(writeText).toHaveBeenCalledWith(made.token);
  expect(within(dialog).getByRole("button", { name: "Copied" })).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Copied" }));
  expect(await within(dialog).findByText("Select the token and copy it with your keyboard.")).toBeTruthy();
  expect(document.activeElement).toBe(within(dialog).getByLabelText("Your token"));
});

test("rows show name, prefix, what it reads, end and last use; Revoke asks first and reads the list again", async () => {
  fake.accessTokens.list.mockResolvedValue({
    mine: [
      row,
      { ...row, id: "tok_3", name: "Old", groups: ["audit"] as Group[], endsAt: new Date("2020-01-01"), lastUsedAt: new Date(Date.now() - 3 * 86400_000) },
    ],
    others: null,
  });
  fake.accessTokens.revoke.mockResolvedValue({ revoked: true });
  mount();
  expect((await screen.findAllByText("dpt_k3J9…")).length).toBe(2);
  expect(screen.getByText("Jobs: status and results, Table rows")).toBeTruthy();
  expect(screen.getByText(`ends ${date(ends)}, never used`)).toBeTruthy();
  expect(screen.getByText("ended, last used 3 days ago")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Revoke Monthly report (dpt_k3J9)" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("Revoke Monthly report (dpt_k3J9)?")).toBeTruthy();
  expect(within(dialog).getByText("Scripts using it stop at once.")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Revoke token" }));
  await waitFor(() => expect(fake.accessTokens.revoke).toHaveBeenCalledWith({ tokenId: "tok_1" }, expect.anything()));
  await waitFor(() => expect(fake.accessTokens.list.mock.calls.length).toBeGreaterThan(1));
});

test("a manager also sees other people's tokens, by person", async () => {
  role.current = "manager";
  fake.accessTokens.list.mockResolvedValue({ mine: [], others: [{ ...row, id: "tok_9", person: "Pat" }] });
  mount();
  expect(await screen.findByText("Pat: Monthly report")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Revoke Pat's Monthly report (dpt_k3J9)" })).toBeTruthy();
});
