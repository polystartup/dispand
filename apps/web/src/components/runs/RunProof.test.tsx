// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { RunProof } = await import("./RunProof.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const at = "2026-12-28T09:00:00.000Z";

test("Dispand's checks first, passed or not, then the agent's words as its own; nothing without proof", async () => {
  fake.tables.list.mockResolvedValue([{ id: "tbl_1", name: "Reminders" }] as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { rerender } = render(
    <QueryClientProvider client={client}>
      <RunProof
        proof={[
          { kind: "claim", text: "Ran the tests: 12 passed.", at },
          { kind: "wrote", tableId: "tbl_1", passed: true, at },
          { kind: "row", version: null, passed: false, at },
        ]}
      />
    </QueryClientProvider>,
  );
  const block = screen.getByRole("region", { name: "Proof" });
  expect(await within(block).findByText("Added or changed a row in Reminders")).toBeTruthy();
  const items = within(block).getAllByRole("listitem");
  expect(items.map((i) => i.firstChild?.textContent)).toEqual([
    "Added or changed a row in Reminders",
    "The row that started it was deleted",
    "The agent says: Ran the tests: 12 passed.",
  ]);
  expect(within(block).getByText("The agent's own words. Dispand didn't check this.")).toBeTruthy();
  rerender(
    <QueryClientProvider client={client}>
      <RunProof proof={undefined} />
    </QueryClientProvider>,
  );
  expect(screen.queryByRole("region", { name: "Proof" })).toBeNull();
});
