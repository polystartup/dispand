// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { RetypeDialog } = await import("./RetypeDialog.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("changing a files field says how many files it deletes, before anything changes", async () => {
  const field = { id: "f_contract", name: "Contract", type: "attachment" as const, choices: [] };
  fake.fields.retype.mockResolvedValue({ converted: 1, cleared: 0, files: 1, field } as never);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RetypeDialog field={field} open onOpenChange={() => {}} onDone={() => {}} />
    </QueryClientProvider>,
  );
  await userEvent.selectOptions(screen.getByLabelText("New type"), "Text");
  expect((await screen.findByRole("status")).textContent).toBe("1 value will be converted. 1 file will be deleted for good.");
  expect(fake.fields.retype.mock.calls.map(([input]) => input)).toEqual([{ id: "f_contract", type: "text", dryRun: true }]);
});
