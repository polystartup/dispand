// It makes what it needs (a runner, an enrolled subscription, a Job on it), so it passes anywhere in its chain.
import { expect, type Page, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { shoot } from "./budget-setup.ts";
import { FakeRunner } from "./fake-runner.ts";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp } from "./session.ts";

let runner: FakeRunner | undefined;
test.afterAll(() => runner?.close());

const identity = `sha256:${"b".repeat(64)}`;
const clis = { codex: { version: "0.169.0", signedIn: true }, subscriptions: [{ harness: "codex" as const, identity, signInNeeded: false }] };
const WIDTHS = [320, 390, 728, 1024];

/** No width scrolls sideways, the page or a table, and axe finds nothing. */
async function fits(page: Page) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${width}px`).toBe(true);
    // Nor does a table inside its own scroll box.
    const wide = await page.evaluate(() =>
      [...document.querySelectorAll("table")]
        .filter((t) => t.parentElement!.scrollWidth > t.parentElement!.clientWidth)
        .map(
          (t) =>
            `${t.getAttribute("aria-label") ?? document.getElementById(t.getAttribute("aria-labelledby") ?? "")?.textContent}: ${t.parentElement!.scrollWidth} > ${t.parentElement!.clientWidth}`,
        ),
    );
    expect(wide, `${width}px`).toEqual([]);
  }
  expect(await axeViolations(page)).toEqual([]);
}

test("a person reads their own subscription's limits, tokens and value under Your usage, and its share on Spending", async ({ page }) => {
  await openApp(page);
  runner = await FakeRunner.pair(page, "Usage box", clis);

  // Enrolled from the runner's card, as a person does.
  await page.goto("/settings/harnesses/runners");
  await page.getByRole("button", { name: /Usage box/ }).click();
  const card = page.getByRole("dialog").getByLabel("Codex", { exact: true });
  await card.getByRole("button", { name: "Enroll my subscription" }).click();
  const challenge = (await card.getByLabel("Challenge", { exact: true }).innerText()).trim();
  runner.reply({ type: "subscription.enroll", askId: "ask_1", harness: "codex", identity, challenge });
  const { enrollmentId } = await runner.waitFor("subscription.enrolled");
  await expect(card.getByText("Your subscription is enrolled on this runner.")).toBeVisible();
  await page.keyboard.press("Escape");

  // A Job of theirs on it reports its tokens, and the session what the plan's windows have left.
  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    name: "Codex on Usage box",
    runnerId: runner.runnerId,
    kind: "codex",
    permissionMode: "default",
  });
  const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Usage agent", harnessId: harness.id, systemPrompt: "" });
  const trigger = await rpc<{ id: string }>(page, "triggers/create", {
    agentId: agent.id,
    name: "Go",
    instructions: "Work.",
    config: { kind: "manual", placement: "button" },
  });
  await rpc(page, "jobs/start", { triggerId: trigger.id });
  const { start } = await runner.waitFor("session.start");
  expect(start.grant?.enrollmentId).toBe(enrollmentId);
  runner.emit(start.sessionId, {
    type: "usage",
    login: "plan",
    models: [{ model: "gpt-6.2-sol", input: 600_000, cacheRead: 400_000, cacheWrite: 0, cacheWrite1h: 0, output: 150_000, calls: 4 }],
  });
  const now = Date.now();
  runner.reply({
    type: "plan.limits",
    harness: "codex",
    enrollmentId,
    limits: {
      windows: [
        { minutes: 300, usedPercent: 86, resetsAt: now + 82 * 60_000 },
        { minutes: 10_080, usedPercent: 40, resetsAt: now + 3 * 24 * 3_600_000 },
      ],
      reached: false,
    },
  });

  // Your usage, from the account menu: Limits first.
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto("/");
  await hydrated(page);
  await page.getByRole("button", { name: /Account menu/ }).click();
  await page.getByRole("menuitem", { name: "Your usage" }).click();
  await expect(page).toHaveURL(/\/usage$/);
  const block = page.getByRole("region", { name: "Codex on Usage box" });
  await expect(block.getByText("14% left")).toBeVisible();
  await expect(block.locator("[data-slot='even-pace']")).toHaveCount(2);
  await block.getByText("5-hour").click();
  await expect(block.getByText("Your provider counts all your use of this subscription, including outside Dispand.").first()).toBeVisible();
  await fits(page);
  await page.setViewportSize({ width: 1024, height: 900 });
  await shoot(page, "your-usage-limits");
  await page.setViewportSize({ width: 390, height: 844 });
  await shoot(page, "your-usage-limits-phone");

  // Tokens and Costs keep the choices; Costs is the value at list price, not charged.
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.getByRole("radio", { name: "Tokens" }).click();
  await expect(page.getByText("1.2M tokens processed")).toBeVisible();
  const slider = page.getByRole("slider", { name: "Day" });
  await slider.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator("[data-slot='chart-readout']")).not.toContainText("Not kept");
  await page.getByRole("radio", { name: "Costs" }).click();
  await expect(page.getByText(/at list price$/).first()).toBeVisible();
  await expect(page.getByRole("table", { name: "Value breakdown" })).toContainText("Codex on Usage box · gpt-6.2-sol");
  await fits(page);
  await page.setViewportSize({ width: 1024, height: 900 });
  await shoot(page, "your-usage-costs");
  await page.setViewportSize({ width: 390, height: 844 });
  await shoot(page, "your-usage-costs-phone");

  // Spending: the subscription's use is a share of the workspace's, never in its budget.
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto("/settings/spending#spending-subscriptions");
  await hydrated(page);
  const shares = page.getByRole("table", { name: "Subscription usage by person" });
  await expect(shares.getByRole("row").nth(1)).toContainText("All subscriptions");
  await expect(shares.getByRole("button", { name: /\(you\)/ })).toBeVisible();
  await shares.getByRole("button", { name: /\(you\)/ }).click();
  await expect(shares).toContainText("Codex on Usage box");
  // Another range: its dates read again, the folded line names them, and the figures stay.
  await page.getByRole("combobox", { name: "Subscription usage dates" }).click();
  await page.getByRole("option", { name: "Last 30 days" }).click();
  await expect(page.locator("#spending-subscriptions > summary")).toContainText("at list price · Last 30 days");
  await expect(shares).toContainText("Codex on Usage box");
  await fits(page);
  await page.setViewportSize({ width: 1024, height: 900 });
  await shares.scrollIntoViewIfNeeded();
  await shoot(page, "spending-subscriptions");
  await page.setViewportSize({ width: 390, height: 844 });
  await shares.scrollIntoViewIfNeeded();
  await shoot(page, "spending-subscriptions-phone");
});
