// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n, type Language } from "../../lib/i18n.ts";
import type { Conversation } from "../../lib/conversation-link.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const shown: { run?: string; runId?: string } = {};
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<object>()),
  useSearch: ({ select }: { select: (search: typeof shown) => unknown }) => select(shown),
  useParams: ({ select }: { select: (params: typeof shown) => unknown }) => select(shown),
  Link: ({
    "aria-current": current,
    to,
    search,
    params,
    onClick,
    children,
  }: {
    "aria-current"?: "page";
    to: string;
    search?: Record<string, string>;
    params?: { runId?: string; id?: string };
    onClick: () => void;
    children: React.ReactNode;
  }) => (
    <a
      aria-current={current}
      href={
        params ? to.replace("$runId", params.runId ?? "").replace("$id", params.id ?? "") : to + (search ? "?" + new URLSearchParams(search).toString() : "")
      }
      onClick={(event) => {
        event.preventDefault();
        onClick();
      }}
    >
      {children}
    </a>
  ),
}));
const { fake } = await import("../../test/fake-api.ts");

/** Opens the filter by its current choice and picks another. */
async function pick(current: string, next: string) {
  fireEvent.click(await screen.findByRole("button", { name: (name) => name.endsWith(current) }));
  fireEvent.click(await screen.findByRole("option", { name: (name) => name.startsWith(next) }));
}
const { SidebarConversations } = await import("./SidebarConversations.tsx");

afterEach(() => {
  cleanup();
  delete shown.run;
  delete shown.runId;
  localStorage.clear();
  vi.resetAllMocks();
});
const row: Conversation = {
  id: "private",
  scope: "personal",
  state: "approval",
  title: "Travel receipts",
  agentName: "Stem",
  agentId: "stem",
  triggerId: "personal-trigger",
  shared: false,
  startedBy: null,
  canContinue: true,
  client: null,
  activityAt: new Date("2026-02-01T12:15:00Z"),
};
const theirs: Conversation = { ...row, scope: "workspace", shared: true, agentName: "Clerk", canContinue: false, state: "completed" };
function show(language: Language = "en") {
  // No agent and nothing under way unless a test says otherwise.
  if (!fake.agents.list.getMockImplementation()) fake.agents.list.mockResolvedValue([]);
  if (!fake.runs.list.getMockImplementation()) fake.runs.list.mockResolvedValue([]);
  if (!fake.triggers.list.getMockImplementation()) fake.triggers.list.mockResolvedValue([]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const navigate = vi.fn();
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={client}>
        <SidebarConversations onNavigate={navigate} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return { client, navigate };
}

test("marks the conversation that is open, whatever else its address says", async () => {
  fake.runs.conversations.mockResolvedValue([row, { ...row, id: "other", title: "Other" }]);
  shown.run = "private";
  show();
  expect((await screen.findByRole("link", { name: /Travel receipts/ })).getAttribute("aria-current")).toBe("page");
  expect(screen.getByRole("link", { name: /Other/ }).getAttribute("aria-current")).toBeNull();
});

test("a conversation held in an AI app says which, by its label, and opens to be read there", async () => {
  fake.runs.conversations.mockResolvedValue([{ ...row, id: "host", title: "Supplier list", client: "Claude", canContinue: false, state: "idle" }]);
  show("fr");
  const link = await screen.findByRole("link", { name: /Supplier list/ });
  expect(link.textContent).toContain("Stem, depuis Claude");
  expect(link.getAttribute("href")).toBe("/assistant?run=host");
});

test("shows each audience with its permitted targets and status next to the agent", async () => {
  fake.runs.conversations.mockResolvedValue([
    row,
    { ...row, id: "own", shared: true, title: "Own dispatch", agentName: "Clerk", agentId: "clerk", triggerId: "mail", state: "working" },
    { ...theirs, id: "peer", title: "Peer dispatch", startedBy: "Bea" },
    { ...theirs, id: "left", title: "Old dispatch" },
  ]);
  const { navigate } = show();
  const personal = await screen.findByRole("link", { name: /Travel receipts/ });
  expect(personal.getAttribute("href")).toBe("/assistant?run=private&trigger=personal-trigger&agent=stem");
  const titleLine = within(personal).getByText("Travel receipts").parentElement!;
  const agentLine = within(personal).getByText("Stem").parentElement!;
  expect(titleLine.querySelector("time")).toBeTruthy();
  expect(within(agentLine).getByText("Needs approval")).toBeTruthy();
  expect(agentLine.querySelector("time")).toBeNull();
  expect(screen.getByRole("link", { name: /Own dispatch/ }).getAttribute("href")).toBe("/assistant?run=own&trigger=mail&agent=clerk");
  // The reader's own say when the workspace reads them.
  expect(within(screen.getByRole("link", { name: /Own dispatch/ })).getByText("Shared")).toBeTruthy();
  expect(within(personal).queryByText("Shared")).toBeNull();
  // Yours shows the reader's own alone, above View All; those others share are a choice of their own.
  expect(screen.queryByRole("link", { name: /Peer dispatch/ })).toBeNull();
  fireEvent.click(screen.getByRole("link", { name: "View All" }));
  expect(navigate).toHaveBeenCalledOnce();
  await pick("Yours", "Shared by others");
  expect((await screen.findByRole("link", { name: /Peer dispatch/ })).getAttribute("href")).toBe("/assistant?run=peer");
  expect(screen.queryByRole("link", { name: /Travel receipts/ })).toBeNull();
  expect(screen.queryByRole("link", { name: "View All" })).toBeNull();
  // Someone else's say whose they are.
  expect(screen.getByRole("link", { name: /Peer dispatch/ }).textContent).toContain("Clerk · Bea");
  expect(screen.getByTitle("Clerk · Bea")).toBeTruthy();
  expect(screen.getByRole("link", { name: /Old dispatch/ }).textContent).toContain("Clerk · a former member");
  expect(within(screen.getByRole("link", { name: /Peer dispatch/ })).queryByText("Shared")).toBeNull();
});

test("shows ten of the reader's own, then ten more each time they ask, and says in words the state each was left in", async () => {
  const all = Array.from({ length: 12 }, (_, i) => ({
    ...row,
    id: `chat${i}`,
    title: `Chat number ${i}`,
    state: i ? ("idle" as const) : ("stopped" as const),
  }));
  fake.runs.conversations.mockImplementation(async ({ own }) => all.slice(0, own));
  show();
  expect(within(await screen.findByRole("link", { name: /Chat number 0/ })).getByText("Stopped").className).not.toContain("sr-only");
  expect(screen.getAllByRole("link", { name: /Chat number/ })).toHaveLength(10);
  fireEvent.click(screen.getByRole("button", { name: "Show More" }));
  // Still there while the rest is read, and the first of them takes its focus.
  expect(screen.getByRole("button", { name: "Show More" })).toBeTruthy();
  await screen.findByRole("link", { name: /Chat number 11/ });
  expect(document.activeElement).toBe(screen.getByRole("link", { name: /Chat number 10/ }));
  expect(screen.getAllByRole("link", { name: /Chat number/ })).toHaveLength(12);
  expect(screen.queryByRole("button", { name: "Show More" })).toBeNull();
});

test("clears the feed on refusal, offers a retry and says once that there is nothing when access returns empty", async () => {
  fake.runs.conversations.mockResolvedValueOnce([row]).mockRejectedValueOnce(new Error("refused")).mockResolvedValue([]);
  const { client } = show();
  await screen.findByRole("link", { name: /Travel receipts/ });
  await client.invalidateQueries();
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(screen.queryByRole("link", { name: /Travel receipts/ })).toBeNull();
  fireEvent.click(retry);
  expect(await screen.findAllByText("No conversations to show.")).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.getByRole("link", { name: "View All" }).getAttribute("href")).toBe("/work");
});

