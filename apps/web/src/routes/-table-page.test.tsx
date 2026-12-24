// @vitest-environment jsdom
import "../test/jsdom-shims.ts";
import { ORPCError } from "@orpc/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../lib/query-client.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
const { tableView, triggerRow } = await import("../test/fixtures.ts");
let search: { tab?: string } = {};
const navigate = vi.fn();
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<object>()),
  createFileRoute: () => (options: unknown) => ({
    options,
    useSearch: () => search,
    useParams: () => ({ tableId: "table_1" }),
    useRouteContext: () => ({ user: { id: "user_1" } }),
    fullPath: "/settings/data/$tableId",
  }),
  useNavigate: () => navigate,
  Link: ({ children }: { children: ReactNode }) => <a href="/settings/data">{children}</a>,
}));
// The rows and the memory have their own tests: this one is the page's tabs.
vi.mock("../components/data/Grid.tsx", () => ({ Grid: () => <p>Rows grid</p> }));
vi.mock("../components/memory/MemoryPanel.tsx", () => ({ MemoryPanel: () => <p>Memory panel</p> }));
const { Route } = await import("./_app.settings.data.$tableId.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const validate = Route.options.validateSearch as (s: Record<string, unknown>) => { tab?: string };

test("the URL keeps the Triggers and Memory tabs, and drops any other", () => {
  expect(validate({ tab: "triggers" })).toEqual({ tab: "triggers" });
  expect(validate({ tab: "memory" })).toEqual({ tab: "memory" });
  expect(validate({ tab: "rows" })).toEqual({});
  expect(validate({ tab: 3 })).toEqual({});
});

test("the Triggers tab counts the table's triggers and shows them; Rows takes the tab out of the URL", async () => {
  fake.tables.get.mockResolvedValue(tableView({ id: "table_1", name: "Orders", primitive: true }));
  fake.triggers.list.mockResolvedValue([triggerRow({ id: "trigger_1", name: "Check orders", kind: "primitive" })]);
  fake.agents.list.mockResolvedValue([]);
  search = { tab: "triggers" };
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  const tab = await screen.findByRole("tab", { name: "Triggers (1)" });
  expect(tab.getAttribute("aria-selected")).toBe("true");
  expect(await screen.findByRole("button", { name: "Check orders" })).toBeTruthy();
  await userEvent.setup().click(screen.getByRole("tab", { name: "Rows" }));
  const next = navigate.mock.calls.at(-1)![0] as { search: (prev: object) => object };
  expect(next.search({ tab: "triggers", memory: "m" })).toEqual({ tab: undefined, memory: undefined });
});

test("a table that went managers only under a member reads as one that isn't there, with a way back to Data", async () => {
  fake.tables.get.mockRejectedValue(new ORPCError("NOT_FOUND", { message: "x" }));
  search = {};
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  expect((await screen.findByRole("alert")).textContent).toContain("This table doesn't exist or you can't open it.");
  expect(screen.getByRole("link", { name: "Go to Data" }).getAttribute("href")).toBe("/settings/data");
});

test("a table open on a member's screen goes once it is refused: its name and grid with it", async () => {
  fake.tables.get.mockResolvedValue(tableView({ id: "t", name: "Salaries" }));
  search = {};
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Rows grid")).toBeTruthy();
  fake.tables.get.mockRejectedValue(new ORPCError("NOT_FOUND", { message: "x" }));
  await act(async () => {
    await client.refetchQueries();
  });
  expect((await screen.findByRole("alert")).textContent).toContain("This table doesn't exist or you can't open it.");
  expect(screen.queryByText("Rows grid")).toBeNull();
  expect(screen.queryByText("Salaries")).toBeNull();
  expect(screen.queryByDisplayValue("Salaries")).toBeNull();
});
