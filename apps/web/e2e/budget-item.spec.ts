import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { pricedAgent, shoot, WCAG } from "./budget-setup.ts";
import { startFakeModel, type FakeModel } from "./fake-model.ts";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp } from "./session.ts";

let model: FakeModel | undefined;
test.afterAll(async () => {
  await model?.close();
});

type Notice = { id: string; status: string; notice: { notice: string; agentId?: string } };

// The main project shares the owner and the workspace with every other spec: this one holds a Job
// with a budget of an agent of its own, never the workspace's, and deletes that agent.
test("a Job paused by its agent's budget goes on once the item a push opens is topped up, on a phone", async ({ page }) => {
  model = await startFakeModel("budget-item-model");
  await openApp(page);
  const agent = await pricedAgent(page, model, "budget-item-model", "Budget clerk");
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
    const card = page.getByRole("article", { name: "Notice: Budget clerk's daily budget has too little left for the next call" });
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
