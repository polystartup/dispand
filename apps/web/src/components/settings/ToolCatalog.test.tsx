// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../../test/jsdom-shims.ts";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { toolRow } = await import("../../test/fixtures.ts");
const { ToolCatalog } = await import("./ToolCatalog.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const entry = (id: string, name: string) =>
  ({
    id,
    name,
    description: `${name} tool`,
    kind: "http",
    url: "https://x.example/mcp",
    settings: [],
    oauth: { scopes: ["https://x.example/a.read"] },
  }) as never;

test.each([
  ["gmail", "Gmail", "Each person, with their own account", "each"],
  ["github", "GitHub", "One account for the whole workspace", "shared"],
])("the Connect card of %s starts on its default and sends the choice", async (id, name, checked, mode) => {
  fake.tools.catalog.mockResolvedValue([entry(id, name)]);
  fake.tools.list.mockResolvedValue([]);
  fake.tools.installFromCatalog.mockResolvedValue({ tool: toolRow() });
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToolCatalog onClose={() => {}} onInstalled={() => {}} onPickRunner={() => {}} />
    </QueryClientProvider>,
  );
  // The mail entries are reached through the Mail card's chooser.
  if (id === "gmail") {
    await user.click(await screen.findByRole("button", { name: /^Mail/ }));
    await user.click(await screen.findByRole("button", { name: /^Google/ }));
  } else await user.click(await screen.findByRole("button", { name: new RegExp(name) }));
  expect((screen.getByRole("radio", { name: new RegExp(checked) }) as HTMLInputElement).checked).toBe(true);
  await user.click(screen.getByRole("button", { name: "Install" }));
  await waitFor(() => expect(fake.tools.installFromCatalog).toHaveBeenCalled());
  expect(fake.tools.installFromCatalog.mock.calls[0]![0]).toMatchObject({ catalogId: id, signInMode: mode });
});
