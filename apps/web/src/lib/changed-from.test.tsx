// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { expect, test } from "vitest";
import { useChangedFrom } from "./changed-from.ts";

test("says nothing for the first value, then what each change came from", () => {
  const { result, rerender } = renderHook(({ value }) => useChangedFrom(value), { initialProps: { value: 2 } });
  expect(result.current).toBeUndefined();
  rerender({ value: 2 });
  expect(result.current).toBeUndefined();
  rerender({ value: 3 });
  expect(result.current).toBe(2);
  rerender({ value: 3 });
  expect(result.current).toBe(2);
  rerender({ value: 1 });
  expect(result.current).toBe(3);
});
