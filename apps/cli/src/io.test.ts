import { expect, test } from "vitest";
import { opener } from "./io.ts";

test("the browser is opened with each system's own opener, the URL one argument", () => {
  const url = "http://127.0.0.1:4000/x?a=1&b=2";
  expect(opener("darwin", url)).toEqual(["open", [url]]);
  expect(opener("linux", url)).toEqual(["xdg-open", [url]]);
  // `&` would split the command in cmd: quoted, with an empty window title first.
  expect(opener("win32", url)).toEqual(["cmd", ["/d", "/s", "/c", `start "" "${url}"`]]);
});
