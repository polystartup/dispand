// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type { RunSnapshot } from "../../lib/run-state.ts";
import { RunFiles } from "./RunFiles.tsx";

afterEach(cleanup);

const at = "2026-12-23T09:00:00Z";
const message = (id: string, role: "tool" | "assistant", text: string, result: unknown = null) =>
  ({
    id,
    runId: "run_1",
    stepRunId: "s_1",
    role,
    text,
    createdAt: at,
    files: null,
    result,
    args: null,
    endedAt: null,
  }) as unknown as RunSnapshot["messages"][number];
const file = (id: string, attachmentId: string, name: string, size: number) => message(id, "tool", "files_save", { kind: "file", attachmentId, name, size });

test("the files a Job handed over, each once and in order, with their downloads; nothing when it handed none", () => {
  const { rerender } = render(
    <RunFiles
      messages={[
        file("m1", "att_a", "orders.csv", 2048),
        message("m2", "assistant", "Done."),
        message("m3", "tool", "artifact_show", { kind: "artifact", artifactId: "art_1", title: "Chart", format: "svg", size: 1 }),
        file("m4", "att_b", "summary.md", 12),
        file("m5", "att_a", "orders.csv", 2048),
      ]}
    />,
  );
  const list = screen.getByRole("region", { name: "Files" });
  const items = within(list).getAllByRole("listitem");
  expect(items.map((i) => i.textContent)).toEqual([expect.stringContaining("orders.csv2.0 KB"), expect.stringContaining("summary.md12 B")]);
  expect(within(list).getByRole("link", { name: "Download orders.csv" }).getAttribute("href")).toBe("/files/att_a");
  expect(within(list).getByRole("link", { name: "Download summary.md" }).hasAttribute("download")).toBe(true);
  rerender(<RunFiles messages={[message("m2", "assistant", "Done.")]} />);
  expect(screen.queryByRole("region", { name: "Files" })).toBeNull();
});
