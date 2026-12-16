// @vitest-environment jsdom
import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: string }) => <a href="/">{children}</a> }));
const { PrivateMemory } = await import("./MemoryPanel.tsx");
const { createI18n } = await import("../../lib/i18n.ts");
const { createQueryClient } = await import("../../lib/query-client.ts");

const entry = {
  id: "mem_1",
  path: "tone.md",
  name: "Tone",
  description: "How to sign letters",
  type: "practice" as const,
  body: "First name only.",
  revision: 3,
  author: { type: "agent" as const, agentId: "agt_1", runId: "run_1", configure: false, name: "Quill" },
  acceptedAt: null,
  removedAt: null,
  updatedAt: new Date("2026-12-12T10:00:00Z"),
};

beforeEach(() => {
  fake.memories.mine.mockResolvedValue([{ id: "agt_1", name: "Quill", builtIn: null }]);
  fake.memories.list.mockResolvedValue({ index: "", entries: [entry], removed: [] });
  fake.tables.list.mockResolvedValue([
    { id: "tbl_1", name: "Suppliers" },
    { id: "tbl_2", name: "Suppliers", plugin: { name: "buying" } },
  ] as never);
  fake.agents.list.mockResolvedValue([
    { id: "agt_stem", name: "Stem", builtIn: "assistant" },
    { id: "agt_1", name: "Quill", builtIn: null },
  ] as never);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

async function openDialog(lng: "en" | "fr" = "en") {
  render(
    <I18nextProvider i18n={createI18n(lng)}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <PrivateMemory />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /^Tone/ }));
  await user.click(screen.getByRole("button", { name: lng === "en" ? "Move to…" : "Déplacer vers…" }));
  return { user, dialog: await screen.findByRole("dialog", { name: lng === "en" ? "Move this entry" : "Déplacer cette entrée" }) };
}

test("says who will read the entry, takes focus on its title, and offers every memory the workspace reads", async () => {
  const { user, dialog } = await openDialog();
  expect(document.activeElement).toBe(within(dialog).getByRole("heading", { name: "Move this entry" }));
  expect(within(dialog).getByText("Everyone in the workspace will read this entry, and agents will use it. It leaves your private memory.")).toBeTruthy();
  await within(dialog).findByRole("option", { name: "Quill's memory" });
  // Stem's own isn't the workspace's.
  expect(
    within(dialog)
      .getAllByRole("option")
      .map((o) => o.textContent),
  ).toEqual(["The workspace's memory", "The memory of the table Suppliers", "The memory of the table buying/Suppliers", "Quill's memory"]);
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(fake.memories.move).not.toHaveBeenCalled();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move to…" })));
});

