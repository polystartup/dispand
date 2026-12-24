// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "../../test/jsdom-shims.ts";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { agentDetail, toolEntry, toolRow } = await import("../../test/fixtures.ts");
const { TriggerSignIn } = await import("./TriggerSignIn.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function mount(mine: unknown, owner: { name: string; you: boolean } | null | undefined, props: { pollToolId?: string; held?: boolean } = {}) {
  fake.agents.get.mockResolvedValue(agentDetail({ tools: props.held === false ? [] : [toolEntry()] }));
  fake.tools.list.mockResolvedValue([toolRow({ auth: "oauth", signInMode: "each", mine } as never)]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TriggerSignIn agentId="agent_1" {...(props.pollToolId ? { pollToolId: props.pollToolId } : {})} {...(owner !== undefined ? { owner } : {})} />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

test("the owner whose account serves the trigger reads that", async () => {
  mount({ status: "connected", forTriggers: true }, { name: "Ana", you: true });
  expect((await screen.findByRole("status")).textContent).toBe("Uses your own Mail account.");
  expect(screen.queryByRole("checkbox")).toBeNull();
});

test("the owner without the tick gets it inline, its line as the checkbox's description, and ticking saves", async () => {
  fake.tools.setForTriggers.mockResolvedValue(toolRow());
  const user = mount({ status: "connected", forTriggers: false }, { name: "Ana", you: true });
  const box = await screen.findByRole("checkbox", { name: /Use it for the triggers I own/ });
  const line = "This trigger can't use your Mail account: you haven't allowed it for the triggers you own.";
  expect(document.getElementById(box.getAttribute("aria-describedby")!.split(" ")[0]!)!.textContent).toBe(line);
  await user.click(box);
  await waitFor(() => expect(fake.tools.setForTriggers).toHaveBeenCalled());
  expect(fake.tools.setForTriggers.mock.calls[0]![0]).toEqual({ id: "tool_mail", on: true });
});

test("the owner not connected is told so and can connect", async () => {
  const user = mount(null, undefined);
  expect((await screen.findByRole("status")).textContent).toBe("This trigger can't use your Mail account: it isn't connected.");
  fake.tools.authorize.mockResolvedValue({ url: "about:blank" } as never);
  await user.click(screen.getByRole("button", { name: "Connect my account" }));
  await waitFor(() => expect(fake.tools.authorize).toHaveBeenCalled());
});

test("someone else reads whose account it is, with no tick and nothing of the owner's connection", async () => {
  mount({ status: "connected", forTriggers: false }, { name: "Ana", you: false });
  expect(await screen.findByText("Mail calls of this trigger use Ana's own account, once they allow it.")).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
});

test("a trigger whose owner left says so", async () => {
  mount(null, null);
  expect(await screen.findByText("Mail calls of this trigger use its owner's own account; it has no owner now.")).toBeTruthy();
});

test("a poll on an each tool its agent holds no other way still shows the line; a tool nobody holds shows nothing", async () => {
  mount({ status: "connected", forTriggers: true }, { name: "Ana", you: true }, { held: false, pollToolId: "tool_mail" });
  expect(await screen.findByText("Uses your own Mail account.")).toBeTruthy();
  cleanup();
  mount({ status: "connected", forTriggers: true }, { name: "Ana", you: true }, { held: false });
  await waitFor(() => expect(fake.tools.list).toHaveBeenCalled());
  expect(screen.queryByText("Uses your own Mail account.")).toBeNull();
});
