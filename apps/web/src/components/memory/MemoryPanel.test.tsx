// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createQueryClient } from "../../lib/query-client.ts";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, params }: { children: string; params: { runId: string } }) => <a href={`/runs/${params.runId}`}>{children}</a>,
}));
type Memories = import("../../test/fake-api.ts").Outputs["memories"]["list"];
const { MemoryPanel, PrivateMemory } = await import("./MemoryPanel.tsx");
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
  revision: 1,
  author: { type: "user" },
  acceptedAt: null,
  removedAt: null,
  updatedAt: when,
};
const clerk = { type: "agent" as const, agentId: "agt_1", runId: "run_1", configure: false, name: "Clerk" };
const agents: Memories["entries"][number] = {
  id: "mem_2",
  path: "clients/acme.md",
  name: "Acme",
  description: "Acme's contact",
  type: "fact",
  body: "Write to Jo.",
  revision: 1,
  author: clerk,
  acceptedAt: null,
  removedAt: null,
  updatedAt: when,
};

function show(list: Memories, where: Where = { scope: "workspace" }) {
  fake.memories.list.mockResolvedValue(list);
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryPanel where={where} />
    </QueryClientProvider>,
  );
  return client;
}

test("the empty illustration stays out of the way of entries you can restore", async () => {
  show({ index: "", entries: [], removed: [{ ...mine, removedAt: when }] });
  expect(await screen.findByText("Nothing kept yet")).toBeTruthy();
  expect(screen.getByRole("region", { name: "Removed" })).toBeTruthy();
  expect(document.querySelector("[data-illustration]")).toBeNull();
});

test("adds an entry", async () => {
  show({ index: "", entries: [], removed: [] });
  await screen.findByText("Nothing kept yet");
  expect(document.querySelector('[data-illustration="memory"]')).toBeTruthy();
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

test("Edit opens on the entry as an agent rewrote it while its sheet was open", async () => {
  const client = show({ index: "", entries: [mine], removed: [] });
  fake.memories.write.mockResolvedValue({ id: "mem_1" });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /Billing/ }));
  fake.memories.list.mockResolvedValue({ index: "", entries: [{ ...mine, body: "New from agent.", revision: 2 }], removed: [] });
  await act(() => client.invalidateQueries());
  expect(await screen.findByText("New from agent.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Edit" }));
  expect(screen.getByLabelText<HTMLTextAreaElement>("Body").value).toBe("New from agent.");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.memories.write.mock.calls[0]![0]).toMatchObject({ entry: { body: "New from agent." }, revision: 2 });
});

test("an edit under way when an agent rewrites the entry keeps what is typed, is sent as the revision it started from, and starts again on the new text", async () => {
  const client = show({ index: "", entries: [mine], removed: [] });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /Billing/ }));
  await user.click(screen.getByRole("button", { name: "Edit" }));
  await user.type(screen.getByLabelText("Body"), " Mine.");
  fake.memories.list.mockResolvedValue({ index: "", entries: [{ ...mine, body: "Rewritten.", revision: 2 }], removed: [] });
  await act(() => client.invalidateQueries());
  fake.memories.write.mockRejectedValue(Object.assign(new Error("This entry changed."), { code: "BAD_REQUEST" }));
  // Rewritten once more, which only the refusal tells.
  fake.memories.list.mockResolvedValue({ index: "", entries: [{ ...mine, body: "Rewritten twice.", revision: 3 }], removed: [] });
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.memories.write.mock.calls[0]![0]).toMatchObject({ entry: { body: "Monthly. Mine." }, revision: 1 });
  expect((await screen.findByRole("alert")).textContent).toBe("This entry changed.");
  expect(screen.getByLabelText<HTMLTextAreaElement>("Body").value).toBe("Monthly. Mine.");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.getByText("Rewritten twice.")).toBeTruthy());
  await user.click(screen.getByRole("button", { name: "Edit" }));
  expect(screen.getByLabelText<HTMLTextAreaElement>("Body").value).toBe("Rewritten twice.");
});

test("an agent's entry offers Accept and Revert with what accepting does; a person's doesn't", async () => {
  show({ index: "", entries: [mine, agents], removed: [] });
  fake.memories.accept.mockResolvedValue({ id: "mem_2" });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /^Acme/ }));
  expect(screen.getByText(/^Clerk · /)).toBeTruthy();
  expect(screen.getByText("Accepting lets this entry instruct agents that configure the workspace.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Revert" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Accept" }));
  expect(fake.memories.accept.mock.calls[0]![0]).toEqual({ id: "mem_2", revision: 1 });
  await user.click(await screen.findByRole("button", { name: /Billing/ }));
  expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Revert" })).toBeNull();
});

