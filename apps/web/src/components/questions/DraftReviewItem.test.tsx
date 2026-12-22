// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import "../../test/testing-library.ts";
import { summary } from "../deliverables/fixtures.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, params, search }: { children: ReactNode; to: string; params?: { runId?: string }; search?: unknown }) => (
    <a href={`${to.replace("$runId", params?.runId ?? "")}?${JSON.stringify(search)}`}>{children}</a>
  ),
  retainSearchParams: () => () => ({}),
}));
const { InboxItem } = await import("./InboxItem.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const request = {
  id: "q_review",
  runId: "run_1",
  stepRunId: "s_1",
  placement: "notifications",
  createdAt: new Date("2026-12-05T10:31:00Z"),
  orphaned: false,
  workflow: null,
  agent: { id: "agent_1", name: "Invoice clerk" },
  trigger: { id: "trigger_1", name: "New mail" },
  run: { id: "run_1" },
  step: { name: "Invoice clerk" },
  answer: null,
  answeredAt: null,
  answeredBy: null,
  kind: "question",
  status: "pending",
  payload: { kind: "confirm-outputs", values: { message: "Check the tone." } },
  draftReview: true,
};

function mount(item: unknown) {
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <InboxItem item={item as never} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

test("a draft's review request names the draft and opens it, never the generic confirmation form", async () => {
  fake.deliverables.ofRun.mockResolvedValue([summary({ id: "dlv_1", review: { questionId: "q_review", version: 1, state: "open", answeredBy: null } })]);
  // A trigger's Job: no conversation of its own.
  fake.runs.conversations.mockResolvedValue([]);
  mount(request);
  expect(await screen.findByText("Review a reply draft: Re: Invoice 2026-114 overdue")).toBeTruthy();
  expect(screen.getByText(/^Invoice clerk · /)).toBeTruthy();
  const open = await screen.findByRole("link", { name: "Open draft" });
  expect(open.getAttribute("href")).toBe('/settings/workflows/runs/run_1?{"draft":"dlv_1"}');
  // The generic form would send an answer the server refuses.
  expect(screen.queryByRole("button", { name: /Go ahead|Not yet|Confirm|Send answer/ })).toBeNull();
});

test("a conversation's draft opens in the conversation", async () => {
  fake.deliverables.ofRun.mockResolvedValue([summary({ id: "dlv_1", review: { questionId: "q_review", version: 1, state: "open", answeredBy: null } })]);
  fake.runs.conversations.mockResolvedValue([{ id: "run_1", triggerId: "trigger_1", agentId: "agent_1", canContinue: true }] as never);
  mount(request);
  const open = await screen.findByRole("link", { name: "Open draft" });
  expect(open.getAttribute("href")).toBe('/assistant?{"run":"run_1","trigger":"trigger_1","agent":"agent_1","draft":"dlv_1"}');
});
