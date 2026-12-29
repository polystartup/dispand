// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { JobWait } = await import("./JobWait.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const HOUR = 3_600_000;
const made = new Date().toISOString();
const until = new Date(Date.now() + 2 * HOUR).toISOString();
type Step = Parameters<typeof JobWait>[0]["step"];
const waiting = { id: "step_1", wait: { id: "wait_1", jobs: 2, until, made } } as unknown as Step;

function mount(step: Step, canAct = true, chat = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (s: Step) => (
    <QueryClientProvider client={client}>
      <JobWait runId="run_1" step={s} canAct={canAct} chat={chat} />
    </QueryClientProvider>
  );
  const { rerender } = render(tree(step));
  return (s: Step) => rerender(tree(s));
}

test("Go on now ends the wait at once, with no confirmation; the line says so and takes the focus; the live region tells it once the wait is gone", async () => {
  const user = userEvent.setup();
  fake.runs.goOn.mockResolvedValue(undefined);
  const update = mount(waiting);
  const time = document.querySelector("time")!;
  expect(time.getAttribute("datetime")).toBe(until);
  expect(time.closest("span")!.textContent).toMatch(/^Waiting for 2 linked Jobs · Until /);
  const go = screen.getByRole("button", { name: "Go on now" });
  expect(go.className).toMatch(/min-h-11/);
  await user.click(go);
  expect(fake.runs.goOn.mock.calls[0]![0]).toEqual({ runId: "run_1", waitId: "wait_1" });
  const said = await screen.findByText("You ended the wait. The agent was told.");
  // The focus moves in an effect after the line shows: wait for it rather than for the text alone.
  await waitFor(() => expect(said.parentElement).toBe(document.activeElement));
  update({ ...waiting, wait: undefined } as Step);
  expect(screen.queryByRole("button", { name: "Go on now" })).toBeNull();
  expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe("You ended the wait.");
});

test("a wait that ended meanwhile says nothing changed; one met is announced as over, past its deadline as such", async () => {
  const user = userEvent.setup();
  fake.runs.goOn.mockRejectedValue(Object.assign(new Error("ended"), { code: "CONFLICT" }));
  const update = mount(waiting);
  await user.click(screen.getByRole("button", { name: "Go on now" }));
  expect((await screen.findByRole("alert")).textContent).toBe("This wait just ended, so nothing changed.");
  update({ ...waiting, wait: undefined, waitOver: true } as Step);
  expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe("The wait is over. The agent is going on.");
  expect(screen.getByText("The wait is over. Waiting in the queue for a place to go on.")).toBeTruthy();
  cleanup();
  const again = mount(waiting);
  again({ ...waiting, wait: undefined, waitOver: "timedOut" } as Step);
  expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe("The deadline passed. The agent is going on.");
});

