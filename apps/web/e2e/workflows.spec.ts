import { expect, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { hydrated } from "./hydrated.ts";
import { rpc, writer } from "./fixtures.ts";
import { openApp, openWorkspacePage } from "./session.ts";

test("a chat workflow with one agent step: expected outputs follow the prompt, edits autosave", async ({ page }) => {
  await openApp(page);
  await writer(page);
  await page.goto("/settings/workflows");
  await hydrated(page);
  await page.getByRole("button", { name: "New workflow" }).click();
  await expect(page).toHaveURL(/\/settings\/workflows\/wf_/);

  await page.getByLabel("Workflow name").fill("Ship an idea");
  const panel = page.getByRole("complementary", { name: "Step settings" });
  await panel.getByRole("radio", { name: "Chat" }).click();
  await panel.getByLabel("Name").fill("Brief");
  await panel.getByLabel("Agent").click();
  await page.getByRole("option", { name: "Writer" }).click();
  await panel.getByLabel("Prompt").fill("Ask what we should build and for whom.");
  await expect(panel.getByText("None yet.")).toBeVisible();

  await page.getByRole("button", { name: "Add a step after Brief" }).click();
  await page.getByRole("menuitem", { name: "Agent" }).click();
  await expect(panel.getByText("Agent step")).toBeVisible();
  await panel.getByLabel("Name").fill("Plan");
  await panel.getByLabel("Agent").click();
  await page.getByRole("option", { name: "Writer" }).click();
  const prompt = panel.getByLabel("Prompt");
  await prompt.pressSequentially("Plan {{");
  await expect(page.getByRole("option", { name: "brief.…" })).toBeVisible();
  await prompt.press("Enter");
  await prompt.pressSequentially("idea}} for {{brief.audience}}.");
  await expect(prompt).toHaveValue("Plan {{brief.idea}} for {{brief.audience}}.");

  // The chat's expected outputs come from the step's prompt.
  await page.getByRole("button", { name: "Add a step after Plan" }).waitFor();
  await page.locator(".react-flow__node").filter({ hasText: "Brief" }).click();
  const outputs = panel.getByRole("list", { name: "Expected outputs" });
  await expect(outputs).toContainText("idea");
  await expect(outputs).toContainText("audience");
  await expect(page.getByRole("status")).toHaveText(/^Saved$/);
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.screenshot({ path: test.info().outputPath("workflow-editor-light.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  // Let the colour transitions finish.
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath("workflow-editor-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });

  // A reference to a later step is reported where it is.
  await page.locator(".react-flow__node").filter({ hasText: "Plan" }).click();
  await prompt.fill("Plan {{brief.idea}} with {{plan.x}}.");
  await expect(panel.getByRole("list", { name: "Issues" })).toContainText("“plan” doesn't run before this step");
  await prompt.fill("Plan {{brief.idea}} for {{brief.audience}}.");
  await expect(page.getByRole("status")).toHaveText(/^Saved$/);

  // Saved: a reload shows the same workflow.
  await page.reload();
  await expect(page.getByLabel("Workflow name")).toHaveValue("Ship an idea");
  await expect(page.locator(".react-flow__node").filter({ hasText: "Plan" })).toBeVisible();
  await expect(page.getByRole("complementary", { name: "Step settings" }).getByRole("list", { name: "Expected outputs" })).toContainText("audience");
  await page.goto("/settings/workflows");
  await expect(page.getByRole("link", { name: /Ship an idea/ })).toBeVisible();

  // Leaving right after an edit, then coming back, shows the edit (saved on the way out).
  await page.getByRole("link", { name: /Ship an idea/ }).click();
  await page.locator(".react-flow__node").filter({ hasText: "Plan" }).click();
  await page.getByRole("complementary", { name: "Step settings" }).getByLabel("Prompt").fill("Plan {{brief.idea}} quickly.");
  await openWorkspacePage(page, "Workflows");
  await page.getByRole("link", { name: /Ship an idea/ }).click();
  await page.locator(".react-flow__node").filter({ hasText: "Plan" }).click();
  await expect(page.getByRole("complementary", { name: "Step settings" }).getByLabel("Prompt")).toHaveValue("Plan {{brief.idea}} quickly.");
  await page.reload();
  await page.locator(".react-flow__node").filter({ hasText: "Plan" }).click();
  await expect(page.getByRole("complementary", { name: "Step settings" }).getByLabel("Prompt")).toHaveValue("Plan {{brief.idea}} quickly.");
});

test('a step added from the trigger\'s "+" twice makes two branches, and linking them to a third makes a join', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await openApp(page);
  await writer(page);
  await page.goto("/settings/workflows");
  await hydrated(page);
  await page.getByRole("button", { name: "New workflow" }).click();
  await expect(page).toHaveURL(/\/settings\/workflows\/wf_/);
  await page.getByLabel("Workflow name").fill("Branches");
  const add = async (label: string) => {
    await page.getByRole("button", { name: label }).click();
    await page.getByRole("menuitem", { name: "Agent" }).click();
  };
  await add("Add a step after Start");
  await add("Add a step after Start");
  await add("Add a step after Step 1");
  const card = (name: string) => page.locator(".react-flow__node").filter({ hasText: name });
  await expect(card("Step 3")).toBeVisible();
  const edges = page.locator(".react-flow__edge");
  await expect(edges).toHaveCount(3);

  // Step 2's bottom handle dragged to Step 3's top one: Step 3 joins both branches. `hover` waits for
  // a handle to hold still, so the drag starts and ends on handles the insert has finished moving.
  const drag = async (from: string, to: string) => {
    await card(from).locator(".react-flow__handle.source").hover();
    await page.mouse.down();
    await card(to).locator(".react-flow__handle.target").hover();
    await page.mouse.up();
  };
  await drag("Step 2", "Step 3");
  await expect(edges).toHaveCount(4);
  await expect(page.getByRole("button", { name: "Add a step between Step 2 and Step 3" })).toBeVisible();

  // A link that would make a loop is refused, with why.
  await drag("Step 3", "Step 1");
  await expect(page.getByRole("alert")).toHaveText("This link would make a loop.");
  await expect(edges).toHaveCount(4);

  await expect(page.getByRole("status")).toHaveText(/^Saved/);
  await page.screenshot({ path: test.info().outputPath("workflow-join.png") });
  await page.reload();
  await expect(edges).toHaveCount(4);
  const res = await page.request.post("/api/rpc/workflows/get", {
    headers: { "x-csrf-token": "orpc" },
    data: { json: { id: page.url().split("/").at(-1) } },
  });
  const { def } = ((await res.json()) as { json: { def: { edges: unknown[] } } }).json;
  expect(def.edges).toHaveLength(4);
});

test("a condition with Then and Else branches autosaves both branch labels", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await openApp(page);
  await writer(page);
  await page.goto("/settings/workflows");
  await hydrated(page);
  await page.getByRole("button", { name: "New workflow" }).click();
  await expect(page).toHaveURL(/\/settings\/workflows\/wf_/);
  await page.getByLabel("Workflow name").fill("Approve");
  const panel = page.getByRole("complementary", { name: "Step settings" });
  await panel.getByRole("radio", { name: "Chat" }).click();
  await panel.getByLabel("Name").fill("Brief");
  await panel.getByLabel("Agent").click();
  await page.getByRole("option", { name: "Writer" }).click();
  await panel.getByLabel("Prompt").fill("Ask whether we go ahead.");

  // The condition compares a value it asks the chat for.
  await page.getByRole("button", { name: "Add a step after Brief" }).click();
  await page.getByRole("menuitem", { name: "Condition" }).click();
  await expect(panel.getByText("Condition", { exact: true })).toBeVisible();
  await panel.getByLabel("From").selectOption({ label: "Brief" });
  await panel.getByLabel("Value").fill("approved");
  await expect(panel.getByLabel("Operator")).toHaveValue("equals");
  await panel.getByLabel("Compare with").fill("yes");
  const card = (name: string) => page.locator(".react-flow__node").filter({ hasText: name });
  await expect(card("If")).toContainText("brief.approved is yes");

  const add = async (label: string, type = "Agent") => {
    await page.getByRole("button", { name: label }).click();
    await page.getByRole("menuitem", { name: type }).click();
  };
  await add("Add a step on If's Then branch");
  await panel.getByLabel("Name").fill("Ship");
  await add("Add a step on If's Else branch");
  await panel.getByLabel("Name").fill("Rethink");
  const edges = page.locator(".react-flow__edge");
  await expect(edges).toHaveCount(3);
  await expect(page.locator(".react-flow__edgelabel-renderer")).toContainText("Then");
  await expect(page.locator(".react-flow__edgelabel-renderer")).toContainText("Else");

  // A condition inserted on a link leads on through Then: still saveable.
  await add("Add a step between If and Ship", "Condition");
  await expect(edges).toHaveCount(4);
  await expect(page.getByRole("button", { name: "Add a step between If 2 and Ship" })).toBeVisible();
  await expect(page.getByRole("status")).toHaveText(/^Saved/);

  await page.locator(".react-flow__pane").click();
  await page.screenshot({ path: test.info().outputPath("workflow-condition-light.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath("workflow-condition-dark.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await card("If 2").click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath("workflow-condition-phone-dark.png"), fullPage: true });
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath("workflow-condition-phone-light.png"), fullPage: true });

  const res = await page.request.post("/api/rpc/workflows/get", {
    headers: { "x-csrf-token": "orpc" },
    data: { json: { id: page.url().split("/").at(-1) } },
  });
  type Saved = { steps: { id: string; name: string; type: string; op?: string; operand?: string }[]; edges: { from: string; to: string; branch?: string }[] };
  const { def } = ((await res.json()) as { json: { def: Saved } }).json;
  const id = (name: string) => def.steps.find((s) => s.name === name)!.id;
  expect(def.steps.find((s) => s.name === "If")).toMatchObject({ type: "condition", op: "equals", operand: "yes" });
  expect(def.edges).toEqual(
    expect.arrayContaining([
      { from: id("If"), to: id("If 2"), branch: "then" },
      { from: id("If 2"), to: id("Ship"), branch: "then" },
      { from: id("If"), to: id("Rethink"), branch: "else" },
    ]),
  );
});

test("a wait step waits for a row of a table until a deadline, its Else named for it, and its panel passes axe", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await openApp(page);
  const table = await rpc<{ id: string }>(page, "tables/create", { name: "Orders to ship" });
  await rpc(page, "fields/create", { tableId: table.id, name: "Status", type: "text" });
  await page.goto("/settings/workflows");
  await hydrated(page);
  await page.getByRole("button", { name: "New workflow" }).click();
  await expect(page).toHaveURL(/\/settings\/workflows\/wf_/);
  await page.getByLabel("Workflow name").fill("Ship");
  const panel = page.getByRole("complementary", { name: "Step settings" });
  await page.getByRole("button", { name: "Add a step after Start" }).click();
  await page.getByRole("menuitem", { name: "Wait" }).click();
  await panel.getByLabel("Name").fill("Shipped");
  const card = page.locator(".react-flow__node").filter({ hasText: "Shipped" });
  await page.getByRole("button", { name: "Add a step on Shipped's Then branch" }).click();
  await page.getByRole("menuitem", { name: "Agent" }).click();
  await panel.getByLabel("Name").fill("Packed");
  await page.getByRole("button", { name: "Add a step after Packed" }).click();
  await page.getByRole("menuitem", { name: "Agent" }).click();
  await panel.getByLabel("Name").fill("Notify");
  await card.click();
  // A time has only Then; back on a row, its Else handle is drawn again and takes a link at once.
  await panel.getByLabel("Wait for").selectOption({ label: "A date and time" });
  await expect(card.locator('[data-handleid="else"]')).toHaveCount(0);
  await expect(card).not.toContainText("Else");
  await panel.getByLabel("Wait for").selectOption({ label: "A row to meet conditions" });
  const edges = page.locator(".react-flow__edge");
  await expect(edges).toHaveCount(3);
  await card.locator('[data-handleid="else"]').hover();
  await page.mouse.down();
  await page.locator(".react-flow__node").filter({ hasText: "Notify" }).locator(".react-flow__handle.target").hover();
  await page.mouse.up();
  await expect(edges).toHaveCount(4);
  await expect(page.locator(".react-flow__edgelabel-renderer")).toContainText("Else, if the deadline passes");
  // Switched to a time, the Else link stays, flagged and still saved, with nothing more to add on it.
  await panel.getByLabel("Wait for").selectOption({ label: "A date and time" });
  await expect(page.getByRole("status")).toHaveText(/^Saved/);
  await expect(edges).toHaveCount(4);
  await expect(page.getByRole("button", { name: "Add a step on Shipped's Else branch" })).toHaveCount(0);
  await expect(panel.getByText("A wait for a time has no Else: it always goes on Then.")).toBeVisible();
  await panel.getByLabel("Wait for").selectOption({ label: "A row to meet conditions" });
  await panel.getByLabel("Table").selectOption({ label: "Orders to ship" });
  await panel.getByRole("group", { name: "Row" }).getByLabel("Value").fill("row_1");
  await panel.getByRole("button", { name: "Add filter" }).click();
  const filter = panel.getByRole("group", { name: "Filter 1" });
  await filter.getByLabel("Field").selectOption({ label: "Status" });
  await filter.getByLabel("Operator").selectOption({ label: "is" });
  await filter.getByLabel("Value").fill("shipped");
  await panel.getByLabel("Deadline").fill("3");
  await expect(card).toContainText("Waits for a row of Orders to ship");
  await expect(card).toContainText("Else, if the deadline passes");
  await expect(page.getByRole("status")).toHaveText(/^Saved/);
  expect(await axeViolations(page, 'aside[aria-label="Step settings"]')).toEqual([]);

  // From the panel's top: what it waits for, then the rest.
  await panel.evaluate((el) => el.scrollTo(0, 0));
  await page.screenshot({ path: test.info().outputPath("wait-step-panel-light.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(500);
  expect(await axeViolations(page, 'aside[aria-label="Step settings"]')).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("wait-step-panel-dark.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "light" });

  const res = await page.request.post("/api/rpc/workflows/get", {
    headers: { "x-csrf-token": "orpc" },
    data: { json: { id: page.url().split("/").at(-1) } },
  });
  const { def } = ((await res.json()) as { json: { def: { steps: { name: string }[] } } }).json;
  expect(def.steps.find((s) => s.name === "Shipped")).toMatchObject({
    type: "wait",
    waitFor: "row",
    tableId: table.id,
    rowId: { type: "value", value: "row_1" },
    filters: [{ op: "is", value: { type: "value", value: "shipped" } }],
    deadlineHours: 72,
  });
});

test("switching the trigger to Schedule saves it and shows the next run", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await openApp(page);
  await writer(page);
  await page.goto("/settings/workflows");
  await hydrated(page);
  await page.getByRole("button", { name: "New workflow" }).click();
  await expect(page).toHaveURL(/\/settings\/workflows\/wf_/);
  await page.getByLabel("Workflow name").fill("Morning report");
  const panel = page.getByRole("complementary", { name: "Step settings" });
  await panel.getByRole("radio", { name: "Schedule" }).click();
  await expect(panel.getByRole("radio", { name: "Weekdays" })).toHaveAttribute("aria-checked", "true");
  await panel.getByRole("radio", { name: "Every week" }).click();
  await panel.getByLabel("Day", { exact: true }).selectOption({ label: "Monday" });
  await panel.getByLabel("Time", { exact: true }).fill("08:30");
  const card = page.locator(".react-flow__node").filter({ hasText: "Every Monday at 08:30" });
  await expect(card).toBeVisible();
  await expect(panel.getByRole("list", { name: "Next runs" }).getByRole("listitem")).toHaveCount(3);
  await expect(panel.getByRole("list", { name: "Next runs" }).getByRole("listitem").first()).toContainText(/^Mon, \w+ \d+, 08:30$/);
  await page.getByRole("button", { name: "Add a step after Start" }).click();
  await page.getByRole("menuitem", { name: "Agent" }).click();
  await panel.getByLabel("Name").fill("Report");
  await panel.getByLabel("Agent").click();
  await page.getByRole("option", { name: "Writer" }).click();
  await panel.getByLabel("Prompt").fill("Report for {{start.scheduled_for}}.");
  await expect(page.getByRole("status")).toHaveText(/^Saved$/);

  // Saved: the schedule exists, and the Off switch drives it.
  await card.click();
  const paused = panel.getByRole("switch", { name: "Off" });
  await expect(paused).toBeEnabled();
  await expect(paused).not.toBeChecked();
  await page.screenshot({ path: test.info().outputPath("schedule-light.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath("schedule-dark.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath("schedule-phone-dark.png"), fullPage: true });
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath("schedule-phone-light.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 960 });

  await paused.click();
  await expect(paused).toBeChecked();
  const res = await page.request.post("/api/rpc/workflows/get", {
    headers: { "x-csrf-token": "orpc" },
    data: { json: { id: page.url().split("/").at(-1) } },
  });
  const saved = (
    (await res.json()) as { json: { def: { trigger: { type: string; field: { cron: string; timezone: string } } }; schedule: { enabled: boolean } } }
  ).json;
  // Nobody set the budgets' time zone, or it was set to the browser's (`spending.spec.ts`).
  const timezone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  expect(saved.def.trigger).toMatchObject({ type: "schedule", field: { cron: "30 8 * * 1", timezone } });
  expect(saved.schedule.enabled).toBe(false);
});

test("a For each added after the trigger takes a step inside its body", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await openApp(page);
  await writer(page);
  await page.goto("/settings/workflows");
  await hydrated(page);
  await page.getByRole("button", { name: "New workflow" }).click();
  await expect(page).toHaveURL(/\/settings\/workflows\/wf_/);
  await page.getByLabel("Workflow name").fill("Digest");
  const panel = page.getByRole("complementary", { name: "Step settings" });
  await panel.getByRole("radio", { name: "Chat" }).click();
  await panel.getByLabel("Name").fill("Brief");
  await panel.getByLabel("Agent").click();
  await page.getByRole("option", { name: "Writer" }).click();
  await panel.getByLabel("Prompt").fill("Ask for the list of topics.");

  await page.getByRole("button", { name: "Add a step after Brief" }).click();
  await page.getByRole("menuitem", { name: "For each" }).click();
  await expect(panel.getByText("Loop", { exact: true })).toBeVisible();
  await panel.getByLabel("From").selectOption({ label: "Brief" });
  await panel.getByLabel("Value").fill("items");
  const group = page.locator(".react-flow__node-loop");
  await expect(group).toContainText("For each brief.items");
  await expect(group).toContainText("at most 20");
  await panel.getByLabel("At most").fill("5");
  await expect(group).toContainText("at most 5");

  // The empty body has its own "+": loops can't be nested, so it doesn't offer "For each".
  await page.getByRole("button", { name: "Add a step inside For each" }).click();
  await expect(page.getByRole("menuitem", { name: "Agent" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "For each" })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Agent" }).click();
  await panel.getByLabel("Name").fill("Summarize");
  await panel.getByLabel("Agent").click();
  await page.getByRole("option", { name: "Writer" }).click();
  await panel.getByLabel("Prompt").fill("Summarize {{for_each.item}} (number {{for_each.index}}).");
  await expect(panel.getByRole("list", { name: "Issues" })).toHaveCount(0);

  const card = (name: string) => page.locator(".react-flow__node-card").filter({ hasText: name });
  await expect(card("Summarize")).toBeVisible();
  const inside = async () => {
    const outer = (await group.boundingBox())!;
    const body = (await card("Summarize").boundingBox())!;
    return body.x >= outer.x && body.y >= outer.y && body.x + body.width <= outer.x + outer.width && body.y + body.height <= outer.y + outer.height;
  };
  expect(await inside()).toBe(true);
  // The body's "+" doesn't offer "For each" either.
  await page.getByRole("button", { name: "Add a step after Summarize" }).click();
  await expect(page.getByRole("menuitem", { name: "Condition" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "For each" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // What comes after the loop hangs under its box, outside its body.
  await page.getByRole("button", { name: "Add a step after For each", exact: true }).click();
  await page.getByRole("menuitem", { name: "Agent" }).click();
  await panel.getByLabel("Name").fill("Wrap up");
  await panel.getByLabel("Agent").click();
  await page.getByRole("option", { name: "Writer" }).click();
  await panel.getByLabel("Prompt").fill("Done after {{for_each.count}} topics.");
  await expect(page.locator(".react-flow__edge")).toHaveCount(2);
  await expect(page.getByRole("status")).toHaveText(/^Saved/);

  await group.getByText("For each brief.items").click();
  await page.screenshot({ path: test.info().outputPath("workflow-loop-light.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath("workflow-loop-dark.png") });
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath("workflow-loop-phone-dark.png"), fullPage: true });
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath("workflow-loop-phone-light.png"), fullPage: true });

  const res = await page.request.post("/api/rpc/workflows/get", {
    headers: { "x-csrf-token": "orpc" },
    data: { json: { id: page.url().split("/").at(-1) } },
  });
  type Saved = {
    steps: { id: string; name: string; type: string; loopId?: string; maxIterations?: number; list?: unknown }[];
    edges: { from: string; to: string }[];
  };
  const { def } = ((await res.json()) as { json: { def: Saved } }).json;
  const step = (name: string) => def.steps.find((s) => s.name === name)!;
  const loop = step("For each");
  expect(loop).toMatchObject({ type: "loop", maxIterations: 5, list: { type: "output", name: "items" } });
  expect(step("Summarize").loopId).toBe(loop.id);
  expect(step("Wrap up").loopId).toBeUndefined();
  // The body's step has no link in or out: it starts and ends the iteration.
  expect(def.edges).toHaveLength(2);
  expect(def.edges).toContainEqual({ from: loop.id, to: step("Wrap up").id });
});

test("a workflow is deleted from its menu, after a confirmation, and leaves the list", async ({ page }) => {
  await openApp(page);
  await writer(page);
  await page.goto("/settings/workflows");
  await hydrated(page);
  await page.getByRole("button", { name: "New workflow" }).click();
  await expect(page).toHaveURL(/\/settings\/workflows\/wf_/);
  await page.getByLabel("Workflow name").fill("Throwaway");
  await expect(page.getByRole("status")).toContainText("Saved");

  await page.getByRole("button", { name: "Workflow menu" }).click();
  await page.getByRole("menuitem", { name: "Delete workflow" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete “Throwaway”?" });
  await expect(dialog).toContainText("past runs");
  // Cancelling keeps it.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();

  await page.getByRole("button", { name: "Workflow menu" }).click();
  await page.getByRole("menuitem", { name: "Delete workflow" }).click();
  await dialog.getByRole("button", { name: "Delete workflow" }).click();
  await expect(page).toHaveURL(/\/settings\/workflows$/);
  await expect(page.getByRole("link", { name: /Throwaway/ })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Digest/ })).toBeVisible();
});

// An inserted step makes room along its link (insert-motion.ts), frozen frame by frame with the page's clock.
test("a step inserted on a link makes room along it, never on load, and at once with reduced motion", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await openApp(page);
  await writer(page);
  await page.goto("/settings/workflows");
  await hydrated(page);
  await page.getByRole("button", { name: "New workflow" }).click();
  await expect(page).toHaveURL(/\/settings\/workflows\/wf_/);
  await page.getByLabel("Workflow name").fill("Insert");
  const card = (name: string) => page.locator(".react-flow__node").filter({ hasText: name });
  const y = (name: string) => card(name).evaluate((el) => Number(/translate\([^,]+,\s*([-\d.]+)px\)/.exec((el as HTMLElement).style.transform)![1]));
  const opacity = (name: string) => card(name).evaluate((el) => (el as HTMLElement).style.opacity);
  const insert = async (from: string, to: string) => {
    await page.getByRole("button", { name: `Add a step between ${from} and ${to}` }).click();
    const agent = page.getByRole("menuitem", { name: "Agent" });
    await agent.waitFor();
    // The frames stop here: each `runFor` below draws the next one.
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 60_000);
    await agent.click();
  };
  await page.getByRole("button", { name: "Add a step after Start" }).click();
  await page.getByRole("menuitem", { name: "Agent" }).click();
  await expect(card("Step 1")).toBeVisible();
  // Nothing plays on load.
  await expect(page.locator(".react-flow__node[style*='opacity']")).toHaveCount(0);
  const from = await y("Step 1");
  await page.clock.install();

  await insert("Start", "Step 1");
  await expect(card("Step 2")).toBeAttached();
  expect(await y("Step 1")).toBe(from);
  expect(await opacity("Step 2")).toBe("0");
  await page.clock.runFor(130);
  const mid = await y("Step 1");
  expect(mid).toBeGreaterThan(from);
  await page.screenshot({ path: test.info().outputPath("insert-mid-light.png") });
  await page.clock.runFor(400);
  const to = await y("Step 1");
  expect(to).toBeGreaterThan(mid);
  expect(await opacity("Step 2")).toBe("");
  await page.clock.resume();
  // Settled, the canvas has no violation, its "+" buttons' size and spacing included.
  expect(await axeViolations(page)).toEqual([]);

  await page.emulateMedia({ colorScheme: "dark" });
  await insert("Step 2", "Step 1");
  await page.clock.runFor(130);
  await page.screenshot({ path: test.info().outputPath("insert-mid-dark.png") });
  await page.clock.runFor(400);
  await page.clock.resume();
  await page.emulateMedia({ colorScheme: "light" });

  // Reduced motion: the new graph at once, with the frames still stopped.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const before = await y("Step 1");
  await insert("Step 3", "Step 1");
  await expect(card("Step 4")).toBeAttached();
  expect(await opacity("Step 4")).toBe("");
  expect(await y("Step 1")).toBeGreaterThan(before);
  await page.clock.resume();
  await expect(page.getByRole("status")).toHaveText(/^Saved/);

  await page.reload();
  await hydrated(page);
  await expect(card("Step 4")).toBeVisible();
  await expect(page.locator(".react-flow__node[style*='opacity']")).toHaveCount(0);
});

test("the keyboard opens a step's settings and removes a link", async ({ page }) => {
  await openApp(page);
  await page.goto("/settings/workflows");
  await hydrated(page);
  await page.getByRole("button", { name: "New workflow" }).click();
  await expect(page).toHaveURL(/\/settings\/workflows\/wf_/);
  const panel = page.getByRole("complementary", { name: "Step settings" });
  await page.getByRole("button", { name: "Add a step after Start" }).click();
  await page.getByRole("menuitem", { name: "Agent" }).click();
  await panel.getByLabel("Name").fill("Plan");

  // Its "+" and what is in the menu keep their own Enter.
  const start = page.getByRole("group", { name: "Start", exact: true });
  const add = start.getByRole("button", { name: "Add a step after Start" });
  await add.press("Enter");
  await page.keyboard.press("Escape");
  // The menu gives the focus back to its "+" in a timer: once there, it can't take it from the step below.
  await expect(add).toBeFocused();
  await expect(panel.getByLabel("Name")).toHaveValue("Plan");

  await start.press("Enter");
  await expect(panel.getByRole("radio", { name: "Button" })).toBeVisible();
  await expect(start).toHaveCSS("outline-style", "solid");
  await expect(start).toHaveAccessibleDescription("Press Enter or Space to open this step's settings.");
  await page.getByRole("group", { name: "Plan", exact: true }).press("Space");
  await expect(panel.getByLabel("Name")).toHaveValue("Plan");

  const link = page.getByRole("group", { name: "Link from Start to Plan" });
  await expect(link).toHaveAccessibleDescription("Press Enter or Space to select this link, then Delete to remove it.");
  await link.press("Enter");
  await expect(page.getByRole("button", { name: "Remove the link from Start to Plan" })).toBeVisible();
  await link.press("Delete");
  await expect(link).toHaveCount(0);
});

test("an edit made after a save whose answer was lost is saved", async ({ page }) => {
  await openApp(page);
  await page.goto("/settings/workflows");
  await hydrated(page);
  await page.getByRole("button", { name: "New workflow" }).click();
  await expect(page).toHaveURL(/\/settings\/workflows\/wf_/);
  const name = page.getByRole("complementary", { name: "Step settings" }).getByLabel("Name");
  const status = page.getByRole("status");
  // The server saves the first edit, but its answer never arrives.
  await page.route(
    "**/api/rpc/workflows/update",
    async (route) => {
      expect((await route.fetch()).status()).toBe(200);
      await route.abort("connectionreset");
    },
    { times: 1 },
  );
  await page.getByRole("button", { name: "Add a step after Start" }).click();
  await page.getByRole("menuitem", { name: "Agent" }).click();
  await expect(status).toHaveText("Couldn't save");

  await name.fill("Plan");
  await expect(status).toHaveText(/^Saved/);
  await page.reload();
  await expect(page.getByRole("group", { name: "Plan", exact: true })).toBeVisible();
});
