// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type { ComponentProps } from "react";
import { FilePart } from "./FilePart.tsx";

afterEach(cleanup);

const result = { kind: "file" as const, attachmentId: "att_report", name: "quarterly report.csv", size: 12_800 };
const part = (props: Partial<ComponentProps<typeof FilePart>>) => <FilePart {...({ result } as ComponentProps<typeof FilePart>)} {...props} />;

test("a handed-over file shows its name and size, and downloads through the authorized route, never opened in the app", () => {
  render(part({}));
  const card = screen.getByRole("region", { name: "File from the agent: quarterly report.csv" });
  expect(card.textContent).toContain("quarterly report.csv");
  expect(card.textContent).toContain("12.5 KB");
  const link = screen.getByRole("link", { name: "Download quarterly report.csv" });
  expect(link.getAttribute("href")).toBe("/files/att_report");
  expect(link.hasAttribute("download")).toBe(true);
});
