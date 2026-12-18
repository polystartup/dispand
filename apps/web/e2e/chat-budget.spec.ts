import AxeBuilder from "@axe-core/playwright";
import { expect as baseExpect, test } from "@playwright/test";
import { startFakeModel } from "./fake-model.ts";
import { rpc } from "./fixtures.ts";
import { openApp } from "./session.ts";

const WAIT_MS = 20_000;
const expect = baseExpect.configure({ timeout: WAIT_MS });
const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

// The main project's owner and workspace are every spec's: what this one makes, it removes, and its
// calls cost cents, far from the workspace's monthly budget.
test("a chat paused at its agent's budget says why, and a manager's top-up on a phone lets the reply come", async ({ page }) => {
  await openApp(page);
  const model = await startFakeModel("budget-model");
  const own = await rpc<{ id: string }>(page, "pages/create", { title: "A budgeted chat" });
  let agentId: string | undefined;
  try {
    // No output is reserved (a small cap at no price), so the next call's worst case is its input's.
    const harness = await rpc<{ id: string }>(page, "harnesses/create", {
      type: "cloud",
      name: "Budgeted model",
      kind: "openai-compatible",
      baseUrl: model.baseUrl,
      model: "budget-model",
      systemPrompt: "",
      maxTokens: 50,
    });
    const rate = 50_000_000;
    await rpc(page, "spending/setPrice", {
      harnessId: harness.id,
      model: "budget-model",
      price: { input: rate, output: 0, cacheRead: rate, cacheWrite: rate },
    });
    agentId = (await rpc<{ id: string }>(page, "agents/create", { name: "Budgeted", harnessId: harness.id, systemPrompt: "" })).id;
    const trigger = await rpc<{ id: string }>(page, "triggers/create", {
      agentId,
      name: "Talk on a budget",
      instructions: "",
      config: { kind: "manual", placement: "chat" },
    });
    await rpc(page, "widgets/create", { pageId: own.id, type: "trigger-form", triggerId: trigger.id, title: "Budgeted chat" });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/p/${own.id}`);
    const chat = page.getByRole("region", { name: "Budgeted chat" });
    const input = chat.getByRole("textbox", { name: "Message", exact: true });
    model.script(() => ({ text: "First answer." }));
    await input.fill("Hello.");
    await chat.getByRole("button", { name: "Send", exact: true }).click();
    await expect(chat.getByText("First answer.", { exact: true })).toBeVisible();
    const [job] = await rpc<{ id: string }[]>(page, "runs/list", { triggerId: trigger.id });

    // A day's budget the first call used most of: the next one's worst case doesn't fit what is left, but would fit the whole.
    await expect
      .poll(async () => (await rpc<{ spend: { estimatedMicros: number } }>(page, "spending/job", { runId: job!.id })).spend.estimatedMicros)
      .toBeGreaterThan(0);
    const first = (await rpc<{ spend: { estimatedMicros: number } }>(page, "spending/job", { runId: job!.id })).spend.estimatedMicros;
    await rpc(page, "spending/setBudget", { scope: "agent", agentId, budget: { period: "day", cents: Math.ceil((first * 1.8) / 10_000) } });

    await input.fill("One more thing.");
    await chat.getByRole("button", { name: "Send", exact: true }).click();
    const notice = chat.getByRole("status").filter({ hasText: "Your message is kept." });
    await expect(notice).toContainText("Paused: Budgeted's daily budget");
    await expect(notice).toContainText("has too little left for the next call.");
    await expect(notice).toContainText("The reply comes at midnight");
    const field = chat.getByRole("textbox", { name: "Top-up for today" });
    await expect(field).toBeVisible();

    // On a phone: its controls are full width and at least 44 px high, and the chat passes axe.
    const button = chat.getByRole("button", { name: /^Let it spend .* more today/ });
    const box = (await button.boundingBox())!;
    baseExpect(box.height).toBeGreaterThanOrEqual(44);
    // Full width: as wide as its form's content box.
    const form = await button.evaluate((b) => {
      const f = b.closest("form")!;
      const cs = getComputedStyle(f);
      return f.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    });
    baseExpect(box.width).toBeGreaterThanOrEqual(form - 1);
    await page.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((a) => a instanceof CSSTransition)
          .map((a) => a.finished),
      ),
    );
    baseExpect((await new AxeBuilder({ page }).include('[aria-label="Budgeted chat"]').withTags(WCAG).analyze()).violations).toEqual([]);

    await page.screenshot({ path: test.info().outputPath("chat-budget-paused-phone.png"), fullPage: true });
    model.script(() => ({ text: "Second answer." }));
    await field.fill("5");
    await chat.getByRole("button", { name: /^Let it spend \$5 more today/ }).click();
    await expect(chat.getByText("Second answer.", { exact: true })).toBeVisible();
    await expect(notice).toHaveCount(0);
    await expect(chat.getByText(/^This conversation: about \$/)).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("chat-budget-phone.png"), fullPage: true });
  } finally {
    await rpc(page, "pages/delete", { id: own.id });
    if (agentId) await rpc(page, "agents/delete", { id: agentId }).catch(() => undefined);
    await model.close();
  }
});
