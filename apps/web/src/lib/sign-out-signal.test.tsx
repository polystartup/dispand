// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

const navigate = vi.fn(async () => undefined);
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
const { forgetHandover, noteHandover, useHandover } = await import("./handover-notice.ts");
const { useSignedOutElsewhere } = await import("./sign-out-signal.ts");
const { announceSignOut } = await import("./sign-out-channel.ts");

afterEach(() => {
  cleanup();
  forgetHandover();
  vi.resetAllMocks();
});

function Tab() {
  useSignedOutElsewhere();
  return <p>{useHandover() ?? "no handover"}</p>;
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
  announceSignOut();
  await vi.waitFor(() => expect(queryClient.getQueryCache().getAll()).toEqual([]));
  expect(navigate).toHaveBeenCalledWith({ to: "/login" });
  expect(await view.findByText("no handover")).toBeTruthy();
});
