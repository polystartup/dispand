// What fetches code in CI, the images and the runner's VM setup: a redirect never leaves HTTPS,
// and the images' installs run no package's lifecycle script.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const root = join(import.meta.dirname, "../../..");
const files = execFileSync("git", ["ls-files", ".github/*.yml", ".github/*.sh", "deploy/*.sh", "deploy/*.yaml", "deploy/*.json", "*Dockerfile"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\n")
  .filter(Boolean);
const lines = files.flatMap((file) =>
  readFileSync(join(root, file), "utf8")
    .split(/\n|\\n/)
    .map((line) => `${file}: ${line.trim()}`),
);

test("every download that follows redirects stays on HTTPS", () => {
  const downloads = lines.filter((line) => /\bcurl\s+(-\S*L|.*--location)/.test(line));
  expect(downloads.length).toBeGreaterThan(0);
  expect(downloads.filter((line) => !line.includes("--proto '=https' --tlsv1.2"))).toEqual([]);
});

test("the images' npm installs run no lifecycle script", () => {
  const installs = lines.filter((line) => /Dockerfile: .*\bnpm ci\b/.test(line));
  expect(installs.length).toBeGreaterThan(0);
  expect(installs.filter((line) => !line.includes("--ignore-scripts"))).toEqual([]);
});
