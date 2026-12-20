// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { chooseTheme } from "./theme.ts";

const root = document.documentElement;
afterEach(() => {
  delete root.dataset.theme;
  delete (document as Partial<Document>).startViewTransition;
  window.matchMedia = (() => ({ matches: false })) as never;
  localStorage.clear();
});

function transitions() {
  const seen: { fading: boolean; themeBefore?: string }[] = [];
  let finish!: () => void;
  document.startViewTransition = vi.fn((update: () => void) => {
    seen.push({ fading: "themeFade" in root.dataset, themeBefore: root.dataset.theme });
    update();
    return { ready: Promise.resolve(), finished: new Promise<void>((resolve) => (finish = resolve)), updateCallbackDone: Promise.resolve() };
  }) as never;
  return { seen, finish: () => finish() };
}

test("a theme chosen crossfades in place, then leaves no trace", async () => {
  window.matchMedia = (() => ({ matches: false })) as never;
  const { seen, finish } = transitions();
  chooseTheme("dark");
  expect(seen).toEqual([{ fading: true, themeBefore: undefined }]);
  expect(root.dataset.theme).toBe("dark");
  expect(localStorage.getItem("dispand-theme")).toBe("dark");
  finish();
  await vi.waitFor(() => expect("themeFade" in root.dataset).toBe(false));
});

test("with reduced motion, or without view transitions, the theme changes at once", () => {
  window.matchMedia = ((query: string) => ({ matches: query.includes("reduce") })) as never;
  const { seen } = transitions();
  chooseTheme("dark");
  expect(seen).toEqual([]);
  expect(root.dataset.theme).toBe("dark");
  delete (document as Partial<Document>).startViewTransition;
  window.matchMedia = (() => ({ matches: false })) as never;
  chooseTheme("light");
  expect(root.dataset.theme).toBe("light");
  expect("themeFade" in root.dataset).toBe(false);
});
