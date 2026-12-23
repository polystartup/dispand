// @vitest-environment jsdom
import { type AnyRoute, createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

// The chat stands in for a button that picks another agent: only the route's navigation is under test.
vi.mock("../components/assistant/AssistantChat.tsx", () => ({
  AssistantChat: ({ onTarget }: { onTarget: (agent: string, trigger?: string) => void }) => (
    <button type="button" onClick={() => onTarget("agt_b")}>
      Pick
    </button>
  ),
}));
// A ready-made setup's link needs the chat sessions: none here.
vi.mock("../lib/ready-made.ts", () => ({ useReadyMadeLink: () => {} }));
const { Route: Assistant } = await import("./_app.assistant.tsx");
afterEach(cleanup);

async function open(url: string) {
  const root = createRootRoute();
  // A pathless `_app` above it, so its id is the generated tree's `/_app/assistant`, which its search reads from.
  const app = createRoute({ getParentRoute: () => root, id: "_app" });
  const route = createRoute({
    getParentRoute: () => app,
    path: "assistant",
    component: Assistant.options.component,
    validateSearch: Assistant.options.validateSearch,
  }) as unknown as AnyRoute;
  const router = createRouter({ routeTree: root.addChildren([app.addChildren([route])]), history: createMemoryHistory({ initialEntries: [url] }) });
  await act(async () => {
    render(<RouterProvider router={router} />);
  });
  return router;
}

test("picking an agent keeps a new conversation new, and leaves an open one for that agent's latest", async () => {
  const router = await open("/assistant?run=new&agent=agt_a");
  await userEvent.click(await screen.findByRole("button", { name: "Pick" }));
  expect(router.state.location.search).toEqual({ agent: "agt_b", run: "new" });

  cleanup();
  const other = await open("/assistant?run=run_1&agent=agt_a");
  await userEvent.click(await screen.findByRole("button", { name: "Pick" }));
  expect(other.state.location.search).toEqual({ agent: "agt_b" });
});
