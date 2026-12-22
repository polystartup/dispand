// @vitest-environment jsdom
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, render, renderHook, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { useDraftParam } from "./draft-param.ts";

function Shown() {
  return <p>draft: {useDraftParam() ?? "none"}</p>;
}

test("the draft asked in the address follows each navigation, and is none without a router", async () => {
  expect(renderHook(() => useDraftParam()).result.current).toBeUndefined();
  const history = createMemoryHistory({ initialEntries: ["/?run=r1"] });
  const router = createRouter({ routeTree: createRootRoute({ component: Shown }), history });
  render(<RouterProvider router={router} />);
  expect(await screen.findByText("draft: none")).toBeTruthy();
  await act(() => router.navigate({ to: "/", search: { run: "r1", draft: "dlv_1" } as never }));
  expect(await screen.findByText("draft: dlv_1")).toBeTruthy();
});