test("Change deadline refuses a time out of its limits in words, and saves one within them", async () => {
  const user = userEvent.setup();
  fake.runs.changeDeadline.mockResolvedValue(undefined);
  mount(waiting);
  await user.click(screen.getByRole("button", { name: "Change deadline" }));
  const dialog = screen.getByRole("dialog", { name: "Change deadline" });
  const field = within(dialog).getByLabelText("New deadline");
  expect(within(dialog).getByText(/^Between now and .+\.$/)).toBeTruthy();
  await user.clear(field);
  await user.type(field, "2020-01-01T09:00");
  await user.click(within(dialog).getByRole("button", { name: "Save deadline" }));
  expect(within(dialog).getByRole("alert").textContent).toMatch(/^Pick a time between now and .+\.$/);
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(fake.runs.changeDeadline).not.toHaveBeenCalled();
  const later = new Date(Date.now() + 26 * HOUR);
  await user.clear(field);
  await user.type(field, new Date(later.getTime() - later.getTimezoneOffset() * 60_000).toISOString().slice(0, 16));
  await user.click(within(dialog).getByRole("button", { name: "Save deadline" }));
  expect(fake.runs.changeDeadline.mock.calls[0]![0]).toMatchObject({ runId: "run_1", waitId: "wait_1" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("a chat's card says a message ends the wait; someone who may not stop it gets the line and no buttons", () => {
  mount(waiting, false, true);
  expect(screen.getByText("Send a message to end the wait.")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

test("a new wait closes a dialog opened on the last one and drops what was said of it", async () => {
  const user = userEvent.setup();
  fake.runs.goOn.mockRejectedValue(new Error("down"));
  const update = mount(waiting);
  await user.click(screen.getByRole("button", { name: "Go on now" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Couldn’t end the wait. Try again.");
  await user.click(screen.getByRole("button", { name: "Change deadline" }));
  expect(screen.getByRole("dialog")).toBeTruthy();
  update({ ...waiting, wait: { id: "wait_2", until, made } } as Step);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a slow Go on now that succeeds once the next wait shows labels nothing of that one, nor announces its end as the reader's", async () => {
  const user = userEvent.setup();
  let done!: () => void;
  fake.runs.goOn.mockReturnValue(new Promise<void>((resolve) => (done = () => resolve(undefined))) as never);
  const update = mount(waiting);
  await user.click(screen.getByRole("button", { name: "Go on now" }));
  // Met meanwhile, and its agent waits again.
  update({ ...waiting, wait: undefined, waitOver: true } as Step);
  const next = { ...waiting, wait: { id: "wait_2", until, made } } as Step;
  update(next);
  done();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(screen.queryByText("You ended the wait. The agent was told.")).toBeNull();
  update({ ...next, wait: undefined, waitOver: true } as Step);
  expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe("The wait is over. The agent is going on.");
  expect(screen.queryByText("You ended the wait. The agent was told.")).toBeNull();
});

test("a Go on now whose wait is gone before its answer still takes the focus to the line and tells the reader they ended it", async () => {
  const user = userEvent.setup();
  let done!: () => void;
  fake.runs.goOn.mockReturnValue(new Promise<void>((resolve) => (done = () => resolve(undefined))) as never);
  const update = mount(waiting);
  await user.click(screen.getByRole("button", { name: "Go on now" }));
  // The live update comes first: the buttons go, and nothing is announced yet.
  update({ ...waiting, wait: undefined, waitOver: true } as Step);
  expect(screen.queryByRole("button", { name: "Go on now" })).toBeNull();
  expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe("");
  done();
  const said = await screen.findByText("You ended the wait. The agent was told.");
  // The focus moves in an effect after the line shows: wait for it rather than for the text alone.
  await waitFor(() => expect(said.parentElement).toBe(document.activeElement));
  expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe("You ended the wait.");
});

test("Change deadline: only a refused time marks the field; another failure says the request failed and leaves the field as it is", async () => {
  const user = userEvent.setup();
  fake.runs.changeDeadline.mockRejectedValueOnce(Object.assign(new Error("down"), { code: "INTERNAL_SERVER_ERROR" }));
  fake.runs.changeDeadline.mockRejectedValueOnce(Object.assign(new Error("bad"), { code: "BAD_REQUEST" }));
  mount(waiting);
  await user.click(screen.getByRole("button", { name: "Change deadline" }));
  const dialog = screen.getByRole("dialog", { name: "Change deadline" });
  const field = within(dialog).getByLabelText("New deadline");
  const value = (field as HTMLInputElement).value;
  await user.click(within(dialog).getByRole("button", { name: "Save deadline" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("Couldn’t save the deadline. Try again.");
  expect(field.getAttribute("aria-invalid")).toBeNull();
  expect((field as HTMLInputElement).value).toBe(value);
  await user.click(within(dialog).getByRole("button", { name: "Save deadline" }));
  expect((await within(dialog).findByRole("alert")).textContent).toMatch(/^Pick a time between now and .+\.$/);
  expect(field.getAttribute("aria-invalid")).toBe("true");
});

test("once the wait is gone, a failure to retry is no longer said; what became of it still is", async () => {
  const user = userEvent.setup();
  fake.runs.goOn.mockRejectedValueOnce(new Error("down"));
  const update = mount(waiting);
  await user.click(screen.getByRole("button", { name: "Go on now" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Couldn’t end the wait. Try again.");
  update({ ...waiting, wait: undefined, waitOver: true } as Step);
  expect(screen.queryByRole("alert")).toBeNull();
  cleanup();
  fake.runs.goOn.mockRejectedValueOnce(Object.assign(new Error("ended"), { code: "CONFLICT" }));
  const again = mount(waiting);
  await user.click(screen.getByRole("button", { name: "Go on now" }));
  await screen.findByRole("alert");
  again({ ...waiting, wait: undefined, waitOver: true } as Step);
  expect(screen.getByRole("alert").textContent).toBe("This wait just ended, so nothing changed.");
});
