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

type Notice = { id: string; notice: { notice: string; source?: { kind: string; triggerId?: string } } };

// The main project shares the owner and the workspace with every other spec: this one holds a Job
// at its own trigger's limit per Job, never the workspace's, and deletes that agent.
test("a Job paused at its limit per Job goes on once its Approval lets it, on a phone", async ({ page }) => {
  model = await startFakeModel("job-limit-model");
  await openApp(page);
  const agent = await pricedAgent(page, model, "job-limit-model", "Limit clerk");
  try {
    const trigger = await rpc<{ id: string }>(page, "triggers/create", {
      agentId: agent.id,
      name: "Sort it",
      instructions: "Sort it.",
      config: { kind: "manual", placement: "button" },
    });
    await rpc(page, "spending/setJobLimit", { scope: "trigger", triggerId: trigger.id, cents: 1 });
    model.script(() => ({ text: "Sorted." }));
    const { runId } = await rpc<{ runId: string }>(page, "jobs/start", { triggerId: trigger.id });
    // Held before its first call: its trigger's Jobs get one Approval.
    let item: Notice | undefined;
    await expect
      .poll(async () => {
        const notices = await rpc<Notice[]>(page, "questions/notices", { status: "pending" });
        item = notices.find((n) => n.notice.notice === "jobLimit" && n.notice.source?.triggerId === trigger.id);
        return !!item;
      })
      .toBe(true);
    expect(model.requests).toHaveLength(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/inbox?item=${item!.id}`);
    await hydrated(page);
    const card = page.getByRole("article", { name: "Notice: A Job of Limit clerk reached its $0.01 limit" });
    await expect(card).toBeInViewport();
    await expect(card.getByText("For this Job only. New Jobs of Sort it keep its limit per Job.")).toBeVisible();
    expect((await new AxeBuilder({ page }).include(`#item-${item!.id}`).withTags(WCAG).analyze()).violations).toEqual([]);
    await shoot(page, "job-limit-item-phone");

    // On a phone, each control is at least 44 px high.
    const field = card.getByRole("textbox", { name: "Its new limit" });
    await expect(field).toHaveValue("1");
    const letGoOn = card.getByRole("button", { name: "Let it go on, up to $1" });
    const stop = card.getByRole("button", { name: "Stop this Job" });
    for (const control of [field, letGoOn, stop, card.getByRole("link", { name: "Open the Jobs" })])
      expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    await letGoOn.click();
    await expect(page.getByRole("status").filter({ hasText: "1 Job may now spend up to $1." })).toBeAttached();
    await expect.poll(async () => (await rpc<{ status: string }>(page, "jobs/get", { id: runId })).status).toBe("succeeded");
    expect(model.requests).toHaveLength(1);
  } finally {
    await rpc(page, "agents/delete", { id: agent.id });
  }
});
