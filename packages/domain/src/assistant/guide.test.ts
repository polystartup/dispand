import { expect, test } from "vitest";
import { validatePackage } from "../skills/package.ts";
import { findPages } from "../help/procedures.ts";
import { forEdition, GUIDE, guideSkillFiles, helpLinks, readGuide } from "./guide.ts";

test("an edition's blocks stay, the other's go, asides become quotes, and code fences are left as they are", () => {
  const body = [
    "Intro.",
    ":::self-hosted",
    "Serve it over HTTPS.",
    ":::note",
    "Inside.",
    ":::",
    ":::",
    ":::hosted",
    "Always HTTPS.",
    ":::tip[Shortcut]",
    "Hosted tip.",
    ":::",
    ":::",
    ":::caution[Back up first]",
    "Copy the key.",
    ":::",
    "```md",
    ":::hosted",
    "```",
  ].join("\n");
  expect(forEdition(body, "self-hosted")).toBe(
    [
      "Intro.",
      "Serve it over HTTPS.",
      "> **Note.**",
      ">",
      "> Inside.",
      "> **Caution: Back up first.**",
      ">",
      "> Copy the key.",
      "```md",
      ":::hosted",
      "```",
    ].join("\n"),
  );
  expect(forEdition(body, "hosted")).toContain("> **Tip: Shortcut.**");
  expect(forEdition(body, "hosted")).not.toContain("Serve it over HTTPS.");
});

test("pages of the other edition and files starting with _ are left out, and the sidebar orders the rest", () => {
  const page = (title: string, extra = "") => `---\ntitle: ${title}\ndescription: About ${title}.\n${extra}---\n\nText of ${title}.\n`;
  const pages = readGuide(
    [
      { path: "runners/add.md", text: page("Add", "sidebar:\n  order: 2\n") },
      { path: "runners/index.md", text: page("Runners", "sidebar:\n  order: 1\n") },
      { path: "get-started/hosted.md", text: page("Hosted only", "editions: [hosted]\n") },
      { path: "get-started/try.md", text: page("Try it") },
      { path: "index.md", text: page("Start") },
      { path: "_conventions.md", text: page("Rules") },
    ],
    [
      { label: "Get started", directory: "get-started" },
      { label: "Runners", directory: "runners" },
    ],
    "self-hosted",
  );
  expect(pages.map((p) => [p.group, p.path])).toEqual([
    ["", "index"],
    ["Get started", "get-started/try"],
    ["Runners", "runners/index"],
    ["Runners", "runners/add"],
  ]);
  expect(pages[0]).toMatchObject({ title: "Start", description: "About Start.", text: "Text of Start." });
});

test("links to other pages of the guide open them on the Help page", () => {
  expect(
    helpLinks("See [Add](../runners/add.md#pair) and [Jobs](jobs.md), [below](#who-runs-it), [site](https://example.com/a.md).", "automate/triggers"),
  ).toBe(
    "See [Add](/help?page=runners/add#pair) and [Jobs](/help?page=automate/jobs), [below](/help?page=automate/triggers#who-runs-it), [site](https://example.com/a.md).",
  );
});

test("this build's guide: every page found, every Help link names a page, and Stem's skill is a valid package with a short listing", () => {
  expect(GUIDE.length).toBeGreaterThan(50);
  expect(GUIDE.some((p) => p.path === "agents/stem")).toBe(true);
  const paths = new Set(GUIDE.map((p) => p.path));
  for (const page of GUIDE) {
    expect(page.text).not.toMatch(/^:::/m);
    for (const [, target] of helpLinks(page.text, page.path).matchAll(/\(\/help\?page=([^)#]+)/g))
      expect(paths, `${page.path} links to ${target}`).toContain(target);
  }
  const files = guideSkillFiles(GUIDE);
  const { skills } = validatePackage(files);
  expect(skills).toHaveLength(1);
  // What the guide adds to every conversation of Stem's: one line of the skills' listing. The index is read on demand.
  expect(`- ${skills[0]!.name}: ${skills[0]!.description}`.length).toBeLessThan(220);
  // Its index, read once when asked: a line for each page, the move's two pages included.
  expect(files[0]!.content.byteLength).toBeLessThan(16_500);
});

test("search finds pages by title first, then by description, then by their text", () => {
  const found = findPages(GUIDE, "harness");
  expect(found[0]!.title).toBe("Harnesses");
  expect(found.length).toBeGreaterThan(found.filter((p) => `${p.title}${p.description}`.toLowerCase().includes("harness")).length);
  expect(findPages(GUIDE, "zzzz-nothing")).toEqual([]);
  // Every word, in any order, wherever each is.
  expect(findPages(GUIDE, "reset password").map((p) => p.path)).toEqual(findPages(GUIDE, "password reset").map((p) => p.path));
  expect(findPages(GUIDE, "add runner").length).toBeGreaterThan(0);
  expect(findPages(GUIDE, "runner zzzz-nothing")).toEqual([]);
});
