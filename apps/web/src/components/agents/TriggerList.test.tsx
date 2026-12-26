// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import "../../test/jsdom-shims.ts";
import { createQueryClient } from "../../lib/query-client.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { widgetRow, triggerRow } = await import("../../test/fixtures.ts");
const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ children, params }: { children: ReactNode; params?: { pageId?: string } }) => <a href={params?.pageId}>{children}</a>,
  useNavigate: () => navigate,
}));
const { failedRead } = await import("../../test/failed-read.ts");
const { orpc } = await import("../../lib/api.ts");
const { TriggerList } = await import("./TriggerList.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const daily = triggerRow({
  id: "trigger_1",
  name: "Morning mail",
  kind: "schedule",
  config: { kind: "schedule", cron: "0 10 * * *", timezone: "Europe/Paris" },
  nextFireAt: new Date("2026-11-05T09:00:00Z"),
});
const ask = triggerRow({ id: "trigger_2", name: "Ask the clerk", kind: "manual", config: { kind: "manual", placement: "chat" } });

function mount(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  fake.pages.list.mockResolvedValue([
    { id: "page_1", title: "Support", built: false, builtBy: null, builtById: null, pinnedAt: null },
    { id: "page_9", title: "Refunds", built: true, builtBy: "Clerk", builtById: "agent_1", pinnedAt: null },
  ]);
  render(
    <QueryClientProvider client={client}>
      <TriggerList agentId="agent_1" />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

test("TriggerList shows a schedule trigger's next run in its timezone", async () => {
  fake.triggers.list.mockResolvedValue([daily, ask]);
  mount();
  const row = (await screen.findByText("Morning mail")).closest("li")!;
  // 09:00 UTC is 10:00 in Paris.
  expect(within(row).getByText(/Next: Thu, Nov 5, 10:00 \(Europe\/Paris\)/)).toBeTruthy();
  expect(within(screen.getByText("Ask the clerk").closest("li")!).getByText("Chat")).toBeTruthy();
});

test("TriggerList says a paused schedule is paused, and an agent without trigger has none", async () => {
  fake.triggers.list.mockResolvedValue([{ ...daily, enabled: false }]);
  mount();
  expect(await screen.findByText(/Paused/)).toBeTruthy();
  cleanup();
  fake.triggers.list.mockResolvedValue([]);
  mount();
  expect(await screen.findByText("No trigger yet")).toBeTruthy();
});

test("TriggerList adds a manual trigger to a page of the person's, or to a new one named after it, and links that page", async () => {
  fake.triggers.list.mockResolvedValue([daily, ask]);
  fake.widgets.create.mockResolvedValue(widgetRow());
  const user = mount();
  // Only a manual trigger has a form.
  const add = await screen.findByRole("button", { name: "Add to a page: Ask the clerk" });
  expect(screen.getAllByRole("button", { name: /^Add to a page/ })).toEqual([add]);
  await user.click(add);
  // A page an agent built holds no widget.
  expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent.trim())).toEqual(["Support", "New page"]);
  await user.click(screen.getByRole("menuitem", { name: "Support" }));
  expect(fake.widgets.create.mock.calls[0]![0]).toEqual({ pageId: "page_1", type: "trigger-form", triggerId: "trigger_2" });
  await vi.waitFor(() => expect(document.querySelector("[aria-live]")!.textContent).toBe("Added to Support"));
  expect(screen.getByRole("link", { name: "Support" }).getAttribute("href")).toBe("page_1");

  fake.pages.create.mockResolvedValue({ id: "page_2", title: "Ask the clerk" });
  await user.click(add);
  await user.click(await screen.findByRole("menuitem", { name: "New page" }));
  await vi.waitFor(() => expect(document.querySelector("[aria-live]")!.textContent).toBe("Added to Ask the clerk"));
  expect(screen.getByRole("link", { name: "Ask the clerk" }).getAttribute("href")).toBe("page_2");
  expect(fake.pages.create.mock.calls[0]![0]).toEqual({ title: "Ask the clerk" });
  expect(fake.widgets.create.mock.calls[1]![0]).toEqual({ pageId: "page_2", type: "trigger-form", triggerId: "trigger_2" });

  fake.widgets.create.mockRejectedValue(new Error("offline"));
  await user.click(add);
  await user.click(await screen.findByRole("menuitem", { name: "Support" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not add it to the page. Try again.");
  expect(fake.pages.delete).not.toHaveBeenCalled();
  // A new page the form could not be put on doesn't stay behind, empty.
  await user.click(add);
  await user.click(await screen.findByRole("menuitem", { name: "New page" }));
  await vi.waitFor(() => expect(fake.pages.delete.mock.calls.map(([input]) => input)).toEqual([{ id: "page_2" }]));
});

test("TriggerList is in French", async () => {
  const { I18nextProvider } = await import("react-i18next");
  const { createI18n } = await import("../../lib/i18n.ts");
  fake.triggers.list.mockResolvedValue([{ ...daily, lastFires: [{ scheduledFor: new Date("2026-11-04T09:00:00Z"), status: "skipped-overlap" }] }, ask]);
  fake.pages.list.mockResolvedValue([]);
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TriggerList agentId="agent_1" />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  const row = (await screen.findByText("Morning mail")).closest("li")!;
  expect(within(row).getByText(/Planification · Prochaine : .*10:00 \(Europe\/Paris\)/)).toBeTruthy();
  expect(within(row).getByText(/Dernier : .*, ignoré, un Job était encore en cours/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Nouveau déclencheur" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Ajouter à une page : Ask the clerk" })).toBeTruthy();
});

test("TriggerList starts a manual button trigger and not a chat one", async () => {
  const press = { ...ask, id: "trigger_3", name: "Run the report", config: { kind: "manual" as const, placement: "button" as const } };
  fake.triggers.list.mockResolvedValue([ask, press]);
  fake.jobs.start.mockResolvedValue({ runId: "run_1" });
  const user = mount();
  await screen.findByText("Run the report");
  expect(screen.getAllByRole("button", { name: /^Start / })).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "Start Run the report" }));
  expect(fake.jobs.start.mock.calls[0]![0]).toMatchObject({ triggerId: "trigger_3" });
  // The started Job's page opens.
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/settings/workflows/runs/$runId", params: { runId: "run_1" } }));
});

