import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : /\.(tsx?|jsx?)$/.test(name) ? [path] : [];
  });

// With a third role, "not a member" no longer means "manages": say who manages with `manages(role)`.
test('no check reads a role as `!== "member"`', () => {
  const found = sources(join(import.meta.dirname, "..")).filter(
    (path) => !path.endsWith("role-checks.test.ts") && /role\s*!==?\s*["']member["']/.test(readFileSync(path, "utf8")),
  );
  expect(found).toEqual([]);
});
