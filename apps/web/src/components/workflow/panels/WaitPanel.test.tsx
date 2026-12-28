// @vitest-environment jsdom
import type { TableSchema } from "@dispand/domain/workflows/data-steps";
import { validateDataSteps } from "@dispand/domain/workflows/data-steps";
import { deriveExpectedOutputs } from "@dispand/domain/workflows/derive";
import { addStep, defaultWorkflowDef, waitTime, WorkflowDef, type WaitStep } from "@dispand/domain/workflows/model";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../../lib/i18n.ts";
import { WaitPanel, withOffset } from "./WaitPanel.tsx";

afterEach(cleanup);

const orders: TableSchema = {
  id: "tbl_orders",
  name: "Orders",
  fields: [
    { id: "f_name", name: "Name", type: "text", choices: [] },
    { id: "f_status", name: "Status", type: "text", choices: [] },
  ],
};

/** Chat "Brief" → a wait, as "+" adds it: a change of any table, 7 days. */
function workflow(): WorkflowDef {
  let def = defaultWorkflowDef("n_chat");
  def = { ...def, trigger: { type: "manual", field: { id: "n_chat", key: "brief", type: "chat", label: "Brief", agentId: "", prompt: "" } } };
  return addStep(def, { after: "n_chat" }, "n_wait", "wait");
}

const waitOf = (def: WorkflowDef) => def.steps.find((s): s is WaitStep => s.type === "wait")!;

/** The panel over a workflow it edits, like the editor; every edit must still parse, as the server checks it. */
function setup(onChange = vi.fn(), language?: "en" | "fr") {
  function Harness() {
    const [def, setDef] = useState(workflow);
    return (
      <WaitPanel
        def={def}
        step={waitOf(def)}
        tables={[orders]}
        tableList={[
          { id: orders.id, name: orders.name },
          { id: "tbl_invoices", name: "Invoices" },
        ]}
        expected={deriveExpectedOutputs(def, [orders])}
        onChange={(next) => {
          expect(WorkflowDef.safeParse(next).success).toBe(true);
          onChange(next);
          setDef(next);
        }}
      />
    );
  }
  render(language ? <I18nextProvider i18n={createI18n(language)}>{<Harness />}</I18nextProvider> : <Harness />);
  const last = () => waitOf(onChange.mock.lastCall![0] as WorkflowDef);
  /** The last edit's deadline and filters; none for a time. */
  const hours = () => {
    const step = last();
    return step.waitFor === "time" ? null : step.deadlineHours;
  };
  const filters = () => {
    const step = last();
    return step.waitFor === "time" ? null : step.filters;
  };
  return { onChange, user: userEvent.setup(), last, hours, filters };
}

test("a wait for a change: its table, which change, a filter and a deadline in days or hours", async () => {
  const { user, last, hours } = setup();
  expect(screen.getByLabelText("Wait for")).toHaveProperty("value", "event");
  await user.selectOptions(screen.getByLabelText("Table"), "Orders");
  expect(screen.getByText("No filter: any row of the table counts.")).toBeTruthy();
  await user.selectOptions(screen.getByLabelText("Change"), "Added");
  expect(last()).toMatchObject({ waitFor: "event", tableId: orders.id, operation: "created", filters: [], deadlineHours: 168 });
  await user.click(screen.getByRole("button", { name: "Add filter" }));
  const filter = () => screen.getByRole("group", { name: "Filter 1" });
  await user.selectOptions(within(filter()).getByLabelText("Field"), "Status");
  // Another field makes the filter anew.
  await user.type(within(filter()).getByLabelText("Value"), "paid");
  expect(last()).toMatchObject({ filters: [{ fieldId: "f_status", op: "contains", value: { type: "value", value: "paid" } }] });

  // 7 days, as "+" makes it; the unit keeps the number.
  expect(screen.getByLabelText("Deadline")).toHaveProperty("value", "7");
  await user.selectOptions(screen.getByLabelText("Unit"), "hours");
  expect(hours()).toBe(7);
  await user.clear(screen.getByLabelText("Deadline"));
  await user.type(screen.getByLabelText("Deadline"), "48");
  expect(hours()).toBe(48);
  // Past 90 days in hours: refused and marked, the last one that fit stays.
  await user.clear(screen.getByLabelText("Deadline"));
  await user.type(screen.getByLabelText("Deadline"), "3000");
  expect(hours()).toBe(300);
  expect(screen.getByLabelText("Deadline").getAttribute("aria-invalid")).toBe("true");
  await user.clear(screen.getByLabelText("Deadline"));
  await user.type(screen.getByLabelText("Deadline"), "48");
  await user.selectOptions(screen.getByLabelText("Unit"), "days");
  expect(hours()).toBe(48 * 24);
  expect(screen.getByText("“Else” path: if the deadline passes, or someone chooses Go on now, as if what it waits for didn’t happen.")).toBeTruthy();
});

test("another table keeps the kind of change and starts the filters over", async () => {
  const { user, last } = setup();
  await user.selectOptions(screen.getByLabelText("Table"), "Orders");
  await user.selectOptions(screen.getByLabelText("Change"), "Changed");
  await user.click(screen.getByRole("button", { name: "Add filter" }));
  await user.selectOptions(screen.getByLabelText("Table"), "Invoices");
  expect(last()).toMatchObject({ waitFor: "event", tableId: "tbl_invoices", operation: "updated", filters: [], deadlineHours: 168 });
});

test("a number typed past what days allow becomes hours as typed when the unit changes", async () => {
  const { user, hours } = setup();
  await user.selectOptions(screen.getByLabelText("Table"), "Orders");
  await user.clear(screen.getByLabelText("Deadline"));
  await user.type(screen.getByLabelText("Deadline"), "120");
  // 120 days is past 90: not saved, the last that fit stays.
  expect(hours()).toBe(12 * 24);
  await user.selectOptions(screen.getByLabelText("Unit"), "hours");
  expect(hours()).toBe(120);
  expect(screen.getByLabelText("Deadline")).toHaveProperty("value", "120");
});

