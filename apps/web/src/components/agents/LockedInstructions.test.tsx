// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import "../../test/jsdom-shims.ts";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { LockedInstructions } = await import("./AgentTemplate.tsx");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const show = () =>
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <LockedInstructions plugin="law-firm" text={"Sort the mail.\n".repeat(12)} />
    </I18nextProvider>,
  );

test("instructions longer than their five lines fold, Show all unfolds them and Show less folds them again", async () => {
  // Taller than the box it is clipped to: some of it is hidden.
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
  show();
  const all = screen.getByRole("button", { name: "Show all" });
  expect(all.getAttribute("aria-expanded")).toBe("false");
  await userEvent.click(all);
  const less = screen.getByRole("button", { name: "Show less" });
  expect(less.getAttribute("aria-expanded")).toBe("true");
  await userEvent.click(less);
  expect(screen.getByRole("button", { name: "Show all" })).toBeTruthy();
});

test("instructions that fit show whole, with no toggle", () => {
  show();
  expect(screen.queryByRole("button")).toBeNull();
});
