// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createQueryClient } from "../../lib/query-client.ts";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { PushDefaultBranch } = await import("./PushDefaultBranch.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("the switch starts as the server says, saves each change at once, and says a refusal", async () => {
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={createQueryClient()}>
      <PushDefaultBranch agentId="agent_1" on={false} />
    </QueryClientProvider>,
  );
  const toggle = screen.getByRole<HTMLInputElement>("switch", { name: "Can push to the default branch" });
  expect(toggle.checked).toBe(false);
  fake.agents.setPushDefaultBranch.mockRejectedValue(new Error("down"));
  await user.click(toggle);
  expect(fake.agents.setPushDefaultBranch.mock.calls[0]![0]).toEqual({ agentId: "agent_1", on: true });
  expect((await screen.findByRole("alert")).textContent).toBeTruthy();
  expect(toggle.checked).toBe(false);
});
