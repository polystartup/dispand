// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
type Request = import("../../test/fake-api.ts").Outputs["questions"]["pageRequests"][number];
vi.mock("@tanstack/react-router", () => ({ Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a> }));
const { PageRequestItem } = await import("./PageRequestItem.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const askedAt = new Date("2026-12-22T10:00:00Z");
const request = (over: Partial<Request> = {}): Request =>
  ({
    id: "q_req",
    status: "pending",
    answer: null,
    askedAt,
    answeredAt: null,
    requesterId: "ana",
    requesterName: "Ana Diaz",
    pageId: "pag_expenses",
    pageTitle: "Expenses",
    teamName: null,
    answeredByName: null,
    yes: { call: "rows_update", input: { id: "row_taxi", values: { fld_status: "Approved" } } },
    no: null,
    note: "Taxi to the airport.",
    declineChanges: false,
    stopped: false,
    hidden: false,
    ...over,
  }) as Request;

const table = {
  id: "tbl_expenses",
  name: "Expenses",
  fields: [
    { id: "fld_title", name: "Title", type: "text" },
    { id: "fld_status", name: "Status", type: "text" },
  ],
};
const row = (updatedAt: Date) => ({
  id: "row_taxi",
  tableId: "tbl_expenses",
  values: { fld_title: "Taxi 12/22", fld_status: "Pending" },
  createdAt: askedAt,
  updatedAt,
});

const ui = (r: Request, onDone?: (said: string) => void) => (
  <I18nextProvider i18n={createI18n("en")}>
    <QueryClientProvider client={new QueryClient()}>
      <PageRequestItem request={r} onDone={onDone} />
    </QueryClientProvider>
  </I18nextProvider>
);

test("PageRequestItem › says who asked from which page and what each answer changes, read with the reader's rights, then the page's note", async () => {
  fake.rows.get.mockResolvedValue(row(askedAt) as never);
  fake.tables.get.mockResolvedValue(table as never);
  fake.questions.answer.mockResolvedValue(undefined as never);
  const onDone = vi.fn();
  render(ui(request(), onDone));
  const card = screen.getByRole("article", { name: "Ana Diaz asks for an approval from the page Expenses" });
  expect(within(card).getByRole("heading", { level: 3, name: "Ana Diaz asks you to approve, from the page Expenses" })).toBeTruthy();
  expect(await within(card).findByText("Change a row in Expenses (Taxi 12/22)")).toBeTruthy();
  expect(within(card).getByText("Status: Pending → Approved")).toBeTruthy();
  expect(within(card).getByRole("heading", { level: 4, name: "If you decline" })).toBeTruthy();
  expect(within(card).getByText("Nothing changes.")).toBeTruthy();
  // The page's own words: labelled and quoted, after Dispand's lines.
  expect(within(card).getByText("Note from the page")).toBeTruthy();
  expect(within(card).getByText("Taxi to the airport.").tagName).toBe("BLOCKQUOTE");
  expect(within(card).queryByText(/changed after/)).toBeNull();
  expect(within(card).getByText("Applied with your rights, even if the page is closed.")).toBeTruthy();
  await userEvent.click(within(card).getByRole("button", { name: "Approve" }));
  expect(fake.questions.answer).toHaveBeenCalledWith({ questionId: "q_req", answer: { kind: "permission", decision: "allow" } }, expect.anything());
  expect(onDone).toHaveBeenCalledWith("Approved.");
});

test("PageRequestItem › a row changed since the ask says so", async () => {
  fake.rows.get.mockResolvedValue(row(new Date("2026-12-22T11:00:00Z")) as never);
  fake.tables.get.mockResolvedValue(table as never);
  render(ui(request()));
  expect(await screen.findByText("This row changed after Ana Diaz asked.")).toBeTruthy();
});

test("PageRequestItem › a request whose change the reader can't open shows none of it, and may only be declined, saying why", async () => {
  fake.questions.answer.mockResolvedValue(undefined as never);
  render(ui(request({ yes: null, no: null, note: null, hidden: true })));
  expect(screen.getByText("This asks for a change of a table you can’t open, so it isn’t shown.")).toBeTruthy();
  expect(screen.queryByText("Note from the page")).toBeNull();
  expect(fake.rows.get).not.toHaveBeenCalled();
  const approve = screen.getByRole<HTMLButtonElement>("button", { name: "Approve" });
  expect(approve.disabled).toBe(true);
  expect(document.getElementById(approve.getAttribute("aria-describedby")!)?.textContent).toBe(
    "You can’t open what this would change, so you can only decline it.",
  );
  await userEvent.click(screen.getByRole("button", { name: "Decline" }));
  expect(fake.questions.answer).toHaveBeenCalledWith({ questionId: "q_req", answer: { kind: "permission", decision: "deny" } }, expect.anything());
});

test("PageRequestItem › a refusal is said in the card, and the request still waits", async () => {
  fake.rows.get.mockResolvedValue(row(askedAt) as never);
  fake.tables.get.mockResolvedValue(table as never);
  fake.questions.answer.mockRejectedValue(Object.assign(new Error("The page changed since this was asked. Ask again from the page."), { code: "CONFLICT" }));
  render(ui(request()));
  await screen.findByText("Status: Pending → Approved");
  await userEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect((await screen.findByRole("alert")).textContent).toBe("The page changed since this was asked. Ask again from the page.");
});

test("PageRequestItem › an answered one says how it ended, with no buttons, and reads no row again", () => {
  render(ui(request({ status: "expired" })));
  expect(screen.getByText("Withdrawn.")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  expect(fake.rows.get).not.toHaveBeenCalled();
});

test("PageRequestItem › a team's request names the team, and one another of it settled says who", () => {
  const { unmount } = render(ui(request({ teamName: "Finance" })));
  expect(screen.getByText("Asked of the team Finance: the first answer settles it.")).toBeTruthy();
  unmount();
  render(ui(request({ teamName: "Finance", status: "answered", answer: { kind: "permission", decision: "allow" }, answeredByName: "Cleo Ng" })));
  expect(screen.getByText("Approved by Cleo Ng.")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

test("PageRequestItem › nothing that makes a change may be pressed until what it changes is read", async () => {
  fake.rows.get.mockReturnValue(new Promise(() => {}) as never);
  render(ui(request({ no: { call: "rows_update", input: { id: "row_taxi", values: { fld_status: "Declined" } } }, declineChanges: true })));
  expect(screen.getAllByText("Reading the row…")).toHaveLength(2);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Approve" }).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Decline" }).disabled).toBe(true);
});

test("PageRequestItem › a delete names every row it deletes, each as it stands now", async () => {
  fake.rows.get.mockImplementation((async ({ id }: { id: string }) => ({
    ...row(askedAt),
    id,
    values: { fld_title: id === "row_taxi" ? "Taxi 12/22" : "Hotel 12/23", fld_status: "Pending" },
  })) as never);
  fake.tables.get.mockResolvedValue(table as never);
  render(ui(request({ yes: { call: "rows_delete", input: { ids: ["row_taxi", "row_hotel", "row_taxi"] } } })));
  expect(await screen.findByText("Delete a row in Expenses (Taxi 12/22)")).toBeTruthy();
  expect(screen.getByText("Delete a row in Expenses (Hotel 12/23)")).toBeTruthy();
  expect(fake.rows.get).toHaveBeenCalledTimes(2);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Approve" }).disabled).toBe(false);
});

test("PageRequestItem › a hidden request whose no changes something can't be answered by its reader, saying why", () => {
  render(ui(request({ yes: null, no: null, note: null, hidden: true, declineChanges: true })));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Approve" }).disabled).toBe(true);
  const decline = screen.getByRole<HTMLButtonElement>("button", { name: "Decline" });
  expect(decline.disabled).toBe(true);
  expect(document.getElementById(decline.getAttribute("aria-describedby")!)?.textContent).toBe(
    "You can’t open what either answer would change, so you can’t answer it. Ask for a change of the page.",
  );
});

test("PageRequestItem › its addressee stops requests from the page, and takes them again from its Done card", async () => {
  fake.rows.get.mockResolvedValue(row(askedAt) as never);
  fake.tables.get.mockResolvedValue(table as never);
  fake.questions.stopPageRequests.mockResolvedValue({ pageId: "pag_expenses" });
  fake.questions.resumePageRequests.mockResolvedValue(undefined as never);
  const onDone = vi.fn();
  const { unmount } = render(ui(request(), onDone));
  const stop = screen.getByRole("button", { name: "Stop requests from this page" });
  expect(document.getElementById(stop.getAttribute("aria-describedby")!)?.textContent).toMatch(/can’t ask you again/);
  await userEvent.click(stop);
  expect(fake.questions.stopPageRequests).toHaveBeenCalledWith({ questionId: "q_req" }, expect.anything());
  expect(onDone).toHaveBeenCalledWith("Stopped. Expenses can’t ask you again.");
  unmount();
  render(ui(request({ status: "expired", stopped: true })));
  expect(screen.getByText("You don’t take requests from this page.")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Take requests again" }));
  expect(fake.questions.resumePageRequests).toHaveBeenCalledWith({ pageId: "pag_expenses" }, expect.anything());
});
