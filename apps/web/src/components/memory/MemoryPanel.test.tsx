// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
type Memories = import("../../test/fake-api.ts").Outputs["memories"]["list"];
const { MemoryPanel } = await import("./MemoryPanel.tsx");
const { createI18n } = await import("../../lib/i18n.ts");
type Where = Parameters<typeof MemoryPanel>[0]["where"];

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const when = new Date("2026-11-12T10:00:00Z");
const mine: Memories["entries"][number] = {
  id: "mem_1",
  path: "billing.md",
  name: "Billing",
  description: "How we bill",
  type: "business",
  body: "Monthly.",
  author: { type: "user" },
  acceptedAt: null,
  removedAt: null,
  updatedAt: when,
};
const clerk = { type: "agent" as const, agentId: "agt_1", runId: "run_1", configure: false, name: "Clerk", builtIn: null };
const agents: Memories["entries"][number] = {
  id: "mem_2",
  path: "clients/acme.md",
  name: "Acme",
  description: "Acme's contact",
  type: "fact",
  body: "Write to Jo.",
  author: clerk,
  acceptedAt: null,
  removedAt: null,
  updatedAt: when,
};

function show(list: Memories, where: Where = { scope: "workspace" }) {
  fake.memories.list.mockResolvedValue(list);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryPanel where={where} />
    </QueryClientProvider>,
  );
}

test("a synchronous dismissal keeps the linked memory editable when the selection remains", async () => {
  fake.memories.list.mockResolvedValue({ index: "", entries: [mine, agents], removed: [] });
  const select = vi.fn();
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryPanel where={{ scope: "workspace" }} selectedId={agents.id} onDismissLink={select} />
    </QueryClientProvider>,
  );
  expect(within(await screen.findByRole("dialog")).getByText("Write to Jo.")).toBeTruthy();
  await user.keyboard("{Escape}");
  expect(select).toHaveBeenCalledOnce();
  // A synchronous dismissal may leave the link in place. The same editor can still be used.
  const sheet = within(screen.getByRole("dialog"));
  await user.click(sheet.getByRole("button", { name: "Edit" }));
  expect(sheet.getByRole("button", { name: "Save" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Add entry" })).toBeNull();
});

test.each(["before dismissal", "during dismissal"])("a memory saved %s stays committed when navigation is interrupted", async (whenSaved) => {
  fake.memories.list.mockResolvedValue({ index: "", entries: [mine], removed: [] });
  let confirmWrite!: () => void;
  fake.memories.write
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          confirmWrite = () => resolve({ id: mine.id });
        }),
    )
    .mockResolvedValue({ id: mine.id });
  let settle!: () => void;
  const dismiss = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
  );
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryPanel where={{ scope: "workspace" }} selectedId={mine.id} onDismissLink={dismiss} />
    </QueryClientProvider>,
  );
  const sheet = within(await screen.findByRole("dialog"));
  await user.click(sheet.getByRole("button", { name: "Edit" }));
  const save = sheet.getByRole("button", { name: "Save" });
  await user.click(save);
  await vi.waitFor(() => expect(fake.memories.write).toHaveBeenCalledOnce());
  if (whenSaved === "during dismissal") {
    await user.keyboard("{Escape}");
    await vi.waitFor(() => expect(dismiss).toHaveBeenCalledOnce());
  }
  await act(async () => confirmWrite());
  await vi.waitFor(() => expect(dismiss).toHaveBeenCalledOnce());
  expect(sheet.queryByRole("button", { name: "Save" })).toBeNull();
  const edit = sheet.getByRole("button", { name: "Edit" });
  expect(edit.matches(":disabled")).toBe(true);
  await user.click(edit);
  expect(fake.memories.write).toHaveBeenCalledOnce();
  await act(async () => {
    settle();
  });
  await user.click(sheet.getByRole("button", { name: "Close" }));
  await vi.waitFor(() => expect(dismiss).toHaveBeenCalledTimes(2));
  expect(fake.memories.write).toHaveBeenCalledOnce();
  await act(async () => {
    settle();
  });
  await user.click(sheet.getByRole("button", { name: "Edit" }));
  await user.type(sheet.getByLabelText("Body"), " Another detail.");
  await user.click(sheet.getByRole("button", { name: "Save" }));
  expect(fake.memories.write).toHaveBeenCalledTimes(2);
});

