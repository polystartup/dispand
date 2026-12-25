import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const guide = readFileSync(join(root, "docs/user/tools/write-a-plugin.md"), "utf8");
const example = join(root, "examples/law-firm");

// The guide shows a file of the example as `From \`examples/law-firm/<path>\`:` and a fenced block: the block is that file.
const shown = [...guide.matchAll(/From `(examples\/law-firm\/[^`]+)`:\n\n```\w*\n([\s\S]*?)\n```/g)];

test("every file the guide shows from the example is the example's file, whole", () => {
  expect(shown.length).toBeGreaterThanOrEqual(7);
  for (const [, path, text] of shown) expect(text, path).toBe(readFileSync(join(root, path!), "utf8").trimEnd());
});

test("the guide shows one file of each kind and its tree names every file of the example", () => {
  const paths = shown.map((m) => m[1]!);
  for (const kind of ["plugin.json", "mcp.json", "SKILL.md", "/primitives/", "/agents/", "/triggers/"]) {
    expect(
      paths.some((p) => p.includes(kind)),
      kind,
    ).toBe(true);
  }
  const files = readdirSync(example, { recursive: true, withFileTypes: true }).filter((d) => d.isFile());
  for (const f of files) expect(guide, relative(example, join(f.parentPath, f.name))).toContain(basename(f.name));
});
