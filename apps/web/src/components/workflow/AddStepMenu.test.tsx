// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { AddStepMenu, ReadOnlyCanvas } from "./AddStepMenu.tsx";

afterEach(cleanup);

test("picking a step type hands it on and puts the focus back on the + without scrolling to it", async () => {
  const user = userEvent.setup();
  const onPick = vi.fn();
  const onCard = vi.fn();
  render(
    <div onClick={onCard}>
      <AddStepMenu label="Add a step" onPick={onPick} />
    </div>,
  );
  const plus = screen.getByRole("button", { name: "Add a step" });
  const focus = vi.spyOn(plus, "focus");
  await user.click(plus);
  await user.click(await screen.findByRole("menuitem", { name: /For each/ }));
  expect(onPick).toHaveBeenCalledWith("loop");
  await vi.waitFor(() => {
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(plus);
  });
  // The click on the "+" or on the list isn't a click on the card under it.
  expect(onCard).not.toHaveBeenCalled();
});

test("closing the list without a pick leaves the focus to Radix, and a loop's body offers no For each", async () => {
  const user = userEvent.setup();
  render(<AddStepMenu label="Add a step" onPick={vi.fn()} inLoop />);
  const plus = screen.getByRole("button", { name: "Add a step" });
  const focus = vi.spyOn(plus, "focus");
  await user.click(plus);
  expect(screen.queryByRole("menuitem", { name: /For each/ })).toBeNull();
  await user.keyboard("{Escape}");
  await vi.waitFor(() => expect(document.activeElement).toBe(plus));
  expect(focus).not.toHaveBeenCalledWith({ preventScroll: true });
});

test("the list offers every step type, Wait included, in loops too", async () => {
  const user = userEvent.setup();
  render(<AddStepMenu label="Add a step" onPick={vi.fn()} inLoop />);
  await user.click(screen.getByRole("button", { name: "Add a step" }));
  expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent?.trim())).toEqual(["Agent", "Data", "Condition", "Wait"]);
});

test("on a canvas only to read there is no +", () => {
  render(
    <ReadOnlyCanvas.Provider value>
      <AddStepMenu label="Add a step" onPick={vi.fn()} />
    </ReadOnlyCanvas.Provider>,
  );
  expect(screen.queryByRole("button", { name: "Add a step" })).toBeNull();
});
