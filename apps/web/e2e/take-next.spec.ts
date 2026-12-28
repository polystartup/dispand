import { expect, type Locator, type Page, test } from "@playwright/test";
import { startFakeModel, type FakeModel } from "@dispand/fakes/model";
import { axeViolations } from "./axe.ts";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp } from "./session.ts";

let model: FakeModel | undefined;
test.afterAll(async () => {
  await model?.close();
});

type WorkList =
  | { on: false }
  | {
      on: true;
      decision: { outcome: string } | null;
      waiting: { rowId: string }[];
      taken: { rowId: string }[];
      ended: { rowId: string; state: string }[];
    };

/** The page, or a part of it, in light and dark, for the pull request. */
async function shoot(page: Page, name: string, part?: Locator) {
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await (part ?? page).screenshot({ path: test.info().outputPath(`${name}-${scheme}.png`), animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: "light" });
}

// Its own table, agent and model, deleted at the end: the main project's other specs share the workspace.
test("a Take next trigger takes its table's rows one at a time, highest priority first, and its work list says why the rest wait", async ({ page }) => {
  // Rows are taken on the scheduler's ticks, 15 seconds apart, one a tick here.
  test.setTimeout(240_000);
  let release!: () => void;
  const held = new Promise((resolve) => (release = () => resolve(undefined)));
  model = await startFakeModel("take-next-model", () => ({ text: "Done." }));
  // The first Job's answer waits: its row is worked on while the others wait for the one place.
  model.script(() => ({ text: "Looking.", hold: held }));
  await openApp(page);
  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    type: "cloud",
    name: "Take next model",
    kind: "openai-compatible",
    baseUrl: model.baseUrl,
    model: "take-next-model",
    systemPrompt: "",
  });
  await rpc(page, "harnesses/setLimit", { id: harness.id, maxWorking: 1 });
  const table = await rpc<{ id: string }>(page, "tables/create", { name: "Support tickets" });
  await rpc(page, "tables/setPrimitive", { id: table.id, primitive: true });
  const name = (await rpc<{ fields: { id: string }[] }>(page, "tables/get", { id: table.id })).fields[0]!.id;
  const urgency = await rpc<{ id: string }>(page, "fields/create", { tableId: table.id, name: "Urgency", type: "number" });
  const agent = await rpc<{ id: string }>(page, "agents/create", {
    name: "Ticket clerk",
    harnessId: harness.id,
    systemPrompt: "",
    bundles: ["data"],
    dataTables: [table.id],
  });
  try {
    await page.goto(`/settings/data/${table.id}?tab=triggers`);
    await hydrated(page);
    await page.getByRole("button", { name: "New trigger" }).click();
    await page.getByRole("combobox", { name: "Agent" }).selectOption({ label: "Ticket clerk" });
    await page.getByRole("button", { name: "Continue" }).click();
    const sheet = page.getByRole("dialog");
    await sheet.getByText("Take next", { exact: true }).click();
    await expect(sheet.getByRole("radio", { name: /Take next/ })).toBeChecked();
    // The rows a list takes are its own: no choice of changes to start on.
    await expect(sheet.getByText("Starts when", { exact: true })).toHaveCount(0);
    await sheet.getByLabel("Priority").selectOption({ label: "Urgency" });
    await sheet.getByLabel("Name", { exact: true }).fill("Answer tickets");
    await sheet.getByLabel("Instructions").fill("Answer the ticket.");
    expect(await axeViolations(page, '[role="dialog"]')).toEqual([]);
    await shoot(page, "take-next-sheet", sheet);
    await sheet.getByRole("button", { name: "Create trigger" }).click();
    await expect(sheet).toBeHidden();
    const [trigger] = await rpc<{ id: string }[]>(page, "triggers/list", { agentId: agent.id });

    const tickets: [string, number][] = [
      ["Printer jam", 1],
      ["Site down", 9],
      ["Password reset", 3],
      ["Refund asked", 5],
    ];
    const ids = new Map<string, string>();
    for (const [title, level] of tickets)
      ids.set((await rpc<{ id: string }>(page, "rows/create", { tableId: table.id, values: { [name]: title, [urgency.id]: level } })).id, title);
    const list = () => rpc<WorkList>(page, "triggers/workList", { id: trigger!.id });
    // One taken, held by the model; the next tick finds its place in use.
    await expect
      .poll(
        async () => {
          const l = await list();
          return l.on && [l.taken.length, l.waiting.length, l.decision?.outcome];
        },
        { timeout: 60_000 },
      )
      .toEqual([1, 3, "full"]);
    const now = await list();
    if (!now.on) throw new Error("not a list");
    // Whichever row the first tick found, the rest wait highest Urgency first.
    const urgencyOf = (rowId: string) => tickets.find(([title]) => title === ids.get(rowId))![1];
    const waiting = now.waiting.map((w) => urgencyOf(w.rowId));
    expect(waiting).toEqual([...waiting].sort((a, b) => b - a));

    await page.reload();
    await hydrated(page);
    const workList = page.getByRole("region", { name: "Work list" });
    await expect(workList).toContainText("Waiting for a free place: the agent is using 1 of 1");
    await expect(workList.getByRole("listitem").nth(0)).toContainText(ids.get(now.taken[0]!.rowId)!);
    await expect(workList.getByRole("listitem").nth(1)).toContainText(`1${ids.get(now.waiting[0]!.rowId)}Next`);
    expect(await axeViolations(page)).toEqual([]);
    await shoot(page, "take-next-work-list");

    // The first Job stopped: its row ends, and Take again puts it back on the list.
    const first = ids.get(now.taken[0]!.rowId)!;
    const [job] = await rpc<{ id: string }[]>(page, "runs/list", { triggerId: trigger!.id });
    await rpc(page, "runs/stop", { runId: job!.id });
    await expect
      .poll(
        async () => {
          const l = await list();
          return l.on && l.ended.some((e) => e.rowId === now.taken[0]!.rowId && e.state !== "done");
        },
        { timeout: 60_000 },
      )
      .toBe(true);
    await page.reload();
    await hydrated(page);
    const again = workList.getByRole("button", { name: `Take again: ${first}` });
    await expect(again).toBeVisible();
    expect(await axeViolations(page)).toEqual([]);
    await shoot(page, "take-next-take-again", workList);
    await again.click();
    await expect(again).toBeHidden();

    // The rest are taken one by one, the row taken again with them, and every row ends done.
    release();
    await expect
      .poll(
        async () => {
          const l = await list();
          return l.on && l.ended.map((e) => e.state);
        },
        { timeout: 150_000, intervals: [5_000] },
      )
      .toEqual(["done", "done", "done", "done"]);
    await page.reload();
    await hydrated(page);
    await expect(workList).toContainText("No row waits.");
    await shoot(page, "take-next-work-list-done", workList);
  } finally {
    release();
    await rpc(page, "agents/delete", { id: agent.id });
    await rpc(page, "tables/delete", { id: table.id });
  }
});
