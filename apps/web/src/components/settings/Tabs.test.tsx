// @vitest-environment jsdom
import { Tabs as TabsPrimitive } from "radix-ui";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { StateTabs } from "./Tabs.tsx";

const KEYS = ["settings", "triggers", "jobs", "memory"] as const;
type Key = (typeof KEYS)[number];
const animate = vi.fn();
let row = (_index: number) => 0;

beforeEach(() => {
  // jsdom has no layout: each tab is 100px wide, 110px after the one before it, on the row `row` gives it.
  const index = (el: HTMLElement) => [...el.parentElement!.children].indexOf(el);
  vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) {
    return index(this) * 110;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
    return row(index(this)) * 50;
  });
  Element.prototype.animate = animate;
  window.matchMedia = (() => ({ matches: false })) as never;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  animate.mockReset();
  row = () => 0;
  delete (Element.prototype as Partial<Element>).animate;
});

function Page() {
  const [selected, setSelected] = useState<Key>("triggers");
  return (
    <I18nextProvider i18n={createI18n("en")}>
      <StateTabs label="Agent" tabs={KEYS.map((key) => [key, key] as const)} selected={selected} onSelect={setSelected}>
        {KEYS.map((key) => (
          <TabsPrimitive.Content key={key} value={key}>
            {key} panel
          </TabsPrimitive.Content>
        ))}
      </StateTabs>
    </I18nextProvider>
  );
}

const select = (name: Key) => fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0 });

test("the background moves to a neighbour from the tab left, under every tab's text; the tab is selected at once", () => {
  render(<Page />);
  // Nothing moves as the page loads.
  expect(animate).not.toHaveBeenCalled();
  select("jobs");
  expect(screen.getByRole("tab", { name: "jobs" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByText("jobs panel")).toBeTruthy();
  expect(animate).toHaveBeenCalledOnce();
  expect(animate.mock.contexts[0]).toBe(screen.getByRole("tab", { name: "jobs" }));
  // From Triggers, 110px to its left, to Jobs.
  expect(animate.mock.calls[0]).toEqual([
    { left: ["-110px", "0px"], right: ["110px", "0px"] },
    { pseudoElement: "::before", duration: 190, easing: "cubic-bezier(.16,1,.3,1)" },
  ]);
  expect(screen.getByRole("tab", { name: "jobs" }).className).toMatch(/relative .*before:-z-10/);
  expect(screen.getByRole("tablist").className).toContain("isolate");
});

test("it fades in after a jump past a neighbour, or to a neighbour wrapped onto the next row", () => {
  render(<Page />);
  select("memory");
  expect(animate.mock.calls[0]).toEqual([{ opacity: [0, 1] }, { pseudoElement: "::before", duration: 140, easing: "ease-out" }]);
  // Memory wraps onto a second row: back to Jobs, its neighbour, it fades.
  row = (index) => (index >= 3 ? 1 : 0);
  select("jobs");
  expect(animate.mock.calls[1]![0]).toEqual({ opacity: [0, 1] });
  // Back on one row, it moves again, the other way.
  select("triggers");
  expect(animate.mock.calls[2]![0]).toEqual({ left: ["110px", "0px"], right: ["-110px", "0px"] });
});

test("with reduced motion, or no animation in the browser, the background is simply on the new tab", () => {
  window.matchMedia = ((query: string) => ({ matches: query.includes("reduce"), addEventListener: () => {}, removeEventListener: () => {} })) as never;
  render(<Page />);
  select("jobs");
  expect(animate).not.toHaveBeenCalled();
  expect(screen.getByRole("tab", { name: "jobs" }).className).toContain("before:bg-primary");
  window.matchMedia = (() => ({ matches: false })) as never;
  delete (Element.prototype as Partial<Element>).animate;
  select("memory");
  expect(screen.getByRole("tab", { name: "memory" }).getAttribute("aria-selected")).toBe("true");
});
