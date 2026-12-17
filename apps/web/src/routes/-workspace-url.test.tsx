// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { act, cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { useState } from "react";
import { WorkspaceScope } from "../lib/workspace.tsx";
import { setWorkspace, workspaceHeaders } from "../lib/api.ts";
import { saveLastWorkspace } from "../lib/auth-call.ts";
import { renderWorkspaceRouter, workspaceA, workspaceB } from "../test/workspace-router.tsx";

vi.mock("../lib/auth-call.ts", () => ({ saveLastWorkspace: vi.fn(async () => null) }));

afterEach(() => {
  cleanup();
  setWorkspace(null);
  vi.clearAllMocks();
});

const both = [workspaceA, workspaceB];

test("workspace URL › ?w survives navigation", async () => {
  const router = await renderWorkspaceRouter(both, "/?w=ws_b", () => <Link to="/help">Help</Link>);
  await userEvent.setup().click(screen.getByRole("link", { name: "Help" }));
  await act(() => router.load());
  expect(router.state.location.pathname).toBe("/help");
  expect(router.state.location.search).toEqual({ w: "ws_b" });
  expect(workspaceHeaders()).toEqual({ "dispand-organization": "org_b", "dispand-workspace": "ws_b" });
});

test("workspace URL › a tab without ?w is pinned to the workspace the person last worked in, and one with a stale ?w too", async () => {
  const router = await renderWorkspaceRouter(both, "/help", () => <p>Page</p>, "ws_b");
  await screen.findByText("Page");
  expect(router.state.location).toMatchObject({ pathname: "/help", search: { w: "ws_b" } });
  await act(() => router.navigate({ to: "/", search: { w: "ws_gone" } }));
  await screen.findByText("Page");
  expect(router.state.location.search).toEqual({ w: "ws_b" });
  expect(saveLastWorkspace).not.toHaveBeenCalled();
});

test("workspace URL › a last workspace the person can't open any more falls back to their first", async () => {
  const router = await renderWorkspaceRouter(both, "/", () => <p>Page</p>, "ws_gone");
  await screen.findByText("Page");
  expect(router.state.location.search).toEqual({ w: "ws_a" });
});

test("workspace URL › a link that names a workspace wins over the last one, and becomes the last one", async () => {
  vi.mocked(saveLastWorkspace).mockRejectedValueOnce(new Error("offline"));
  const router = await renderWorkspaceRouter(both, "/?w=ws_a", () => <p>Page</p>, "ws_b");
  await screen.findByText("Page");
  expect(router.state.location.search).toEqual({ w: "ws_a" });
  expect(vi.mocked(saveLastWorkspace).mock.calls).toEqual([["ws_a"]]);
  await act(() => router.navigate({ to: "/", search: { w: "ws_b" } }));
  await screen.findByText("Page");
  await act(() => router.navigate({ to: "/", search: { w: "ws_a" } }));
  expect(vi.mocked(saveLastWorkspace).mock.calls).toEqual([["ws_a"], ["ws_a"]]);
});

test("workspace URL › a tab that loads behind another saves nothing until the person comes to it, and again each time they come back", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const show = (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  };
  try {
    await renderWorkspaceRouter(both, "/?w=ws_a", () => <p>Page</p>, "ws_b");
    await screen.findByText("Page");
    expect(saveLastWorkspace).not.toHaveBeenCalled();
    show("visible");
    expect(vi.mocked(saveLastWorkspace).mock.calls).toEqual([["ws_a"]]);
    show("hidden");
    show("visible");
    expect(vi.mocked(saveLastWorkspace).mock.calls).toEqual([["ws_a"], ["ws_a"]]);
  } finally {
    visibility.mockRestore();
  }
});

test("workspace URL › one workspace sends its headers and leaves the URL as it is", async () => {
  const router = await renderWorkspaceRouter([workspaceA], "/", () => <p>Page</p>);
  await screen.findByText("Page");
  expect(router.state.location.search).toEqual({});
  expect(saveLastWorkspace).not.toHaveBeenCalled();
  expect(workspaceHeaders()).toEqual({ "dispand-organization": "org_a", "dispand-workspace": "ws_a" });
});

