// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import "../../test/jsdom-shims.ts";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const list = (open: boolean) => (
  <>
    <main>
      <button type="button">Outside</button>
      <div role="status" aria-live="polite" />
    </main>
    <Select open={open}>
      <SelectTrigger aria-label="Tool">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="a">Alpha</SelectItem>
      </SelectContent>
    </Select>
  </>
);

test("an open list makes the page inert, not only hidden, and gives it back when it closes", () => {
  const { rerender } = render(list(false));
  expect(document.querySelector("[inert]")).toBeNull();
  rerender(list(true));
  expect(screen.getByRole("option", { name: "Alpha" })).toBeTruthy();
  expect(screen.getByText("Outside").closest("[inert]")).toBeTruthy();
  // A save status inside the page keeps announcing.
  expect(screen.getByRole("status").closest("[inert]")).toBeNull();
  expect(screen.getByRole("listbox").closest("[inert]")).toBeNull();
  rerender(list(false));
  expect(document.querySelector("[inert]")).toBeNull();
  // Radix's own aria-hidden is gone too: the page is there for assistive technology again.
  expect(screen.getByRole("button", { name: "Outside" })).toBeTruthy();
});

test("a closing list already gives the page back, though it stays mounted for its exit animation", async () => {
  // jsdom has no animations: this one keeps the list mounted until an `animationend` that never comes.
  const style = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
    const computed = style(element, pseudo);
    // Radix keeps the style object it read when the list opened: the name is decided when it is asked for.
    return element.getAttribute("data-slot") === "select-content"
      ? new Proxy(computed, {
          get: (target, key) => (key === "animationName" && element.getAttribute("data-state") === "closed" ? "exit" : Reflect.get(target, key)),
        })
      : computed;
  });
  const { rerender } = render(list(true));
  expect(screen.getByText("Outside").closest("[inert]")).toBeTruthy();
  rerender(list(false));
  expect(screen.getByRole("listbox", { hidden: true })).toBeTruthy();
  await waitFor(() => expect(document.querySelector("[inert]")).toBeNull());
});

test("the trigger takes the focus back when the list closes, unless the person has moved to another field by then", async () => {
  const withField = (open: boolean) => (
    <>
      <input aria-label="Next field" />
      {list(open)}
    </>
  );
  const { rerender } = render(withField(true));
  rerender(withField(false));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Tool" })));

  rerender(withField(true));
  rerender(withField(false));
  screen.getByRole("textbox", { name: "Next field" }).focus();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Next field" }));
});
