// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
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
  canContinue: true,
  activityAt: new Date("2026-02-01T12:15:00Z"),
};
function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const navigate = vi.fn();
  render(
    <I18nextProvider i18n={createI18n("en")}>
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

test("shows each audience with its permitted targets and status next to the agent", async () => {
  fake.runs.conversations.mockResolvedValue([
    row,
    { ...row, id: "own", scope: "workspace", title: "Own dispatch", agentName: "Clerk", agentId: "clerk", triggerId: "mail", state: "working" },
    { ...row, id: "peer", scope: "workspace", title: "Peer dispatch", agentName: "Clerk", canContinue: false, state: "completed" },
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
  fireEvent.click(screen.getByRole("button", { name: "Shared by others" }));
  expect(screen.queryByRole("link", { name: /Peer dispatch/ })).toBeNull();
  expect(screen.getByRole("link", { name: /Travel receipts/ })).toBe(personal);
  fireEvent.click(screen.getByRole("link", { name: "View All" }));
  expect(navigate).toHaveBeenCalledOnce();
});

test("clears the feed on refusal, offers a retry and shows empty sections when access returns", async () => {
  fake.runs.conversations.mockResolvedValueOnce([row]).mockRejectedValueOnce(new Error("refused")).mockResolvedValue([]);
  const { client } = show();
  await screen.findByRole("link", { name: /Travel receipts/ });
  await client.invalidateQueries();
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(screen.queryByRole("link", { name: /Travel receipts/ })).toBeNull();
  fireEvent.click(retry);
  expect(await screen.findAllByText("No conversations to show.")).toHaveLength(2);
  expect(screen.getByRole("link", { name: "View All" }).getAttribute("href")).toBe("/work");
});