test("Shared by others says when nothing is shared, and reads more of them as the person asks", async () => {
  const peers = Array.from({ length: 12 }, (_, i) => ({ ...theirs, id: `peer${i}`, title: `Peer chat ${i}` }));
  fake.runs.conversations.mockImplementation(async ({ others = 3 }) => [row, ...peers.slice(0, others)]);
  show("fr");
  await screen.findByRole("link", { name: /Travel receipts/ });
  await pick("Les vôtres", "Partagées par d’autres");
  await vi.waitFor(() => expect(screen.getAllByRole("link", { name: /Peer chat/ })).toHaveLength(10));
  expect(fake.runs.conversations).toHaveBeenLastCalledWith({ own: 1, others: 11 }, expect.anything());
  fireEvent.click(screen.getByRole("button", { name: "Afficher plus" }));
  await vi.waitFor(() => expect(screen.getAllByRole("link", { name: /Peer chat/ })).toHaveLength(12));
  fake.runs.conversations.mockResolvedValue([row]);
  cleanup();
  show();
  expect(await screen.findByText("No one has shared a conversation with the workspace.")).toBeTruthy();
});

test("a conversation seen finishing resolves its spinner into the check, only where motion is allowed; one done when listed doesn't", async () => {
  fake.runs.conversations.mockResolvedValue([
    { ...row, id: "live", title: "Live", state: "working" },
    { ...row, id: "done", title: "Done", state: "completed" },
  ]);
  const { client } = show();
  const status = (title: string) => screen.getByRole("link", { name: (name) => name.startsWith(title) }).querySelectorAll("svg");
  await screen.findByRole("link", { name: /Live/ });
  // Already done on load: the check alone, still.
  expect(status("Done")).toHaveLength(1);
  expect(status("Done")[0]!.getAttribute("class")).not.toMatch(/animate-in/);
  fake.runs.conversations.mockResolvedValue([
    { ...row, id: "live", title: "Live", state: "completed" },
    { ...row, id: "done", title: "Done", state: "completed" },
  ]);
  await client.invalidateQueries();
  await vi.waitFor(() => expect(status("Live")).toHaveLength(2));
  const [spinner, check] = [...status("Live")];
  expect(spinner!.getAttribute("class")).toMatch(/motion-safe:animate-out .*motion-reduce:hidden/);
  expect(spinner!.getAttribute("class")).not.toMatch(/animate-spin/);
  // Every movement and its delay sits behind motion-safe: with reduced motion the check is there at once.
  const moves = check!
    .getAttribute("class")!
    .split(" ")
    .filter((c) => /animate-|zoom-|fade-|delay-|duration-/.test(c));
  expect(moves).toContain("motion-safe:animate-in");
  expect(moves.every((c) => c.startsWith("motion-safe:"))).toBe(true);
  expect(status("Done")).toHaveLength(1);
});

