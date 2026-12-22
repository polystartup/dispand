// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { expect, test } from "vitest";
import { StemMark } from "./StemMark.tsx";

test("Stem in a live conversation has its own gradients and clip after another copy leaves", () => {
  const view = (show: boolean) => (
    <>
      {show && <StemMark state="thinking" size={80} />}
      <StemMark state="thinking" />
    </>
  );
  const { container, rerender } = render(view(true));
  const ids = [...container.querySelectorAll("[id]")].map((node) => node.id);
  expect(new Set(ids).size).toBe(ids.length);
  rerender(view(false));
  const mark = container.querySelector("svg")!;
  expect(mark.getAttribute("width")).toBe("20");
  expect(mark.getAttribute("aria-hidden")).toBe("true");
  for (const element of mark.querySelectorAll("[fill^='url'],[clip-path]")) {
    const url = element.getAttribute("clip-path") ?? element.getAttribute("fill")!;
    expect(mark.contains(document.getElementById(url.slice(5, -1)))).toBe(true);
  }
  expect(mark.querySelector("clipPath")).toBeTruthy();
});
