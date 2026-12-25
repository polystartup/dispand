// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

const navigate = vi.fn(async () => undefined);
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
const { forgetHandover, noteHandover, useHandover } = await import("./handover-notice.ts");
const { useSessionChange } = await import("./sign-out-signal.ts");
const { announceSessionChange } = await import("./sign-out-channel.ts");

afterEach(() => {
  cleanup();
  forgetHandover();
  vi.resetAllMocks();
});

function Tab() {
  const replaced = useSessionChange();
  const handover = useHandover();
  return replaced ? null : <p>{handover ?? "no handover"}</p>;
}

test("a sign-out announced by another tab leaves for the sign-in page and forgets every answer and notice", async () => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(["workspace", "contacts"], [{ owner: { name: "Sam" } }]);
  noteHandover("Sam");
  const view = render(
    <QueryClientProvider client={queryClient}>
      <Tab />
    </QueryClientProvider>,
  );
  expect(view.getByText("Sam")).toBeTruthy();
  announceSessionChange("signed-out");
  await vi.waitFor(() => expect(queryClient.getQueryCache().getAll()).toEqual([]));
  expect(navigate).toHaveBeenCalledWith({ to: "/login", search: { w: undefined }, ignoreBlocker: true });
  expect(await view.findByText("no handover")).toBeTruthy();
});

test("a sign-in announced by another tab hides the old viewer and verifies the new cookie", async () => {
  const client = new QueryClient();
  client.setQueryData(["conversations"], ["Private title"]);
  noteHandover("First viewer");
  const view = render(
    <QueryClientProvider client={client}>
      <Tab />
    </QueryClientProvider>,
  );
  announceSessionChange("signed-in");
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/login", reloadDocument: true, replace: true, ignoreBlocker: true }));
  expect(client.getQueryCache().getAll()).toEqual([]);
  expect(view.queryByText("First viewer")).toBeNull();
});