test("adds an entry", async () => {
  show({ index: "", entries: [], removed: [] });
  fake.memories.write.mockResolvedValue({ id: "mem_3" });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Add entry" }));
  await user.type(screen.getByLabelText("Path"), "notes/tone.md");
  await user.type(screen.getByLabelText("Name"), "Tone");
  await user.type(screen.getByLabelText("Description"), "How we write to clients");
  await user.selectOptions(screen.getByLabelText("Type"), "practice");
  await user.type(screen.getByLabelText("Body"), "Plain words.");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.memories.write.mock.calls[0]![0]).toEqual({
    where: { scope: "workspace" },
    entry: { path: "notes/tone.md", name: "Tone", description: "How we write to clients", type: "practice", body: "Plain words." },
  });
});

test("edits and removes an entry, and shows a refusal's reason", async () => {
  show({ index: "", entries: [mine], removed: [] });
  fake.memories.write.mockRejectedValueOnce(Object.assign(new Error("The body is at most 8000 characters."), { code: "BAD_REQUEST" }));
  fake.memories.remove.mockResolvedValue({ id: "mem_1" });
  const user = userEvent.setup();
  await user.click(within(await screen.findByRole("region", { name: "How the business works" })).getByRole("button", { name: /Billing/ }));
  expect(screen.getByText("Monthly.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Edit" }));
  expect(screen.getByLabelText<HTMLInputElement>("Path").readOnly).toBe(true);
  await user.clear(screen.getByLabelText("Body"));
  await user.type(screen.getByLabelText("Body"), "Quarterly.");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.memories.write.mock.calls[0]![0].entry).toMatchObject({ path: "billing.md", body: "Quarterly." });
  expect((await screen.findByRole("alert")).textContent).toBe("The body is at most 8000 characters.");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await user.click(screen.getByRole("button", { name: "Remove" }));
  expect(fake.memories.remove.mock.calls[0]![0]).toEqual({ id: "mem_1" });
});

test("an agent's entry offers Accept and Revert with what accepting does; a person's doesn't", async () => {
  show({ index: "", entries: [mine, agents], removed: [] });
  fake.memories.accept.mockResolvedValue({ id: "mem_2" });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /Acme/ }));
  expect(screen.getByText(/^Clerk · /)).toBeTruthy();
  expect(screen.getByText("Accepting lets this entry instruct agents that configure the workspace.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Revert" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Accept" }));
  expect(fake.memories.accept.mock.calls[0]![0]).toEqual({ id: "mem_2" });
  await user.click(await screen.findByRole("button", { name: /Billing/ }));
  expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Revert" })).toBeNull();
});

test("a removed entry is listed under Removed with Restore", async () => {
  show({ index: "", entries: [mine], removed: [{ ...agents, removedAt: when }] });
  fake.memories.restore.mockResolvedValue({ id: "mem_2" });
  const user = userEvent.setup();
  await user.click(within(await screen.findByRole("region", { name: "Removed" })).getByRole("button", { name: /Acme/ }));
  expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Restore" }));
  expect(fake.memories.restore.mock.calls[0]![0]).toEqual({ id: "mem_2" });
});

// The table page and the agent page show the same panel under their own scope.
const scopes: [string, Where][] = [
  ["a table", { scope: "table", tableId: "tbl_1" }],
  ["an agent", { scope: "agent", agentId: "agt_1" }],
];

