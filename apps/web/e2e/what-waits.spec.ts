import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { startFakeModel, type FakeModel } from "./fake-model.ts";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp } from "./session.ts";

const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

let model: FakeModel | undefined;
test.afterAll(async () => {
  await model?.close();
});

type Notice = { id: string; notice: { notice: string; agentId?: string } };
type Waits = { items: { triggerId: string; tableChanges: number }[] };
type Trigger = { id: string; lastEvents: { status: string }[] };

/** The page in light and dark, for the pull request. */
async function shoot(page: Page, name: string) {
  await page.screenshot({ path: test.info().outputPath(`${name}-light.png`), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: test.info().outputPath(`${name}-dark.png`), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "light" });
}

/** On a phone, a control at least 44 px high, once its dialog's opening zoom has ended. */
async function tall(control: Locator) {
  await expect.poll(async () => (await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
}

// The main project shares the owner and the workspace with every other spec: this one holds work
// with a budget of an agent of its own, never the workspace's, and deletes that agent.
test("23 table changes waiting at an agent's budget are dropped from its item on a phone, and start no Job", async ({ page }) => {
  // Waiting rows are claimed on the scheduler's ticks, 15 seconds apart.
  test.setTimeout(120_000);
  model = await startFakeModel("what-waits-model");
  await openApp(page);
  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    type: "cloud",
    name: "What waits model",
    kind: "openai-compatible",
    baseUrl: model.baseUrl,
    model: "what-waits-model",
    systemPrompt: "",
  });
  // A dollar a million tokens: the first call's worst case is a few cents, more than the cent the budget allows.
  await rpc(page, "spending/setPrice", {
    harnessId: harness.id,
    model: "what-waits-model",
    price: { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 },
  });
  const table = await rpc<{ id: string }>(page, "tables/create", { name: "Waiting rows" });
  await rpc(page, "tables/setPrimitive", { id: table.id, primitive: true });
  const field = (await rpc<{ fields: { id: string }[] }>(page, "tables/get", { id: table.id })).fields[0]!.id;
  const agent = await rpc<{ id: string }>(page, "agents/create", {
    name: "Row clerk",
    harnessId: harness.id,
    systemPrompt: "",
    bundles: ["data"],
    dataTables: [table.id],
  });
  try {
    await rpc(page, "spending/setBudget", { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 1 } });
    const button = await rpc<{ id: string }>(page, "triggers/create", {
      agentId: agent.id,
      name: "File it",
      instructions: "File it.",
      config: { kind: "manual", placement: "button" },
    });
    const rows = await rpc<{ id: string }>(page, "triggers/create", {
      agentId: agent.id,
      name: "Row made",
      instructions: "A row was made.",
      config: { kind: "primitive", tableId: table.id, operations: ["created"] },
    });
    // Held before its first call: the agent's budget opens its item.
    await rpc(page, "jobs/start", { triggerId: button.id });
    let item: Notice | undefined;
    await expect
      .poll(async () => {
        const notices = await rpc<Notice[]>(page, "questions/notices", { status: "pending" });
        item = notices.find((n) => n.notice.notice === "reached" && n.notice.agentId === agent.id);
        return !!item;
      })
      .toBe(true);
    // Nothing left now: the budget holds its triggers' new work, so each row made waits.
    await rpc(page, "spending/setBudget", { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 0 } });
    for (let i = 1; i <= 23; i++) await rpc(page, "rows/create", { tableId: table.id, values: { [field]: `Row ${i}` } });
    const subject = { scope: "agent", agentId: agent.id };
    await expect
      .poll(async () => (await rpc<Waits>(page, "spending/waits", { subject })).items.find((i) => i.triggerId === rows.id)?.tableChanges, { timeout: 60_000 })
      .toBe(23);

    await page.setViewportSize({ width: 390, height: 844 });
    // The address a push opens (`public/sw.js`).
    await page.goto(`/inbox?item=${item!.id}`);
    await hydrated(page);
    const card = page.getByRole("article", { name: "Notice: Row clerk's daily budget has too little left for the next call" });
    const see = card.getByRole("button", { name: "See what waits" });
    await tall(see);
    await see.click();
    const sheet = page.getByRole("dialog", { name: "What waits" });
    await expect(sheet.getByText(/^23 table changes waiting · first .+, last .+$/)).toBeVisible();
    const drop = sheet.getByRole("button", { name: "Drop these items" });
    await tall(drop);
    // Stacked full width, as wide as its group's text.
    expect((await drop.boundingBox())!.width).toBeGreaterThan(300);
    expect((await new AxeBuilder({ page }).include('[role="dialog"]').withTags(WCAG).analyze()).violations).toEqual([]);
    await shoot(page, "what-waits-phone");

    await drop.click();
    const confirm = page.getByRole("dialog", { name: "Drop 23 table changes from Row made?" });
    await expect(confirm.getByRole("button", { name: "Keep them waiting" })).toBeFocused();
    for (const control of [confirm.getByRole("button", { name: "Keep them waiting" }), confirm.getByRole("button", { name: "Drop them" })]) await tall(control);
    await shoot(page, "what-waits-drop-phone");
    await confirm.getByRole("button", { name: "Drop them" }).click();
    await expect(sheet.getByRole("status").filter({ hasText: "Dropped 23 table changes." })).toBeAttached();
    await expect(sheet.getByRole("heading", { name: "Items from Row made" })).toHaveCount(0);

    // Once the budget lets its work go, a new row starts its Job, and none of the 23 dropped does.
    model.script(
      () => ({ text: "Filed." }),
      () => ({ text: "Filed." }),
    );
    await rpc(page, "spending/setBudget", { scope: "agent", agentId: agent.id, budget: null });
    await rpc(page, "rows/create", { tableId: table.id, values: { [field]: "Row 24" } });
    const jobs = () => rpc<{ id: string; status: string }[]>(page, "runs/list", { triggerId: rows.id });
    await expect.poll(async () => (await jobs()).map((j) => j.status), { timeout: 60_000 }).toEqual(["succeeded"]);
    const [trigger] = (await rpc<Trigger[]>(page, "triggers/list", { agentId: agent.id })).filter((t) => t.id === rows.id);
    expect(trigger!.lastEvents.map((e) => e.status)).toEqual(["started", "stopped", "stopped", "stopped", "stopped"]);
    expect(await jobs()).toHaveLength(1);
  } finally {
    await rpc(page, "agents/delete", { id: agent.id });
  }
});
