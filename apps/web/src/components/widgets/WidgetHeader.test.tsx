// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { WidgetHeader } = await import("./WidgetHeader.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("a widget that couldn't be renamed or deleted says so", async () => {
  fake.widgets.update.mockRejectedValue(new Error("offline"));
  fake.widgets.delete.mockRejectedValue(new Error("offline"));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WidgetHeader widget={{ id: "w1", title: "Mail" }} editing />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Widget title"), " 2{Enter}");
  expect((await screen.findByRole("alert")).textContent).toBe("Could not rename the widget. Try again.");
  await user.click(screen.getByRole("button", { name: "Delete Mail" }));
  expect(await screen.findByText("Could not delete the widget. Try again.")).toBeTruthy();
});
