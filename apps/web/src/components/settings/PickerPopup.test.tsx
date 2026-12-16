// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ModelEffortPicker } from "./HarnessModelPicker.tsx";
import { PickerField } from "./PickerPopup.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("the closed picker renders on the server, which has no screen to ask", () => {
  expect(
    renderToString(
      <PickerField label="Default model" value="Sonnet" className="w-80">
        {() => null}
      </PickerField>,
    ),
  ).toContain("Sonnet");
});

test("on a phone a single list opens straight away, with a saved model the list no longer offers still ticked", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
  const onModelChange = vi.fn();
  render(
    <PickerField label="Default model" value="retired" className="w-80">
      {(oneColumn) => (
        <ModelEffortPicker
          oneColumn={oneColumn}
          models={[{ id: "new", label: "New" }]}
          model="retired"
          effort={null}
          showEffort={false}
          onModelChange={onModelChange}
          onEffortChange={() => {}}
        />
      )}
    </PickerField>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Default model retired" }));
  const sheet = screen.getByRole("dialog", { name: "Default model" });
  expect(within(sheet).getByRole("button", { name: "retired" }).getAttribute("aria-pressed")).toBe("true");
  expect(within(sheet).queryByRole("button", { name: "Back" })).toBeNull();
  await user.click(within(sheet).getByRole("button", { name: "New" }));
  expect(onModelChange).toHaveBeenCalledWith("new", null);
});
