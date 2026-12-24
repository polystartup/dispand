import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { act } from "@testing-library/react";
import { expect } from "vitest";

/** Reads what is on screen again, once its procedure was made to fail, and waits until the page has heard of it. */
export async function failedRead(client: QueryClient, queryKey: QueryKey) {
  await act(async () => {
    await client.refetchQueries({ queryKey, type: "active" });
    // The cache tells its observers in a later task.
    await new Promise((resolve) => setTimeout(resolve));
  });
  expect(
    client
      .getQueryCache()
      .findAll({ queryKey, type: "active" })
      .map((q) => q.state.status),
  ).toEqual(["error"]);
}
