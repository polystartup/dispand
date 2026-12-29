// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createQueryClient } from "../../lib/query-client.ts";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: "manager", permissions: permissionsAt("manager") },
  }),
}));
const { CanWait } = await import("./CanWait.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function mount(canWait: boolean) {
  const client = createQueryClient();
  const tree = (value: boolean) => (
    <QueryClientProvider client={client}>
      <CanWait agentId="agent_1" canWait={value} />
    </QueryClientProvider>
  );
  const { rerender } = render(tree(canWait));
  return (value: boolean) => rerender(tree(value));
}

const toggle = () => screen.getByRole<HTMLInputElement>("switch", { name: "Can wait before going on" });

test("the switch shows the server's value as it changes, the change on its way meanwhile, and the server's again after a refusal", async () => {
  const user = userEvent.setup();
  const update = mount(true);
  expect(toggle().checked).toBe(true);
  // Read again with another value (a colleague turned it off): shown.
  update(false);
  expect(toggle().checked).toBe(false);
  let refuse!: (err: Error) => void;
  fake.agents.setCanWait.mockReturnValue(new Promise((_, reject) => (refuse = reject)));
  await user.click(toggle());
  expect(fake.agents.setCanWait.mock.calls[0]![0]).toEqual({ agentId: "agent_1", on: true });
  expect(toggle().checked).toBe(true);
  refuse(new Error("down"));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(toggle().checked).toBe(false);
});
