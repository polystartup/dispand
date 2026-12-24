// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import "../../test/jsdom-shims.ts";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { WebhookTriggerPanel } = await import("./WebhookTriggerPanel.tsx");
const { useEventList } = await import("./WebhookEvents.tsx");

/** The panel with the event list its sheet holds. */
function Panel() {
  return <WebhookTriggerPanel trigger={{ id: "trg_1" }} rateCap={10} onRateCap={() => {}} events={useEventList()} />;
}

afterEach(cleanup);

test("a trigger id the clipboard refuses is selected, and the person is told to copy it by hand", async () => {
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("no"));
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={new QueryClient()}>
        <Panel />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  const copy = screen.getByRole("button", { name: "Copy trigger id" });
  fireEvent.click(copy);
  await waitFor(() => expect(screen.getByText("Trigger id copied")).toBeTruthy());
  fireEvent.click(copy);
  await waitFor(() => expect(screen.getByText("Select the id and copy it.")).toBeTruthy());
  expect(screen.queryByText("Trigger id copied")).toBeNull();
});
