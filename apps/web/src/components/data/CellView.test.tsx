// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import type { FieldSchema } from "@dispand/domain/data/fields";
import { afterEach, expect, test } from "vitest";
import { CellView } from "./CellView.tsx";

afterEach(cleanup);

const field: FieldSchema = { id: "f", name: "Payer", type: "reference", choices: [], referencesTableId: "t" };

test("a link to a row of a table only managers open reads Hidden row, as plain text, with no label", () => {
  const { container } = render(<CellView field={field} value="row_1" references={{ row_1: { label: "", hidden: true } }} />);
  expect(screen.getByText("Hidden row")).toBeTruthy();
  expect(container.querySelector("a, button")).toBeNull();
  expect(container.textContent).toBe("Hidden row");
});

test("a link to a row that is open still names it", () => {
  render(<CellView field={field} value="row_1" references={{ row_1: { label: "Acme" } }} />);
  expect(screen.getByText("Acme")).toBeTruthy();
  expect(screen.queryByText("Hidden row")).toBeNull();
});
