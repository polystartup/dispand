// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { JobRights, type Rights } from "./JobRights.tsx";

afterEach(cleanup);

const tables = [
  { id: "t1", name: "Clients" },
  { id: "t2", name: "Matters" },
];

function mount(initial: Rights, manager = false) {
  const seen = vi.fn();
  function Harness() {
    const [rights, setRights] = useState(initial);
    return (
      <JobRights
        rights={rights}
        tables={tables}
        manager={manager}
        onChange={(next) => {
          seen(next);
          setRights(next);
        }}
      />
    );
  }
  render(<Harness />);
  return { user: userEvent.setup(), seen };
}

test("JobRights shows an agent's bundles as they are, with all tables by default", () => {
  mount({ bundles: [], dataTables: "all" });
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /Work on data/ }).checked).toBe(false);
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /Change tables and fields/ }).checked).toBe(false);
  // Which tables only matters once the agent has a bundle; both bundles are limited to them.
  expect(screen.queryByRole("radio", { name: "All tables" })).toBeNull();
});

test("JobRights gives the bundles and the chosen tables", async () => {
  const { user, seen } = mount({ bundles: [], dataTables: "all" });
  await user.click(screen.getByRole("checkbox", { name: /Work on data/ }));
  expect(seen).toHaveBeenLastCalledWith({ bundles: ["data"], dataTables: "all" });
  expect(screen.getByRole<HTMLInputElement>("radio", { name: "All tables" }).checked).toBe(true);
  await user.click(screen.getByRole("radio", { name: "Only these tables" }));
  expect(seen).toHaveBeenLastCalledWith({ bundles: ["data"], dataTables: [] });
  await user.click(screen.getByRole("checkbox", { name: "Matters" }));
  expect(seen).toHaveBeenLastCalledWith({ bundles: ["data"], dataTables: ["t2"] });
  await user.click(screen.getByRole("checkbox", { name: /Change tables and fields/ }));
  expect(seen).toHaveBeenLastCalledWith({ bundles: ["data", "configure"], dataTables: ["t2"] });
  await user.click(screen.getByRole("checkbox", { name: "Matters" }));
  expect(seen).toHaveBeenLastCalledWith({ bundles: ["data", "configure"], dataTables: [] });
  await user.click(screen.getByRole("radio", { name: "All tables" }));
  expect(seen).toHaveBeenLastCalledWith({ bundles: ["data", "configure"], dataTables: "all" });
});

test("JobRights keeps a table that no longer exists visible to a manager, so it can be unticked", () => {
  mount({ bundles: ["data"], dataTables: ["t1", "t_gone"] }, true);
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Clients" }).checked).toBe(true);
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "A deleted table" }).checked).toBe(true);
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Matters" }).checked).toBe(false);
});

test("JobRights offers the tables to an agent that only changes tables and fields", async () => {
  const { user, seen } = mount({ bundles: [], dataTables: ["t_gone"] }, true);
  await user.click(screen.getByRole("checkbox", { name: /Change tables and fields/ }));
  await user.click(screen.getByRole("checkbox", { name: "A deleted table" }));
  expect(seen).toHaveBeenLastCalledWith({ bundles: ["configure"], dataTables: [] });
});

test("JobRights tells a manager which table only managers open, and what the agent does with it", () => {
  const listed: Rights = { bundles: ["data"], dataTables: ["t3"] };
  const secret = [...tables, { id: "t3", name: "Salaries", managersOnly: true }];
  render(<JobRights rights={listed} tables={secret} manager onChange={() => {}} />);
  expect(screen.getByText("All tables leaves out tables only managers can open: add those by name.")).toBeTruthy();
  expect(screen.getByRole("checkbox", { name: /Salaries/ }).closest("label")?.textContent).toContain("Managers only");
  expect(screen.getByText("This agent reads Salaries only while it works for a manager.")).toBeTruthy();
});

test("JobRights tells a member nothing of such a table, and keeps it in what they save", async () => {
  const { user, seen } = mount({ bundles: ["data"], dataTables: ["t3"] });
  expect(screen.queryByText(/tables only managers can open/)).toBeNull();
  expect(screen.queryByText("A deleted table")).toBeNull();
  await user.click(screen.getByRole("checkbox", { name: "Clients" }));
  expect(seen).toHaveBeenLastCalledWith({ bundles: ["data"], dataTables: ["t3", "t1"] });
});