test("TriggerList › a trigger whose work a budget holds says it waits for a budget, never that it is paused", async () => {
  fake.triggers.list.mockResolvedValue([{ ...daily, waitingForBudget: true }]);
  mount();
  const row = (await screen.findByText("Morning mail")).closest("li")!;
  expect(within(row).getByText("Waiting for a budget")).toBeTruthy();
  expect(within(row).queryByText(/Paused/)).toBeNull();
});

test("TriggerList › a trigger whose person hasn't accepted their invitation says so, never that it is paused", async () => {
  fake.triggers.list.mockResolvedValue([{ ...daily, enabled: false, waitsFor: "Bob" }]);
  mount();
  const row = (await screen.findByText("Morning mail")).closest("li")!;
  expect(within(row).getByText("Off until Bob accepts their invitation.")).toBeTruthy();
  expect(within(row).queryByText(/Paused/)).toBeNull();
});

test("a later read that fails keeps the triggers already shown", async () => {
  fake.triggers.list.mockResolvedValue([daily]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mount(client);
  await screen.findByText("Morning mail");
  fake.triggers.list.mockRejectedValue(new Error("offline"));
  await failedRead(client, orpc.triggers.list.key());
  expect(screen.getByText("Morning mail")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a later read that is refused takes the triggers off the page", async () => {
  fake.triggers.list.mockResolvedValue([daily]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mount(client);
  await screen.findByText("Morning mail");
  fake.triggers.list.mockRejectedValue(new ORPCError("NOT_FOUND", { message: "Not found" }));
  await failedRead(client, orpc.triggers.list.key());
  expect(screen.queryByText("Morning mail")).toBeNull();
  expect(screen.getByRole("alert")).toBeTruthy();
});

test("the focus goes back to New trigger once the first trigger is created", async () => {
  fake.triggers.list.mockResolvedValueOnce([]).mockResolvedValue([ask]);
  fake.triggers.create.mockResolvedValue(ask as never);
  const user = mount(createQueryClient());
  await user.click(await screen.findByRole("button", { name: "New trigger" }));
  await user.type(within(await screen.findByRole("dialog")).getByLabelText("Name"), "Ask the clerk");
  await user.click(screen.getByRole("button", { name: "Create trigger" }));
  await screen.findByText("Ask the clerk");
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "New trigger" })));
});

test("TriggerList says a Table change trigger whose condition no longer fits its table starts nothing", async () => {
  const broken = triggerRow({
    id: "trigger_3",
    name: "Approved",
    kind: "primitive",
    config: { kind: "primitive", tableId: "tbl_1", operations: ["updated"], conditions: [{ fieldId: "f_status", op: "is", value: "Approved" }] },
    conditionProblem: JSON.stringify({ key: "data.query.fieldGone" }),
  });
  fake.triggers.list.mockResolvedValue([broken]);
  mount();
  const row = (await screen.findByText("Approved")).closest("li")!;
  expect(within(row).getByText(/A condition no longer fits the table: this trigger starts nothing until you fix it\./)).toBeTruthy();
});
