// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
// The widgets load their own queries: here, only the box and the header they share.
vi.mock("../widgets/GridWidget.tsx", async () => {
  const { WidgetHeader } = await import("../widgets/WidgetHeader.tsx");
  return {
    GridWidget: ({ widget, editing }: { widget: { id: string; title: string }; editing: boolean }) => (
      <section aria-label={widget.title}>
        <WidgetHeader widget={widget} editing={editing} />
      </section>
    ),
  };
});
vi.mock("../widgets/TableWidget.tsx", () => ({ TableWidget: () => null }));
vi.mock("../widgets/TriggerWidget.tsx", () => ({ TriggerWidget: () => null }));
vi.mock("../widgets/WorkflowFormWidget.tsx", () => ({ WorkflowFormWidget: () => null }));
// jsdom lays nothing out: the page's width is given.
vi.mock("react-grid-layout", async (original) => ({
  ...(await original<typeof import("react-grid-layout")>()),
  useContainerWidth: () => ({ width: 1280, containerRef: { current: null }, mounted: true }),
}));
const { fake } = await import("../../test/fake-api.ts");
const { orpc } = await import("../../lib/api.ts");
const { PageView } = await import("./PageView.tsx");

afterEach(cleanup);

const at = { x: 0, y: 0, w: 4, h: 4 };
const widget = (id: string, title: string) => ({ id, type: "grid", title, layout: { lg: at, md: at, sm: at } });

function show() {
  function Page() {
    const page = useQuery(orpc.pages.get.queryOptions({ input: { id: "p" } }));
    return page.data ? <PageView page={page.data} heading={null} /> : null;
  }
  render(
    <QueryClientProvider client={createQueryClient()}>
      <Page />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

// The header's access line reads its own query: here, a page the person can't read the access of shows none.
beforeEach(() => {
  fake.access.get.mockRejectedValue(Object.assign(new Error("not found"), { code: "NOT_FOUND" }));
});

test("a deleted widget is said, and focus moves to the next widget, then to Add widget", async () => {
  let widgets = [widget("w1", "Clients"), widget("w2", "Invoices")];
  fake.pages.get.mockImplementation(async () => ({ id: "p", edits: true, widgets }) as never);
  fake.widgets.delete.mockImplementation(async ({ id }) => {
    widgets = widgets.filter((w) => w.id !== id);
    return undefined as never;
  });
  const user = show();
  await user.click(await screen.findByRole("button", { name: "Edit" }));
  await user.click(screen.getByRole("button", { name: "Delete Clients" }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("region", { name: "Invoices" })));
  expect(screen.getByRole("status").textContent).toBe("“Clients” deleted.");
  await user.click(screen.getByRole("button", { name: "Delete Invoices" }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add widget" })));
  expect(screen.getByRole("status").textContent).toBe("“Invoices” deleted.");
});

test("a widget deleted while the person types another's title is said, and leaves the focus there", async () => {
  let widgets = [widget("w1", "Clients"), widget("w2", "Invoices"), widget("w3", "Notes")];
  fake.pages.get.mockImplementation(async () => ({ id: "p", edits: true, widgets }) as never);
  fake.widgets.update.mockResolvedValue(undefined as never);
  let land!: () => void;
  fake.widgets.delete.mockImplementation(({ id }) => {
    widgets = widgets.filter((w) => w.id !== id);
    return new Promise((done) => (land = () => done(undefined as never))) as never;
  });
  const user = show();
  await user.click(await screen.findByRole("button", { name: "Edit" }));
  await user.click(screen.getByRole("button", { name: "Delete Clients" }));
  const title = within(screen.getByRole("region", { name: "Notes" })).getByRole<HTMLInputElement>("textbox");
  await user.type(title, " of");
  land();
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("“Clients” deleted."));
  await waitFor(() => expect(screen.queryByRole("region", { name: "Clients" })).toBeNull());
  await user.keyboard(" May");
  expect(title.value).toBe("Notes of May");
  expect(document.activeElement).toBe(title);
  expect(fake.widgets.update).not.toHaveBeenCalled();
});
