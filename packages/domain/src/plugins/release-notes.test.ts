import { expect, test } from "vitest";
import { changelogSection, changelogSince } from "./release-notes.ts";

const CHANGELOG = `# Changelog

## [2.1.0] - 2026-11-10

### Added
- A billing agent.

## 2.0.0

- Tables renamed.

## v1.0.0
- First.
`;

test("the section of the new version is its heading's lines, up to the next heading of the same level", () => {
  expect(changelogSection(CHANGELOG, "2.1.0")).toBe("## [2.1.0] - 2026-11-10\n\n### Added\n- A billing agent.");
  expect(changelogSection(CHANGELOG, "2.0.0")).toBe("## 2.0.0\n\n- Tables renamed.");
  // A leading v on either side matches; a version that only begins another doesn't.
  expect(changelogSection(CHANGELOG, "v1.0.0")).toBe("## v1.0.0\n- First.");
  expect(changelogSection(CHANGELOG, "1.0")).toBeNull();
  expect(changelogSection(CHANGELOG, "3.0.0")).toBeNull();
});

test("a section is cut to what a screen shows", () => {
  const long = `## 1.0.0\n${"x".repeat(30_000)}\n`;
  expect(changelogSection(long, "1.0.0")!.length).toBe(10_000);
});

test("a heading inside a code example is part of the section, not the start of the next one", () => {
  const notes = "## 2.1.0\n\nRename it like this:\n\n```md\n## New title\n```\n\n- Migrate before updating.\n\n## 2.0.0\n- Old.\n";
  expect(changelogSection(notes, "2.1.0")).toBe("## 2.1.0\n\nRename it like this:\n\n```md\n## New title\n```\n\n- Migrate before updating.");
  // Nor can one name the version.
  expect(changelogSection("```\n## 3.0.0\n```\n", "3.0.0")).toBeNull();
});

const HISTORY = `# Changelog

## 3.0.0
- Matters split.

## [2.1.0] - 2026-11-10
- A billing agent.

## 2.0.0
- Tables renamed.

## 1.0.0
- First.
`;

test("changelogSince across three versions: every section after the installed one, up to the new one, newest first", () => {
  expect(changelogSince(HISTORY, "1.0.0", "3.0.0")).toBe(
    "## 3.0.0\n- Matters split.\n\n## [2.1.0] - 2026-11-10\n- A billing agent.\n\n## 2.0.0\n- Tables renamed.",
  );
  // A changelog listing them oldest first reads the same.
  const oldestFirst = "## 1.0.0\n- First.\n\n## 2.0.0\n- Tables renamed.\n\n## 2.1.0\n- A billing agent.\n";
  expect(changelogSince(oldestFirst, "1.0.0", "2.1.0")).toBe("## 2.1.0\n- A billing agent.\n\n## 2.0.0\n- Tables renamed.");
  // Nothing new, or no notes for the new version.
  expect(changelogSince(HISTORY, "3.0.0", "3.0.0")).toBeNull();
  expect(changelogSince(HISTORY, "2.0.0", "4.0.0")).toBeNull();
});

test("changelogSince with the installed version missing gives the new version's section alone", () => {
  expect(changelogSince(HISTORY, "0.9.0", "2.1.0")).toBe("## [2.1.0] - 2026-11-10\n- A billing agent.");
  expect(changelogSince(HISTORY, null, "2.1.0")).toBe("## [2.1.0] - 2026-11-10\n- A billing agent.");
});

test("changelogSince leaves out the oldest sections past 20,000 characters, and cuts the newest alone at its end", () => {
  const notes = `## 3.0.0\n${"c".repeat(9_000)}\n\n## 2.0.0\n${"b".repeat(9_000)}\n\n## 1.0.0\n${"a".repeat(9_000)}\n\n## 0.1.0\n- Old.\n`;
  const since = changelogSince(notes, "0.1.0", "3.0.0")!;
  expect(since.startsWith("## 3.0.0")).toBe(true);
  expect(since).toContain("## 2.0.0");
  expect(since).not.toContain("## 1.0.0");
  expect(changelogSince(`## 2.0.0\n${"x".repeat(30_000)}\n## 1.0.0\n`, "1.0.0", "2.0.0")!).toHaveLength(20_000);
});
