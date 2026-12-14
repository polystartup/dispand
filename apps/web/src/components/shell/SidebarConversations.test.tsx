// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import type { Conversation } from "../../lib/conversation-link.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    search,
    params,
    onClick,
    children,
  }: {
    to: string;
    search?: Record<string, string>;
    params?: { runId: string };
    onClick: () => void;
    children: React.ReactNode;
  }) => (
    <a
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
  vi.resetAllMocks();
});
const row: Conversation = {
  id: "own",
  state: "approval",
  title: "Travel receipts",
  agentName: "Stem",
  agentId: "stem",
  triggerId: "chat",
  startedBy: null,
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

test("one list: each conversation with its status next to the agent, who started it when someone else did, and where the reader may open it", async () => {
  fake.runs.conversations.mockResolvedValue([
    row,
    { ...row, id: "peer", title: "Peer receipts", startedBy: "Ana", canContinue: false, state: "completed" },
    { ...row, id: "clerk", title: "Own dispatch", agentName: "Clerk", agentId: "clerk", triggerId: "mail", state: "working" },
  ]);
  const { navigate } = show();
  const own = await screen.findByRole("link", { name: /Travel receipts/ });
  expect(own.getAttribute("href")).toBe("/assistant?run=own&trigger=chat&agent=stem");
  const titleLine = within(own).getByText("Travel receipts").parentElement!;
  const agentLine = within(own).getByText("Stem").parentElement!;
  expect(titleLine.querySelector("time")).toBeTruthy();
  expect(within(agentLine).getByText("Needs approval")).toBeTruthy();
  expect(agentLine.querySelector("time")).toBeNull();
  expect(screen.getByRole("link", { name: /Own dispatch/ }).getAttribute("href")).toBe("/assistant?run=clerk&trigger=mail&agent=clerk");
  const peer = screen.getByRole("link", { name: /Peer receipts/ });
  expect(peer.getAttribute("href")).toBe("/settings/workflows/runs/peer");
  expect(within(peer).getByText("Stem · Ana")).toBeTruthy();
  fireEvent.click(screen.getByRole("link", { name: "View All" }));
  expect(navigate).toHaveBeenCalledOnce();
});

test("clears the feed on refusal, offers a retry and says the list is empty when access returns", async () => {
  fake.runs.conversations.mockResolvedValueOnce([row]).mockRejectedValueOnce(new Error("refused")).mockResolvedValue([]);
  const { client } = show();
  await screen.findByRole("link", { name: /Travel receipts/ });
  await client.invalidateQueries();
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(screen.queryByRole("link", { name: /Travel receipts/ })).toBeNull();
  fireEvent.click(retry);
  expect(await screen.findByText("No conversations to show.")).toBeTruthy();
  expect(screen.getByRole("link", { name: "View All" }).getAttribute("href")).toBe("/settings/workflows/runs");
});
