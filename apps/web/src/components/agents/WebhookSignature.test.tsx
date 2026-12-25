// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../../test/jsdom-shims.ts";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { WebhookSignature } = await import("./WebhookSignature.tsx");

afterEach(cleanup);

test("WebhookSignature › once the server's value moves after a save, the server's value is shown, a later removal included", async () => {
  fake.triggers.setSignature.mockResolvedValue({ ok: true });
  const client = new QueryClient();
  const at = (preset: "github" | null) => (
    <QueryClientProvider client={client}>
      <WebhookSignature triggerId="trigger_1" preset={preset} />
    </QueryClientProvider>
  );
  const { rerender } = render(at(null));
  const user = userEvent.setup();
  await user.click(screen.getByRole("radio", { name: "GitHub" }));
  await user.type(screen.getByLabelText("Signing secret"), "s3cret");
  await user.click(screen.getByRole("button", { name: "Save secret" }));
  expect(await screen.findByText("Checks GitHub signatures. Signing secret: set.")).toBeTruthy();
  rerender(at("github")); // the list read the saved check
  rerender(at(null)); // someone else removed it
  expect(screen.queryByText("Checks GitHub signatures. Signing secret: set.")).toBeNull();
});
