import { expect, test } from "vitest";
import { NarrowHost } from "./narrow.ts";

test("a narrowed session's host is a lower-case DNS name, never an address or anything a lookup would read otherwise", () => {
  for (const host of ["registry.npmjs.org", "files.pythonhosted.org", "index.crates.io", "a-b.c0.io"])
    expect(NarrowHost.safeParse(host).success, host).toBe(true);
  for (const host of [
    "198.51.100.1",
    "203.0.113.4",
    "::1",
    "[::1]",
    "localhost",
    "Registry.npmjs.org",
    "registry.npmjs.org.",
    "-a.io",
    "a_b.io",
    "a..io",
    "*.npmjs.org",
    "a.io:443",
    "",
  ])
    expect(NarrowHost.safeParse(host).success, host).toBe(false);
});