test.each([
  ["The workspace's memory", { scope: "workspace" }, "Moved to the workspace's memory"],
  ["The memory of the table Suppliers", { scope: "table", tableId: "tbl_1" }, "Moved to the memory of the table Suppliers"],
  ["Quill's memory", { scope: "agent", agentId: "agt_1" }, "Moved to Quill's memory"],
])("moves it to %s, then says so where the focus goes", async (label, to, said) => {
  const { user, dialog } = await openDialog();
  await within(dialog).findByRole("option", { name: label });
  await user.selectOptions(within(dialog).getByLabelText("Where"), label);
  fake.memories.move.mockImplementation(async () => {
    fake.memories.list.mockResolvedValue({ index: "", entries: [], removed: [{ ...entry, removedAt: new Date() }] });
    return { id: "mem_2" };
  });
  await user.click(within(dialog).getByRole("button", { name: "Move" }));
  const status = await screen.findByText(said);
  expect(status.getAttribute("role")).toBe("status");
  await waitFor(() => expect(document.activeElement).toBe(status));
  expect(fake.memories.move.mock.calls[0]![0]).toEqual({ id: "mem_1", revision: 3, to });
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("a refusal keeps the dialog and the choice, and says why: a path taken, or a memory gone", async () => {
  const { user, dialog } = await openDialog();
  await within(dialog).findByRole("option", { name: "Quill's memory" });
  await user.selectOptions(within(dialog).getByLabelText("Where"), "Quill's memory");
  const fail = async (error: Error, said: string) => {
    fake.memories.move.mockRejectedValueOnce(error);
    await user.click(within(dialog).getByRole("button", { name: "Move" }));
    await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toBe(said));
  };
  await fail(Object.assign(new Error("There is already an entry at tone.md."), { code: "BAD_REQUEST" }), "There is already an entry at tone.md.");
  expect(within(dialog).getByLabelText<HTMLSelectElement>("Where").value).toBe("agent:agt_1");
  // Gone: the lists are read again, and the picker no longer offers it.
  fake.agents.list.mockResolvedValue([] as never);
  await fail(Object.assign(new Error("Not found"), { code: "NOT_FOUND" }), "This memory no longer exists. Nothing was moved.");
  await waitFor(() => expect(within(dialog).queryByRole("option", { name: "Quill's memory" })).toBeNull());
  // Nothing is chosen in its place: the workspace's memory has more readers.
  expect(within(dialog).getByLabelText<HTMLSelectElement>("Where").value).toBe("");
  expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Move" }).disabled).toBe(true);
});

test("it moves the words that were read: a change that lands behind the dialog isn't moved until it is opened again", async () => {
  const { user, dialog } = await openDialog();
  fake.memories.list.mockResolvedValue({ index: "", entries: [{ ...entry, body: "Both names.", revision: 4 }], removed: [] });
  const changed = "This entry changed since you opened it.";
  fake.memories.move.mockRejectedValue(Object.assign(new Error(changed), { code: "BAD_REQUEST" }));
  const submit = (inside: HTMLElement) => user.click(within(inside).getByRole("button", { name: "Move" }));
  await submit(dialog);
  expect((await within(dialog).findByRole("alert")).textContent).toBe(changed);
  await screen.findByText("Both names.");
  await submit(dialog);
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await user.click(await screen.findByRole("button", { name: "Move to…" }));
  await submit(await screen.findByRole("dialog", { name: "Move this entry" }));
  expect(fake.memories.move.mock.calls.map(([input]) => input.revision)).toEqual([3, 3, 4]);
});

test("once sent, it can't be dismissed as if it were cancelled", async () => {
  const { user, dialog } = await openDialog();
  fake.memories.move.mockReturnValue(new Promise(() => {}));
  await user.click(within(dialog).getByRole("button", { name: "Move" }));
  expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Cancel" }).disabled).toBe(true);
  expect(within(dialog).getByLabelText<HTMLSelectElement>("Where").disabled).toBe(true);
  await user.keyboard("{Escape}");
  expect(screen.getByRole("dialog", { name: "Move this entry" })).toBe(dialog);
});

const UNKNOWN = "We couldn't confirm the move. Check whether the entry is still in your private memory before you try again.";

test("an answer that is lost is said on the page, next to the entry as the list now has it", async () => {
  const { user, dialog } = await openDialog();
  fake.memories.move.mockImplementation(async () => {
    // It went through.
    fake.memories.list.mockResolvedValue({ index: "", entries: [], removed: [{ ...entry, removedAt: new Date() }] });
    throw new Error("network");
  });
  await user.click(within(dialog).getByRole("button", { name: "Move" }));
  const status = await screen.findByText(UNKNOWN);
  await waitFor(() => expect(document.activeElement).toBe(status));
  expect(within(await screen.findByRole("region", { name: "Removed" })).getByRole("button", { name: /^Tone/ })).toBeTruthy();
  expect(screen.getByText(UNKNOWN)).toBe(status);
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("offline, it fails at once instead of going by itself later", async () => {
  const { user, dialog } = await openDialog();
  onlineManager.setOnline(false);
  onTestFinished(() => onlineManager.setOnline(true));
  fake.memories.move.mockRejectedValue(new Error("offline"));
  await user.click(within(dialog).getByRole("button", { name: "Move" }));
  expect(await screen.findByText(UNKNOWN)).toBeTruthy();
});

test("once moved, it doesn't wait for the list to be read again", async () => {
  const { user, dialog } = await openDialog();
  fake.memories.move.mockImplementation(async () => {
    fake.memories.list.mockReturnValue(new Promise(() => {}));
    return { id: "mem_2" };
  });
  await user.click(within(dialog).getByRole("button", { name: "Move" }));
  expect(await screen.findByText("Moved to the workspace's memory")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("the move is in French", async () => {
  const { dialog } = await openDialog("fr");
  expect(within(dialog).getByText(/^Tout l’espace de travail pourra lire cette entrée/)).toBeTruthy();
  expect(await within(dialog).findByRole("option", { name: "La mémoire de la table Suppliers" })).toBeTruthy();
});
