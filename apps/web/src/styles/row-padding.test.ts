import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const src = join(import.meta.dirname, "..");

/** Every .tsx source file under src. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith(".tsx") && !e.name.endsWith(".test.tsx") ? [join(dir, e.name)] : [],
  );
}

// A list row that is a hover target and has vertical padding needs horizontal padding too: without it
// the highlight touches the text on both sides.
test("a list row with a hover highlight and vertical padding has horizontal padding", () => {
  const bare: string[] = [];
  for (const file of sources(src)) {
    for (const [, classes] of readFileSync(file, "utf8").matchAll(/"([^"]*\bhover:bg-hover\b[^"]*)"/g)) {
      if (/\bpy-/.test(classes!) && !/\bp[xl]-/.test(classes!)) bare.push(`${file.slice(src.length + 1)}: ${classes}`);
    }
  }
  expect(bare).toEqual([]);
});
