// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("./api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
const { useSeenFailure } = await import("./seen-failure.ts");

let visibility: DocumentVisibilityState = "visible";
vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);

const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: new QueryClient() }, children);
const calls = () => fake.runs.acknowledge.mock.calls.map(([input]) => input);

afterEach(() => {
  cleanup();
  fake.runs.acknowledge.mockReset();
  visibility = "visible";
});

test("a failed run shown in a visible tab is acknowledged as seen, once", async () => {
  fake.runs.acknowledge.mockResolvedValue({ acknowledged: true });
  const { rerender } = renderHook(({ id }: { id: string | null }) => useSeenFailure(id), { wrapper, initialProps: { id: "run_1" } });
  rerender({ id: "run_1" });
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  await waitFor(() => expect(calls()).toEqual([{ runId: "run_1", seen: true }]));
});

test("a hidden tab acknowledges nothing until it is shown", async () => {
  fake.runs.acknowledge.mockResolvedValue({ acknowledged: true });
  visibility = "hidden";
  renderHook(() => useSeenFailure("run_1"), { wrapper });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(fake.runs.acknowledge).not.toHaveBeenCalled();
  visibility = "visible";
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  await waitFor(() => expect(calls()).toEqual([{ runId: "run_1", seen: true }]));
});

test("a run that hasn't failed acknowledges nothing", async () => {
  renderHook(() => useSeenFailure(null), { wrapper });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(fake.runs.acknowledge).not.toHaveBeenCalled();
});
