// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { type NativeEntry, RunsNatively } from "./PluginNative.tsx";

afterEach(cleanup);

const file = (key: string, text: string): NativeEntry => ({ key, kind: "file", label: key, text });
const lines = (word: string) => Array.from({ length: 600 }, (_, i) => `${word} ${i}`).join("\n");

test("against the pinned revision, each file says whether it is new, changed or gone, its hidden characters written out", () => {
  render(
    <RunsNatively
      before={[file("run.sh", "echo a"), file("old.sh", "rm x"), file("big.sh", lines("was"))]}
      after={[file("run.sh", "echo a\u200B"), file("new\u2066.sh", "ls"), file("big.sh", lines("now"))]}
    />,
  );
  const items = screen.getAllByRole("listitem").map((li) => li.textContent);
  expect(items.find((t) => t.includes("new⟨U+2066⟩.sh"))).toContain("(new)");
  expect(items.find((t) => t.includes("old.sh"))).toContain("rm x");
  // Changed by a hidden character only: still changed, and the character written out.
  const run = items.find((t) => t.startsWith("File run.sh"));
  expect(run).toContain("(changed)");
  expect(run).toContain("echo a⟨U+200B⟩");
  // Too large to diff: both versions, the pinned one struck.
  const big = screen.getAllByRole("listitem").find((li) => li.textContent.includes("big.sh"))!;
  const pres = [...big.querySelectorAll("pre")];
  expect(pres.map((p) => [p.className.includes("line-through"), p.textContent.split("\n")[0]])).toEqual([
    [true, "was 0"],
    [false, "now 0"],
  ]);
});
