import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { startFakeModel, type FakeModel } from "./fake-model.ts";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp } from "./session.ts";

const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

let model: FakeModel | undefined;
test.afterAll(async () => {
  await model?.close();
});

type Notice = { id: string; status: string; notice: { notice: string; agentId?: string } };

/** The page in light and dark, for the pull request. */
async function shoot(page: Page, name: string) {
  await page.screenshot({ path: test.info().outputPath(`${name}-light.png`), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: test.info().outputPath(`${name}-dark.png`), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "light" });
}

// The main project shares the owner and the workspace with every other spec: this one holds a Job
// with a budget of an agent of its own, never the workspace's, and deletes that agent.
test("a Job paused by its agent's budget goes on once the item a push opens is topped up, on a phone", async ({ page }) => {
  model = await startFakeModel("budget-item-model");
  await openApp(page);
  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    type: "cloud",
    name: "Budget item model",
    kind: "openai-compatible",
    baseUrl: model.baseUrl,
    model: "budget-item-model",
    systemPrompt: "",
  });
  // A dollar a million tokens: the first call's worst case is a few cents, more than the cent the budget allows.
  await rpc(page, "spending/setPrice", {
    harnessId: harness.id,
    model: "budget-item-model",
    price: { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 },
  });
  const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Budget clerk", harnessId: harness.id, systemPrompt: "" });
  try {
    await rpc(page, "spending/setBudget", { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 1 } });
    const trigger = await rpc<{ id: string }>(page, "triggers/create", {
      agentId: agent.id,
      name: "File it",
      instructions: "File it.",
      config: { kind: "manual", placement: "button" },
    });
    // Its trigger's own budget, with room: the item lists it among the other limits on its work.
    await rpc(page, "spending/setBudget", { scope: "trigger", triggerId: trigger.id, budget: { period: "day", cents: 500 } });
    model.script(() => ({ text: "Filed." }));
    const { runId } = await rpc<{ runId: string }>(page, "jobs/start", { triggerId: trigger.id });
    // Held before its first call: its agent's budget opens one item, the one its push opens.
    let item: Notice | undefined;
    await expect
      .poll(async () => {
        const notices = await rpc<Notice[]>(page, "questions/notices", { status: "pending" });
        item = notices.find((n) => n.notice.notice === "reached" && n.notice.agentId === agent.id);
        return !!item;
      })
      .toBe(true);
    expect(model.requests).toHaveLength(0);

    await page.setViewportSize({ width: 390, height: 844 });
    // The address a push opens (`public/sw.js`).
    await page.goto(`/inbox?item=${item!.id}`);
    await hydrated(page);
    const card = page.getByRole("article", { name: "Notice: Budget clerk reached its daily budget" });
    await expect(card).toBeInViewport();
    await expect(card.getByRole("listitem").filter({ hasText: /^File it \(a trigger\): \$0\.00 of \$5\.00 today · resets at midnight/ })).toBeVisible();
    expect((await new AxeBuilder({ page }).include(`#item-${item!.id}`).withTags(WCAG).analyze()).violations).toEqual([]);
    await shoot(page, "budget-item-phone");

    const field = card.getByRole("textbox", { name: "Top-up for today" });
    await expect(field).toHaveValue("1");
    // On a phone, each control is at least 44 px high and as wide as the card's text.
    const topUp = card.getByRole("button", { name: "Let it spend $1 more today" });
    const wait = card.getByRole("button", { name: "Wait until midnight" });
    for (const control of [field, topUp, wait]) expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const full = (await wait.boundingBox())!.width;
    expect((await topUp.boundingBox())!.width).toBe(full);
    // The field too, but for its currency beside it.
    expect((await field.boundingBox())!.width).toBeGreaterThan(full * 0.8);

    await topUp.click();
    await expect(page.getByRole("status").filter({ hasText: "Let it spend $1 more today. Its work goes on." })).toBeAttached();
    await expect.poll(async () => (await rpc<{ status: string }>(page, "jobs/get", { id: runId })).status).toBe("succeeded");
    expect(model.requests).toHaveLength(1);
    await expect(page.getByRole("region", { name: "Done" }).getByText(/^Let it spend \$1 more today · /)).toBeVisible();
  } finally {
    await rpc(page, "agents/delete", { id: agent.id });
  }
});