test("workspace URL › switching with A's queries cached shows none of A's data under B, and Back to A shows none of B's", async () => {
  // Each answer waits until the test lets it through, and says which workspace's headers it was asked with.
  const asked: { workspace: string | undefined; answer: () => void }[] = [];
  function Page() {
    const data = useQuery({
      queryKey: ["data"],
      queryFn: () => {
        const workspace = workspaceHeaders()["dispand-workspace"];
        return new Promise<string>((resolve) => asked.push({ workspace, answer: () => resolve(`Data of ${workspace}`) }));
      },
    });
    return <p>{data.data ?? "Loading"}</p>;
  }
  const answerLast = () => act(async () => asked.at(-1)!.answer());

  const router = await renderWorkspaceRouter(both, "/?w=ws_a", Page);
  await answerLast();
  expect(await screen.findByText("Data of ws_a")).toBeTruthy();

  await act(() => router.navigate({ to: "/", search: { w: "ws_b" } }));
  expect(screen.queryByText("Data of ws_a")).toBeNull();
  expect(screen.getByText("Loading")).toBeTruthy();
  expect(asked.at(-1)!.workspace).toBe("ws_b");
  await answerLast();
  expect(await screen.findByText("Data of ws_b")).toBeTruthy();

  await act(async () => router.history.back());
  await screen.findByText("Loading");
  expect(router.state.location.search).toEqual({ w: "ws_a" });
  expect(screen.queryByText("Data of ws_b")).toBeNull();
  expect(asked.at(-1)!.workspace).toBe("ws_a");
  await answerLast();
  expect(await screen.findByText("Data of ws_a")).toBeTruthy();
  expect(asked.map((x) => x.workspace)).toEqual(["ws_a", "ws_b", "ws_a"]);
});

test("workspace queries › a query the server refused isn't asked again, and one that failed on the server or the network is", async () => {
  const refused = vi.fn(() => Promise.reject(new ORPCError("FORBIDDEN")));
  const failed = vi.fn(() => Promise.reject(new ORPCError("BAD_GATEWAY")));
  const offline = vi.fn(() => Promise.reject(new TypeError("Failed to fetch")));
  function Page() {
    // No wait between tries: whether a query is asked again is tested, not when.
    const forbidden = useQuery({ queryKey: ["forbidden"], queryFn: refused, retryDelay: 0 });
    const broken = useQuery({ queryKey: ["broken"], queryFn: failed, retryDelay: 0 });
    const unreachable = useQuery({ queryKey: ["unreachable"], queryFn: offline, retryDelay: 0 });
    return <p>{[forbidden, broken, unreachable].map((query) => query.status).join(" ")}</p>;
  }
  await renderWorkspaceRouter([workspaceA], "/", Page);
  await screen.findByText("error error error");
  expect(refused).toHaveBeenCalledTimes(1);
  expect(failed).toHaveBeenCalledTimes(4);
  expect(offline).toHaveBeenCalledTimes(4);
});

test("an account change in the same workspace clears private workspace queries immediately", async () => {
  function Preview({ person }: { person: string }) {
    const { data } = useQuery({
      queryKey: ["conversations"],
      queryFn: () => (person === "first" ? Promise.resolve("Private title") : new Promise<string>(() => {})),
    });
    return <p>{data ?? "Loading"}</p>;
  }
  function Page() {
    const [person, setPerson] = useState("first");
    return (
      <>
        <button onClick={() => setPerson("second")}>Change account</button>
        <WorkspaceScope viewerId={person} workspaces={[workspaceA]} w={workspaceA.workspaceId}>
          <Preview person={person} />
        </WorkspaceScope>
      </>
    );
  }
  await renderWorkspaceRouter([workspaceA], "/", Page);
  expect(await screen.findByText("Private title")).toBeTruthy();
  await userEvent.setup().click(screen.getByRole("button", { name: "Change account" }));
  expect(screen.queryByText("Private title")).toBeNull();
  expect(screen.getByText("Loading")).toBeTruthy();
});