test.each(scopes)("%s: lists its entries, and adds, edits, accepts, reverts and removes one in its scope", async (_name, where) => {
  show({ index: "", entries: [mine, agents], removed: [] }, where);
  fake.memories.write.mockResolvedValue({ id: "mem_3" });
  fake.memories.accept.mockResolvedValue({ id: "mem_2" });
  fake.memories.revert.mockResolvedValue({ id: "mem_2" });
  fake.memories.remove.mockResolvedValue({ id: "mem_1" });
  const user = userEvent.setup();
  await screen.findByRole("button", { name: /Billing/ });
  expect(fake.memories.list.mock.calls[0]![0]).toEqual(where);

  await user.click(screen.getByRole("button", { name: "Add entry" }));
  await user.type(screen.getByLabelText("Path"), "tone.md");
  await user.type(screen.getByLabelText("Name"), "Tone");
  await user.type(screen.getByLabelText("Description"), "How we write");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.memories.write.mock.calls[0]![0]).toMatchObject({ where, entry: { path: "tone.md", name: "Tone" } });

  await user.click(await screen.findByRole("button", { name: /Billing/ }));
  await user.click(screen.getByRole("button", { name: "Edit" }));
  await user.type(screen.getByLabelText("Body"), " More.");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.memories.write.mock.calls[1]![0]).toMatchObject({ where, entry: { path: "billing.md", body: "Monthly. More." } });

  await user.click(await screen.findByRole("button", { name: /Acme/ }));
  await user.click(screen.getByRole("button", { name: "Accept" }));
  expect(fake.memories.accept.mock.calls[0]![0]).toEqual({ id: "mem_2" });
  await user.click(await screen.findByRole("button", { name: /Acme/ }));
  await user.click(screen.getByRole("button", { name: "Revert" }));
  expect(fake.memories.revert.mock.calls[0]![0]).toEqual({ id: "mem_2" });

  await user.click(await screen.findByRole("button", { name: /Billing/ }));
  await user.click(screen.getByRole("button", { name: "Remove" }));
  expect(fake.memories.remove.mock.calls[0]![0]).toEqual({ id: "mem_1" });
});

test("an entry agents that configure don't read says so, with Accept; an accepted one, a person's and one written with configure don't", async () => {
  const accepted = { ...agents, id: "mem_3", path: "a.md", name: "Accepted", description: "Taken", acceptedAt: when };
  const configured = { ...agents, id: "mem_4", path: "b.md", name: "Configured", description: "Kept", author: { ...clerk, configure: true } };
  show({ index: "", entries: [mine, agents, accepted, configured], removed: [] }, { scope: "agent", agentId: "agt_1" });
  const user = userEvent.setup();
  expect(within(await screen.findByRole("button", { name: /Acme/ })).getByText(/Not read by agents that configure/)).toBeTruthy();
  expect(screen.getAllByText(/Not read by agents that configure/)).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: /Acme/ }));
  expect(within(screen.getByRole("dialog")).getByText("Not read by agents that configure")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
  await user.keyboard("{Escape}");
  for (const name of [/Accepted/, /Configured/]) {
    await user.click(await screen.findByRole("button", { name }));
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(screen.getByRole("button", { name: "Revert" })).toBeTruthy();
    await user.keyboard("{Escape}");
  }
});

test("the memory is in French, its built-in agent author shown as Stem", async () => {
  fake.memories.list.mockResolvedValue({
    index: "",
    entries: [{ ...agents, author: { ...clerk, name: "Assistant", builtIn: "assistant" } }],
    removed: [],
  });
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryPanel where={{ scope: "workspace" }} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  expect(await screen.findByRole("button", { name: "Ajouter une entrée" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "Faits" })).toBeTruthy();
  expect(screen.getByText(/Stem · /)).toBeTruthy();
  expect(screen.getByText(/Non lue par les agents qui configurent/)).toBeTruthy();
  expect(screen.queryByText(/Assistant/)).toBeNull();
});
