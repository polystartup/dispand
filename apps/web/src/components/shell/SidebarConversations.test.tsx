// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n, type Language } from "../../lib/i18n.ts";
import type { Conversation } from "../../lib/conversation-link.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const shown: { run?: string } = {};
vi.mock("@tanstack/react-router", () => ({
  useSearch: ({ select }: { select: (search: typeof shown) => unknown }) => select(shown),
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
    params?: { runId: string };
    onClick: () => void;
    children: React.ReactNode;
  }) => (
    <a
      aria-current={current}
      href={params ? to.replace("$runId", params.runId) : to + (search ? "?" + new URLSearchParams(search).toString() : "")}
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
const { SidebarConversations } = await import("./SidebarConversations.tsx");

afterEach(() => {
  cleanup();
  delete shown.run;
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
  expect(screen.getByRole("link", { name: /Peer dispatch/ }).getAttribute("href")).toBe("/assistant?run=peer");
  // The reader's own say when the workspace reads them; someone else's, whose they are.
  expect(within(screen.getByRole("link", { name: /Own dispatch/ })).getByText("Shared")).toBeTruthy();
  expect(within(personal).queryByText("Shared")).toBeNull();
  expect(screen.getByRole("link", { name: /Peer dispatch/ }).textContent).toContain("Clerk · Bea");
  expect(screen.getByTitle("Clerk · Bea")).toBeTruthy();
  expect(screen.getByRole("link", { name: /Old dispatch/ }).textContent).toContain("Clerk · a former member");
  expect(within(screen.getByRole("link", { name: /Peer dispatch/ })).queryByText("Shared")).toBeNull();
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Yours", "Shared by others"]);
  fireEvent.click(screen.getByRole("button", { name: "Shared by others" }));
  expect(screen.queryByRole("link", { name: /Peer dispatch/ })).toBeNull();
  expect(screen.getByRole("link", { name: /Travel receipts/ })).toBe(personal);
  fireEvent.click(screen.getByRole("link", { name: "View All" }));
  expect(navigate).toHaveBeenCalledOnce();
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
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByRole("link", { name: "View All" }).getAttribute("href")).toBe("/work");
});

test("a group with nothing in it isn't there", async () => {
  fake.runs.conversations.mockResolvedValueOnce([row]).mockResolvedValue([{ ...theirs, id: "peer", title: "Peer dispatch", startedBy: "Bea" }]);
  const { client } = show("fr");
  await screen.findByRole("button", { name: "Les vôtres" });
  expect(screen.queryByRole("button", { name: "Partagées par d’autres" })).toBeNull();
  await client.invalidateQueries();
  await screen.findByRole("link", { name: /Peer dispatch/ });
  expect(screen.queryByRole("button", { name: "Les vôtres" })).toBeNull();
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