type Agents = Awaited<ReturnType<typeof fake.agents.list>>;
type Runs = Awaited<ReturnType<typeof fake.runs.list>>;
const agents = (...names: string[]) => names.map((name) => ({ id: name.toLowerCase().replace(/\W/g, "-"), name })) as unknown as Agents;
const run = (id: string, fields: Record<string, unknown>) =>
  ({
    id,
    agentId: "clerk",
    status: "succeeded",
    queued: false,
    title: null,
    consultedBy: null,
    waitingOn: null,
    workflowName: null,
    triggerId: null,
    trigger: { type: "manual" },
    startedBy: null,
    createdAt: new Date("2026-02-01T09:00:00Z"),
    finishedAt: new Date("2026-02-01T09:05:00Z"),
    ...fields,
  }) as unknown as Runs[number];

test("the filter lists Yours, Shared by others, then the agents the person can open, those at work first, and keeps the choice on this device", async () => {
  fake.runs.conversations.mockResolvedValue([row]);
  fake.agents.list.mockResolvedValue(agents("Zed", "Clerk", "Billing"));
  // One page of work under way, full: its counts may be more.
  fake.runs.list.mockImplementation(async (input) =>
    input?.underWay && !input.agentId ? [run("a", { agentId: "zed", status: "running" }), run("b", { agentId: "zed", status: "waiting", next: "more" })] : [],
  );
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Show conversations of: Yours" }));
  const list = await screen.findByRole("listbox", { name: "Show conversations of" });
  await vi.waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(5));
  expect(
    within(list)
      .getAllByRole("option")
      .map((o) => o.textContent),
  ).toEqual(["Yours", "Shared by others", "ZedAt work · 2+", "Billing", "Clerk"]);
  expect(within(list).getByRole("option", { name: "Yours" }).getAttribute("aria-selected")).toBe("true");
  // No search field for a few agents: the list takes the keys.
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(document.activeElement).toBe(list);
  fireEvent.keyDown(list, { key: "ArrowDown" });
  fireEvent.keyDown(list, { key: "ArrowDown" });
  expect(list.getAttribute("aria-activedescendant")).toBe(within(list).getByRole("option", { name: /Zed/ }).id);
  fireEvent.keyDown(list, { key: "Enter" });
  expect(await screen.findByRole("button", { name: "Show conversations of: Zed" })).toBeTruthy();
  expect(localStorage.getItem("dispand.conversations.")).toBe("agent:zed");
  // Opened again on this device, it shows the same agent; once that agent can't be opened, the person's own.
  cleanup();
  show();
  expect(await screen.findByRole("button", { name: "Show conversations of: Zed" })).toBeTruthy();
  cleanup();
  fake.agents.list.mockResolvedValue(agents("Clerk"));
  show();
  expect(await screen.findByRole("link", { name: /Travel receipts/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Show conversations of: Yours" })).toBeTruthy();
  // Nothing of that agent stays on the device.
  await vi.waitFor(() => expect(localStorage.getItem("dispand.conversations.")).toBeNull());
});

test("agents that can't be read leave the person's own to show, and the choice kept for later", async () => {
  localStorage.setItem("dispand.conversations.", "agent:zed");
  fake.runs.conversations.mockResolvedValue([row]);
  fake.agents.list.mockRejectedValue(new Error("down"));
  show();
  expect(await screen.findByRole("link", { name: /Travel receipts/ })).toBeTruthy();
  expect(localStorage.getItem("dispand.conversations.")).toBe("agent:zed");
});

test("past eight agents a search field heads the list, moves through it and says when nothing matches", async () => {
  fake.runs.conversations.mockResolvedValue([row]);
  fake.agents.list.mockResolvedValue(agents("Support triage", "Supplier invoices", "A", "B", "C", "D", "E", "F", "G"));
  show();
  await screen.findByRole("link", { name: /Travel receipts/ });
  await vi.waitFor(() => expect(fake.agents.list).toHaveResolved());
  fireEvent.click(await screen.findByRole("button", { name: "Show conversations of: Yours" }));
  const search = await screen.findByRole("combobox", { name: "Search agents" });
  await vi.waitFor(() => expect(document.activeElement).toBe(search));
  fireEvent.change(search, { target: { value: "sup" } });
  expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Supplier invoices", "Support triage"]);
  expect(screen.getByText("2 of 9 agents")).toBeTruthy();
  fireEvent.keyDown(search, { key: "ArrowDown" });
  expect(search.getAttribute("aria-activedescendant")).toBe(screen.getByRole("option", { name: "Support triage" }).id);
  fireEvent.change(search, { target: { value: "supx" } });
  expect(screen.queryByRole("option")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("No agent named “supx” that you can open.");
  fireEvent.change(search, { target: { value: "triage" } });
  fireEvent.keyDown(search, { key: "Enter" });
  // Opened again, the search is cleared and Enter keeps the agent picked.
  fireEvent.click(await screen.findByRole("button", { name: "Show conversations of: Support triage" }));
  const again = await screen.findByRole("combobox", { name: "Search agents" });
  expect(again.getAttribute("aria-activedescendant")).toBe(screen.getByRole("option", { name: "Support triage" }).id);
  fireEvent.keyDown(again, { key: "Enter" });
  expect(await screen.findByRole("button", { name: "Show conversations of: Support triage" })).toBeTruthy();
});

test("an agent's activity lists what runs, then what waits, then what ended, each with what started it, opening on its page", async () => {
  localStorage.setItem("dispand.conversations.", "agent:clerk");
  fake.agents.list.mockResolvedValue(agents("Clerk"));
  fake.triggers.list.mockResolvedValue([{ id: "t-ticket", name: "New ticket" }] as never);
  fake.runs.list.mockImplementation(async (input) => {
    if (input?.underWay)
      return [
        run("waits", { status: "waiting", finishedAt: null, triggerId: "t-ticket", title: "Ticket 4498" }),
        run("runs", { status: "running", finishedAt: null, triggerId: "t-ticket", title: "Ticket 4519", startedBy: "Maya" }),
      ];
    return [
      run("runs", { status: "running", finishedAt: null }),
      run("swept", { trigger: { type: "schedule", scheduledFor: "2026-02-01T08:00:00Z" } }),
      run("asked", { status: "failed", consultedBy: "Lead research" }),
    ];
  });
  shown.runId = "runs";
  const { navigate } = show();
  const running = await screen.findByRole("group", { name: "Running" });
  const live = within(running).getByRole("link", { name: /Ticket 4519/ });
  expect(live.getAttribute("href")).toBe("/settings/workflows/runs/runs");
  expect(live.getAttribute("aria-current")).toBe("page");
  expect(live.textContent).toContain("New ticket · Maya");
  expect(within(screen.getByRole("group", { name: "Waiting" })).getByRole("link", { name: /Ticket 4498/ })).toBeTruthy();
  const recent = within(screen.getByRole("group", { name: "Recent" })).getAllByRole("link");
  expect(recent.map((link) => link.getAttribute("href"))).toEqual(["/settings/workflows/runs/swept", "/settings/workflows/runs/asked"]);
  expect(recent[1]!.textContent).toContain("Consulted by Lead research");
  expect(screen.getByText("Clerk: 1 running, 1 waiting.").getAttribute("role")).toBe("status");
  // Its own conversations' list isn't read meanwhile.
  expect(fake.runs.conversations).not.toHaveBeenCalled();
  fireEvent.click(live);
  expect(navigate).toHaveBeenCalledOnce();
});

test("an agent with nothing the person can open says so and links to its page", async () => {
  localStorage.setItem("dispand.conversations.", "agent:weekly-digest");
  fake.agents.list.mockResolvedValue(agents("Weekly digest"));
  show("fr");
  expect(await screen.findByText(/Rien de Weekly digest que vous pouvez ouvrir pour l’instant/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Ouvrir sa page" }).getAttribute("href")).toBe("/settings/agents/weekly-digest");
});
