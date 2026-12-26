// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

const navigate = vi.fn(async () => undefined);
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
const { forgetHandover, noteHandover, useHandover } = await import("./handover-notice.ts");
const { useSessionChange } = await import("./sign-out-signal.ts");
const { announceSessionChange, noteProviderSignIn } = await import("./sign-out-channel.ts");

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

test("back signed in from a provider, the page tells the other tabs once, and keeps its own screen", async () => {
  const heard = vi.fn();
  const other = new BroadcastChannel("dispand-sign-out");
  other.onmessage = (event) => heard(event.data);
  const page = () =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Tab />
      </QueryClientProvider>,
    );
  noteProviderSignIn();
  const view = page();
  await vi.waitFor(() => expect(heard).toHaveBeenCalledWith("signed-in"));
  view.unmount();
  const again = page();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(heard).toHaveBeenCalledOnce();
  expect(navigate).not.toHaveBeenCalled();
  expect(again.getByText("no handover")).toBeTruthy();
  other.close();
});

test("a provider sign-in that didn't end is forgotten once a password signs in", async () => {
  noteProviderSignIn();
  announceSessionChange("signed-in");
  const heard = vi.fn();
  const other = new BroadcastChannel("dispand-sign-out");
  other.onmessage = heard;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Tab />
    </QueryClientProvider>,
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(heard).not.toHaveBeenCalled();
  other.close();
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
