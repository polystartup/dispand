// @vitest-environment jsdom
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

// The chat itself isn't what's under test: only what the address makes of what it opens.
vi.mock("../components/assistant/AssistantChat.tsx", () => ({
  AssistantChat: ({ onOpen }: { onOpen: (run: string, options?: { agent?: string; trigger?: string }) => void }) => (
    <>
      <button onClick={() => onOpen("run_2")}>Same chat</button>
      <button onClick={() => onOpen("run_3", { agent: "agent_b", trigger: "chat_b" })}>Another chat</button>
    </>
  ),
}));
const { Route } = await import("./_app.assistant.tsx");
afterEach(cleanup);

test("the address names the open conversation with its agent and trigger, as a conversation's link does", async () => {
  const user = userEvent.setup();
  const root = createRootRoute();
  const app = createRoute({ getParentRoute: () => root, id: "_app" });
  const chat = Route.update({ id: "/assistant", path: "/assistant", getParentRoute: () => app } as never);
  const router = createRouter({
    routeTree: root.addChildren([app.addChildren([chat as never])]),
    history: createMemoryHistory({ initialEntries: ["/assistant?run=run_1&agent=agent_a&trigger=chat_a"] }),
  });
  render(<RouterProvider router={router as never} />);
  await user.click(await screen.findByRole("button", { name: "Same chat" }));
  await vi.waitFor(() => expect(router.state.location.search).toEqual({ run: "run_2", agent: "agent_a", trigger: "chat_a" }));
  await user.click(screen.getByRole("button", { name: "Another chat" }));
  await vi.waitFor(() => expect(router.state.location.search).toEqual({ run: "run_3", agent: "agent_b", trigger: "chat_b" }));
  expect(router.state.location.pathname).toBe("/assistant");
});
