// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createBuildWatch } from "./build-watch.ts";

const reload = vi.fn();
let watch = createBuildWatch(reload);
beforeEach(() => {
  sessionStorage.clear();
  document.body.innerHTML = "";
  reload.mockClear();
  watch = createBuildWatch(reload);
  watch.own("a");
});
afterEach(() => vi.restoreAllMocks());

test("a response from the build that served the page leaves it alone", () => {
  watch.seen("a");
  watch.atSafeMoment();
  expect(reload).not.toHaveBeenCalled();
  expect(watch.noticed()).toBe(false);
});

test("a response without an id says nothing, whatever came before", () => {
  watch.seen(null);
  watch.seen(undefined);
  watch.seen("");
  watch.atSafeMoment();
  expect(reload).not.toHaveBeenCalled();
});

test("a tab that sees another build reloads at the next safe moment, not before", () => {
  watch.seen("b");
  expect(reload).not.toHaveBeenCalled();
  watch.atSafeMoment();
  expect(reload).toHaveBeenCalledTimes(1);
});

test("it reloads at most once per build id, then shows the notice", () => {
  watch.seen("b");
  watch.atSafeMoment();
  watch.atSafeMoment();
  expect(reload).toHaveBeenCalledTimes(1);
  expect(watch.noticed()).toBe(true);
});

test("a deploy answering with two ids in turn reloads once for each, never in a loop", () => {
  for (const id of ["b", "c", "b", "c", "b"]) {
    watch.seen(id);
    watch.atSafeMoment();
  }
  expect(reload).toHaveBeenCalledTimes(2);
});

test("an answer from the page's own build ends the wait", () => {
  watch.seen("b");
  watch.seen("a");
  watch.atSafeMoment();
  expect(reload).not.toHaveBeenCalled();
});

test("text typed in the page keeps it from reloading and shows the notice", () => {
  document.body.innerHTML = "<textarea></textarea>";
  document.querySelector("textarea")!.value = "half a message";
  const shown = vi.fn();
  watch.subscribe(shown);
  watch.seen("b");
  watch.atSafeMoment();
  expect(reload).not.toHaveBeenCalled();
  expect(watch.noticed()).toBe(true);
  expect(shown).toHaveBeenCalledTimes(1);
});

test("empty fields and checkboxes don't count as typed text", () => {
  document.body.innerHTML = '<textarea></textarea><input type="checkbox" checked><input value="  ">';
  watch.seen("b");
  watch.atSafeMoment();
  expect(reload).toHaveBeenCalledTimes(1);
});

test("without storage it never reloads, it shows the notice", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  watch.seen("b");
  watch.atSafeMoment();
  expect(reload).not.toHaveBeenCalled();
  expect(watch.noticed()).toBe(true);
});

test("a tab coming back into view is a safe moment, a tab going away is not", () => {
  const stop = watch.listen();
  watch.seen("b");
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  expect(reload).not.toHaveBeenCalled();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  expect(reload).toHaveBeenCalledTimes(1);
  stop();
});
