// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { RunUncertain } from "./RunUncertain.tsx";

afterEach(cleanup);

test("a Job's call whose answer was lost says so, with the tool and the action, and a deleted tool is named as such", () => {
  render(
    <RunUncertain
      calls={[
        { id: "eff_1", tool: "Mail", action: "send_message", at: new Date("2026-12-28T12:03:00Z") },
        { id: "eff_2", tool: null, action: "create_issue", at: new Date("2026-12-28T12:05:00Z") },
      ]}
    />,
  );
  const lines = screen.getAllByRole("listitem").map((li) => li.textContent);
  expect(lines[0]).toMatch(/^Outcome unknown: send_message on Mail, .+It may or may not have happened/);
  expect(lines[1]).toMatch(/^Outcome unknown: create_issue on a deleted tool, /);
});

test("one a person was asked about says so", () => {
  render(<RunUncertain calls={[{ id: "eff_1", tool: "Mail", action: "send_message", at: new Date("2026-12-28T12:03:00Z"), asked: true }]} />);
  expect(screen.getByRole("listitem").textContent).toMatch(/A person was asked whether it happened/);
});

test("nothing is shown when every call was answered", () => {
  const { container } = render(<RunUncertain />);
  expect(container.innerHTML).toBe("");
});