test("Accept takes the revision the sheet opened on, whatever the list reads meanwhile", async () => {
  const client = show({ index: "", entries: [mine, agents], removed: [] });
  fake.memories.accept.mockResolvedValue({ id: "mem_2" });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /^Acme/ }));
  fake.memories.list.mockResolvedValue({ index: "", entries: [mine, { ...agents, body: "Rewritten", revision: 2 }], removed: [] });
  await client.invalidateQueries();
  await user.click(screen.getByRole("button", { name: "Accept" }));
  expect(fake.memories.accept.mock.calls[0]![0]).toEqual({ id: "mem_2", revision: 1 });
});

test("an entry whose agent is gone says a deleted agent wrote it", async () => {
  show({ index: "", entries: [{ ...agents, author: { ...clerk, name: null } }], removed: [] });
  await userEvent.setup().click(await screen.findByRole("button", { name: /^Acme/ }));
  expect(screen.getByText(/^A deleted agent · /)).toBeTruthy();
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

  await user.click(await screen.findByRole("button", { name: /^Acme/ }));
  await user.click(screen.getByRole("button", { name: "Accept" }));
  expect(fake.memories.accept.mock.calls[0]![0]).toEqual({ id: "mem_2", revision: 1 });
  await user.click(await screen.findByRole("button", { name: /^Acme/ }));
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
  expect(within(await screen.findByRole("button", { name: /^Acme/ })).getByText(/Not read by agents that configure/)).toBeTruthy();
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

function showPrivate(groups: { agent: string; list: Memories }[], lng: "en" | "fr" = "en") {
  fake.memories.mine.mockResolvedValue(groups.map(({ agent }) => ({ id: `agt_${agent}`, name: agent })));
  fake.memories.list.mockImplementation(async (where: Where) => groups.find((g) => "agentId" in where && where.agentId === `agt_${g.agent}`)!.list);
  render(
    <I18nextProvider i18n={createI18n(lng)}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <PrivateMemory />
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

test("private memory: one group for each agent, whose entries are edited, removed and restored in that memory alone", async () => {
  const gone = { ...mine, id: "mem_9", name: "Old habit", removedAt: when };
  showPrivate([
    { agent: "Stem", list: { index: "", entries: [mine], removed: [] } },
    { agent: "Quill", list: { index: "", entries: [agents], removed: [gone] } },
  ]);
  fake.memories.write.mockResolvedValue({ id: "mem_1" });
  fake.memories.remove.mockResolvedValue({ id: "mem_2" });
  fake.memories.restore.mockResolvedValue({ id: "mem_9" });
  const user = userEvent.setup();
  expect(await screen.findByRole("region", { name: "Your private memory" })).toBeTruthy();
  const [stem, quill] = [await screen.findByRole("region", { name: "With Stem" }), screen.getByRole("region", { name: "With Quill" })];
  await user.click(await within(stem).findByRole("button", { name: /Billing/ }));
  await user.click(screen.getByRole("button", { name: "Edit" }));
  await user.type(screen.getByLabelText("Body"), " More.");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.memories.write.mock.calls[0]![0]).toMatchObject({ where: { scope: "person", agentId: "agt_Stem" }, entry: { body: "Monthly. More." } });
  await user.click(await within(quill).findByRole("button", { name: /^Acme/ }));
  await user.click(screen.getByRole("button", { name: "Remove" }));
  expect(fake.memories.remove.mock.calls[0]![0]).toEqual({ id: "mem_2" });
  await user.click(within(within(quill).getByRole("region", { name: "Removed" })).getByRole("button", { name: /Old habit/ }));
  await user.click(screen.getByRole("button", { name: "Restore" }));
  expect(fake.memories.restore.mock.calls[0]![0]).toEqual({ id: "mem_9" });
  expect(screen.queryByText(/is full/)).toBeNull();
});

test("private memory: says when there is none, and which agent's is full, in French too", async () => {
  showPrivate([]);
  expect(await screen.findByText("Nothing yet. What agents learn in your private conversations shows here.")).toBeTruthy();
  cleanup();
  const entries = Array.from({ length: 100 }, (_, i) => ({ ...mine, id: `mem_${i}` }));
  showPrivate([{ agent: "Stem", list: { index: "", entries, removed: [] } }], "fr");
  expect(await screen.findByText(/^Votre mémoire privée avec Stem est pleine\./)).toBeTruthy();
  expect(screen.getByRole("region", { name: "Avec Stem" })).toBeTruthy();
});

test("the memory is in French", async () => {
  fake.memories.list.mockResolvedValue({
    index: "",
    entries: [{ ...agents, author: { ...clerk, name: "Stem" } }],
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
});

test("an agent's entry links to the Job that wrote it, only when the reader may open it", async () => {
  const unopened = { ...agents, id: "mem_3", path: "clients/zeta.md", name: "Zeta", author: { ...clerk, runId: null } };
  show({ index: "", entries: [agents, unopened], removed: [] });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /^Acme/ }));
  expect(screen.getByRole("link").getAttribute("href")).toBe("/runs/run_1");
  await user.keyboard("{Escape}");
  await user.click(await screen.findByRole("button", { name: /^Zeta/ }));
  expect(await screen.findByText("Write to Jo.")).toBeTruthy();
  expect(screen.queryByRole("link")).toBeNull();
});
