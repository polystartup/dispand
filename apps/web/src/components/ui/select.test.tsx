// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import "../../test/jsdom-shims.ts";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select.tsx";

afterEach(cleanup);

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
