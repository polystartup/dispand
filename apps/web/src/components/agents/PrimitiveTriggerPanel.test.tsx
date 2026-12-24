// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { PrimitiveTriggerPanel } = await import("./PrimitiveTriggerPanel.tsx");

afterEach(cleanup);

test("a trigger on a table only managers open shows it as such, with no table read behind it", async () => {
  fake.tables.list.mockResolvedValue([]);
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PrimitiveTriggerPanel config={{ tableId: "managers-only", operations: ["created"] }} rateCap={5} events={[]} onChange={() => {}} onRateCap={() => {}} />
    </QueryClientProvider>,
  );
  const select = await screen.findByRole<HTMLSelectElement>("combobox");
  expect(select.selectedOptions[0]?.textContent).toBe("A table only managers can open");
  expect(fake.tables.get).not.toHaveBeenCalled();
});