test("a number that doesn't fit is marked, then shows the saved deadline again on leaving the field", async () => {
  const { user, hours } = setup();
  await user.selectOptions(screen.getByLabelText("Table"), "Orders");
  await user.clear(screen.getByLabelText("Deadline"));
  await user.type(screen.getByLabelText("Deadline"), "100");
  expect(hours()).toBe(10 * 24);
  expect(screen.getByRole("alert").textContent).toBe("Counted from when the step starts: between 1 hour and 90 days.");
  await user.click(document.body);
  expect(screen.getByLabelText("Deadline")).toHaveProperty("value", "10");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a wait for a row: its row and at least one condition before it can run", async () => {
  const { user, last, filters } = setup();
  await user.selectOptions(screen.getByLabelText("Wait for"), "A row to meet conditions");
  await user.selectOptions(screen.getByLabelText("Table"), "Orders");
  const row = screen.getByRole("group", { name: "Row" });
  await user.selectOptions(within(row).getByLabelText("From"), "Brief");
  expect(last()).toMatchObject({ waitFor: "row", rowId: { type: "output", nodeId: "n_chat", name: "row_id" }, filters: [] });
  expect(screen.getByText("Add at least one condition.")).toBeTruthy();
  const def = { ...workflow(), steps: [last()] };
  expect(validateDataSteps(def, [orders]).map((i) => i.message.key)).toEqual(["workflows.issue.needCondition"]);
  await user.click(screen.getByRole("button", { name: "Add filter" }));
  expect(filters()).toHaveLength(1);
  // Then and Else are both said; what it gives.
  expect(screen.getByText("“Then” path: once what it waits for happens.")).toBeTruthy();
  const { key } = last();
  expect(
    within(screen.getByRole("list", { name: "Gives" }))
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual(["matched", "outcome", "row_id", "values"].map((name) => `{{${key}.${name}}}`));
});

test("a wait for a time: set here in the reader's zone, with its offset, or from an earlier step", async () => {
  const { user, last } = setup();
  await user.selectOptions(screen.getByLabelText("Wait for"), "A date and time");
  expect(screen.queryByLabelText("Deadline")).toBeNull();
  fireEvent.change(screen.getByLabelText("Date and time"), { target: { value: "2027-01-04T09:00" } });
  const step = last();
  expect(step.waitFor === "time" && step.at).toEqual({ type: "value", value: withOffset("2027-01-04T09:00") });
  // What the engine reads back: that local time.
  expect(step.waitFor === "time" && step.at.type === "value" && waitTime(step.at.value)?.getTime()).toBe(new Date("2027-01-04T09:00").getTime());
  expect(screen.getByText("“Then” path: at that time, or when someone chooses Go on now.")).toBeTruthy();
  expect(screen.queryByText(/“Else” path/)).toBeNull();

  // A step not picked yet leaves no time, which the editor flags, never the old one.
  await user.selectOptions(screen.getByLabelText("Time"), "From an earlier step");
  expect(last()).toMatchObject({ waitFor: "time", at: { type: "value", value: "" } });
  expect(validateDataSteps({ ...workflow(), steps: [last()] }, []).map((i) => i.message.key)).toEqual(["workflows.issue.chooseTime"]);
  await user.selectOptions(within(screen.getByRole("group", { name: "Time from a step" })).getByLabelText("From"), "Brief");
  expect(last()).toMatchObject({ waitFor: "time", at: { type: "output", nodeId: "n_chat", name: "at" } });
  // A name cleared is kept empty, never the last one: the editor flags it.
  await user.clear(within(screen.getByRole("group", { name: "Time from a step" })).getByLabelText("Value"));
  expect(last()).toMatchObject({ waitFor: "time", at: { type: "output", nodeId: "n_chat", name: "" } });
  expect(within(screen.getByRole("list", { name: "Gives" })).getAllByRole("listitem")).toHaveLength(2);
});

test("withOffset writes ISO 8601 with the offset of that local time, and a time a clock change skips moves forward", () => {
  const zone = process.env.TZ;
  process.env.TZ = "Europe/Paris";
  try {
    expect(withOffset("2027-07-01T12:30")).toBe("2027-07-01T12:30:00+02:00");
    expect(withOffset("2027-01-04T09:00")).toBe("2027-01-04T09:00:00+01:00");
    // 02:30 doesn't exist that night in Paris: it is 03:30 summer time, never 01:30.
    expect(withOffset("2027-03-28T02:30")).toBe("2027-03-28T03:30:00+02:00");
    expect(waitTime(withOffset("2027-03-28T02:30"))?.toISOString()).toBe("2027-03-28T01:30:00.000Z");
  } finally {
    process.env.TZ = zone;
  }
});

test("every label is in French too", async () => {
  const { user } = setup(vi.fn(), "fr");
  expect(screen.getByLabelText("Attendre")).toBeTruthy();
  await user.selectOptions(screen.getByLabelText("Table"), "Orders");
  expect(screen.getByLabelText("Changement")).toBeTruthy();
  expect(screen.getByLabelText("Échéance")).toBeTruthy();
  expect(
    screen.getByText("Chemin « Sinon » : si l’échéance passe, ou si quelqu’un choisit Continuer maintenant, comme si ce qu’elle attend n’était pas arrivé."),
  ).toBeTruthy();
  await user.selectOptions(screen.getByLabelText("Attendre"), "Une date et une heure");
  expect(screen.getByLabelText("Date et heure")).toBeTruthy();
});
