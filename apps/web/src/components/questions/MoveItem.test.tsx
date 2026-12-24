// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import "../../test/jsdom-shims.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { MoveMenu } = await import("./MoveItem.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const people = [
  { id: "u_alex", name: "Alex", role: "member" as const },
  { id: "u_noor", name: "Noor", role: "manager" as const },
];
const handlers = () => ({ onPassed: vi.fn(), onTakenOver: vi.fn(), onGone: vi.fn() });

function mount(props: Partial<React.ComponentProps<typeof MoveMenu>> = {}) {
  const on = handlers();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MoveMenu questionId="q_1" kind="approval" {...on} {...props} />
    </QueryClientProvider>,
  );
  return on;
}
async function openPass() {
  await userEvent.click(screen.getByRole("button", { name: "More for this item" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Pass to…" }));
  return screen.findByRole("dialog", { name: "Pass this to a colleague" });
}

test("nothing is offered when the item may neither be passed nor taken over", () => {
  mount();
  expect(screen.queryByRole("button", { name: "More for this item" })).toBeNull();
});

test("the menu is a button with its text, and offers Pass to… only when the reader may pass", async () => {
  mount({ pass: true });
  await userEvent.click(screen.getByRole("button", { name: "More for this item" }));
  expect(await screen.findByRole("menuitem", { name: "Pass to…" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "Take over" })).toBeNull();
});

test("the dialog lists who may receive it with their role, and the button names whom it passes to once one is picked", async () => {
  fake.questions.receivers.mockResolvedValue(people);
  fake.questions.pass.mockResolvedValue(undefined);
  const on = mount({ pass: true });
  const dialog = await openPass();
  const button = within(dialog).getByRole("button", { name: "Pass to…" }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  expect(await within(dialog).findByRole("option", { name: "Alex, Member" })).toBeTruthy();
  await userEvent.click(within(dialog).getByRole("option", { name: "Noor, Manager" }));
  expect(within(dialog).getByRole("option", { name: "Noor, Manager" }).getAttribute("aria-selected")).toBe("true");
  await userEvent.click(within(dialog).getByRole("button", { name: "Pass to Noor" }));
  expect(fake.questions.pass.mock.calls[0]![0]).toEqual({ questionId: "q_1", to: "u_noor" });
  await waitFor(() => expect(on.onPassed).toHaveBeenCalledWith("Noor"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("the picker searches by name", async () => {
  fake.questions.receivers.mockResolvedValue(people);
  mount({ pass: true });
  const dialog = await openPass();
  await within(dialog).findByRole("option", { name: "Alex, Member" });
  await userEvent.type(within(dialog).getByRole("searchbox", { name: "Search by name" }), "no");
  expect(within(dialog).queryByRole("option", { name: "Alex, Member" })).toBeNull();
  expect(within(dialog).getByRole("option", { name: "Noor, Manager" })).toBeTruthy();
  await userEvent.type(within(dialog).getByRole("searchbox"), "zzz");
  // Said politely, in a line that was there before; no list without an option.
  expect(within(dialog).getByRole("status").textContent).toBe("No one by that name.");
  expect(within(dialog).queryByRole("listbox")).toBeNull();
});

test("the people are one Tab stop: arrows, Home and End move in the list, and the one picked is where Tab comes back", async () => {
  fake.questions.receivers.mockResolvedValue([...people, { id: "u_zoe", name: "Zoe", role: "member" as const }]);
  mount({ pass: true });
  const dialog = await openPass();
  const option = (name: string) => within(dialog).getByRole("option", { name });
  await within(dialog).findByRole("option", { name: "Alex, Member" });
  const [alex, noor, zoe] = [option("Alex, Member"), option("Noor, Manager"), option("Zoe, Member")];
  const stops = () => [alex, noor, zoe].map((o) => o.tabIndex);
  expect(stops()).toEqual([0, -1, -1]);
  await userEvent.click(within(dialog).getByRole("searchbox"));
  await userEvent.tab();
  expect(document.activeElement).toBe(alex);
  for (const [key, to] of [
    ["ArrowDown", noor],
    ["End", zoe],
    ["ArrowDown", zoe],
    ["ArrowUp", noor],
    ["Home", alex],
    ["ArrowUp", alex],
    ["ArrowDown", noor],
  ] as const) {
    await userEvent.keyboard(`{${key}}`);
    expect(document.activeElement, key).toBe(to);
  }
  expect(stops()).toEqual([-1, 0, -1]);
  await userEvent.keyboard("{Enter}");
  expect(noor.getAttribute("aria-selected")).toBe("true");
  await userEvent.tab();
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
  await userEvent.tab({ shift: true });
  expect(document.activeElement).toBe(noor);
  // One found by name is the stop when the last one isn't among them.
  await userEvent.type(within(dialog).getByRole("searchbox"), "zo");
  expect(option("Zoe, Member").tabIndex).toBe(0);
});

test("it shows the first 50 matches and says to type for more", async () => {
  fake.questions.receivers.mockResolvedValue(
    Array.from({ length: 60 }, (_, i) => ({ id: `u_${i}`, name: `Person ${String(i).padStart(2, "0")}`, role: "member" as const })),
  );
  mount({ pass: true });
  const dialog = await openPass();
  await within(dialog).findAllByRole("option");
  expect(within(dialog).getAllByRole("option")).toHaveLength(50);
  expect(within(dialog).getByText("Type to find more people.")).toBeTruthy();
  await userEvent.type(within(dialog).getByRole("searchbox"), "Person 5");
  expect(within(dialog).getAllByRole("option")).toHaveLength(10);
  expect(within(dialog).queryByText("Type to find more people.")).toBeNull();
});

test("nobody to receive it says so, and offers no search", async () => {
  fake.questions.receivers.mockResolvedValue([]);
  mount({ pass: true });
  const dialog = await openPass();
  expect(await within(dialog).findByText("Nobody else can open what this is about.")).toBeTruthy();
  expect(within(dialog).queryByRole("searchbox")).toBeNull();
});

test("what the server refuses to move says why, in its words", async () => {
  fake.questions.receivers.mockRejectedValue(Object.assign(new Error("This runs on a person's own subscription."), { code: "BAD_REQUEST" }));
  mount({ pass: true });
  const dialog = await openPass();
  expect((await within(dialog).findByRole("alert")).textContent).toBe("This runs on a person's own subscription.");
});

test("a pass that fails keeps the dialog open and says to try again; one the server words says its words", async () => {
  fake.questions.receivers.mockResolvedValue(people);
  fake.questions.pass
    .mockRejectedValueOnce(new Error("offline"))
    .mockRejectedValueOnce(Object.assign(new Error("This person can't receive it."), { code: "BAD_REQUEST" }));
  const on = mount({ pass: true });
  const dialog = await openPass();
  await userEvent.click(await within(dialog).findByRole("option", { name: "Alex, Member" }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Pass to Alex" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("Couldn't pass this to Alex. Try again.");
  await userEvent.click(within(dialog).getByRole("button", { name: "Pass to Alex" }));
  await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toBe("This person can't receive it."));
  expect(on.onPassed).not.toHaveBeenCalled();
});

test("the button is disabled while the pass is sent, so a second press sends nothing", async () => {
  fake.questions.receivers.mockResolvedValue(people);
  fake.questions.pass.mockReturnValue(new Promise(() => {}));
  mount({ pass: true });
  const dialog = await openPass();
  await userEvent.click(await within(dialog).findByRole("option", { name: "Alex, Member" }));
  const button = within(dialog).getByRole("button", { name: "Pass to Alex" }) as HTMLButtonElement;
  await userEvent.click(button);
  await waitFor(() => expect(button.disabled).toBe(true));
  await userEvent.click(button);
  expect(fake.questions.pass).toHaveBeenCalledTimes(1);
});

test("whom it went to is who it was sent to: nobody else is picked while it is sent, and a failure names them too", async () => {
  fake.questions.receivers.mockResolvedValue(people);
  let reply!: { resolve: () => void; reject: (error: Error) => void };
  fake.questions.pass.mockImplementation(() => new Promise<undefined>((resolve, reject) => (reply = { resolve: () => resolve(undefined), reject })));
  const on = mount({ pass: true });
  const dialog = await openPass();
  await userEvent.click(await within(dialog).findByRole("option", { name: "Alex, Member" }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Pass to Alex" }));
  const noor = within(dialog).getByRole("option", { name: "Noor, Manager" });
  await userEvent.click(noor);
  expect(noor.getAttribute("aria-selected")).toBe("false");
  reply.reject(new Error("offline"));
  await within(dialog).findByRole("alert");
  await userEvent.click(noor);
  expect(within(dialog).getByRole("alert").textContent).toBe("Couldn't pass this to Alex. Try again.");
  await userEvent.click(within(dialog).getByRole("option", { name: "Alex, Member" }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Pass to Alex" }));
  await userEvent.click(noor);
  reply.resolve();
  await waitFor(() => expect(on.onPassed.mock.calls).toEqual([["Alex"]]));
});

test("an item answered meanwhile closes the dialog and tells its card", async () => {
  fake.questions.receivers.mockResolvedValue(people);
  fake.questions.pass.mockRejectedValue(Object.assign(new Error("Already answered."), { code: "CONFLICT" }));
  const on = mount({ pass: true });
  const dialog = await openPass();
  await userEvent.click(await within(dialog).findByRole("option", { name: "Alex, Member" }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Pass to Alex" }));
  await waitFor(() => expect(on.onGone).toHaveBeenCalled());
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("Take over asks first, with focus on Cancel, and names whom it takes it from", async () => {
  fake.questions.takeOver.mockResolvedValue(undefined);
  const on = mount({ takeOver: { name: "Lea" } });
  await userEvent.click(screen.getByRole("button", { name: "More for this item" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Take over" }));
  const dialog = await screen.findByRole("dialog", { name: "Take over this Approval?" });
  expect(within(dialog).getByText("It moves to your Inbox, and Lea can no longer answer it.")).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" })));
  await userEvent.click(within(dialog).getByRole("button", { name: "Take over" }));
  expect(fake.questions.takeOver.mock.calls[0]![0]).toEqual({ questionId: "q_1" });
  await waitFor(() => expect(on.onTakenOver).toHaveBeenCalled());
});

test("Escape cancels the confirmation and focus returns to the menu button", async () => {
  mount({ takeOver: { name: "Lea" }, kind: "question" });
  const menu = screen.getByRole("button", { name: "More for this item" });
  await userEvent.click(menu);
  await userEvent.click(await screen.findByRole("menuitem", { name: "Take over" }));
  await screen.findByRole("dialog", { name: "Take over this Question?" });
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(fake.questions.takeOver).not.toHaveBeenCalled();
  await waitFor(() => expect(document.activeElement).toBe(menu));
});

test("a take over refused says the server's words; one that came too late closes and tells its card", async () => {
  fake.questions.takeOver
    .mockRejectedValueOnce(Object.assign(new Error("A manager can take this over once it has waited 24 hours for the same person."), { code: "BAD_REQUEST" }))
    .mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "NOT_FOUND" }));
  const on = mount({ takeOver: { name: "Lea" } });
  await userEvent.click(screen.getByRole("button", { name: "More for this item" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Take over" }));
  const dialog = await screen.findByRole("dialog");
  await userEvent.click(within(dialog).getByRole("button", { name: "Take over" }));
  expect((await within(dialog).findByRole("alert")).textContent).toMatch(/24 hours/);
  await userEvent.click(within(dialog).getByRole("button", { name: "Take over" }));
  await waitFor(() => expect(on.onGone).toHaveBeenCalled());
  expect(screen.queryByRole("dialog")).toBeNull();
});
