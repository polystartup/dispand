// It makes what it needs (a runner, an enrolled subscription, an agent), so it passes anywhere in its chain.
import { expect, type Page, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { FakeRunner } from "./fake-runner.ts";
import { rpc } from "./fixtures.ts";
import { openApp } from "./session.ts";

let runner: FakeRunner | undefined;
let shared: FakeRunner | undefined;
test.afterAll(() => {
  runner?.close();
  shared?.close();
});

const identity = `sha256:${"c".repeat(64)}`;
const clis = { codex: { version: "0.169.0", signedIn: true }, subscriptions: [{ harness: "codex" as const, identity, signInNeeded: false }] };

/** Light theme, at a laptop's width and a phone's, in the test's output folder. */
async function shots(page: Page, name: string, locator = page.locator("body")) {
  for (const [label, width] of [["1280", 1280] as const, ["390", 390] as const]) {
    await page.setViewportSize({ width, height: 900 });
    await locator.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`${name}-${label}.png`), animations: "disabled" });
  }
}

test("a person stops Dispand at a share of their subscription: Your usage, a held Job and a held chat", async ({ page }) => {
  await openApp(page);
  runner = await FakeRunner.pair(page, "Limit box", clis);
  await page.goto("/settings/harnesses/runners");
  await page.getByRole("button", { name: /Limit box/ }).click();
  const card = page.getByRole("dialog").getByLabel("Codex", { exact: true });
  await card.getByRole("button", { name: "Enroll my subscription" }).click();
  const challenge = (await card.getByLabel("Challenge", { exact: true }).innerText()).trim();
  runner.reply({ type: "subscription.enroll", askId: "ask_1", harness: "codex", identity, challenge });
  const { enrollmentId } = await runner.waitFor("subscription.enrolled");
  await expect(card.getByText("Your subscription is enrolled on this runner.")).toBeVisible();
  await page.keyboard.press("Escape");

  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    name: "Codex on Limit box",
    runnerId: runner.runnerId,
    kind: "codex",
    permissionMode: "default",
  });
  const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Limit agent", harnessId: harness.id, systemPrompt: "" });
  const button = await rpc<{ id: string }>(page, "triggers/create", {
    agentId: agent.id,
    name: "Go",
    instructions: "Work.",
    config: { kind: "manual", placement: "button" },
  });
  const chatTrigger = await rpc<{ id: string }>(page, "triggers/create", {
    agentId: agent.id,
    name: "Talk",
    instructions: "",
    config: { kind: "manual", placement: "chat" },
  });
  const own = await rpc<{ id: string }>(page, "pages/create", { title: "A limited chat" });
  await rpc(page, "widgets/create", { pageId: own.id, type: "trigger-form", triggerId: chatTrigger.id, title: "Limited chat" });

  const resets = Date.now() + 82 * 60_000;
  // 86% of the 5-hour window is used; the person stops Dispand at 80%, on Your usage.
  runner.reply({
    type: "plan.limits",
    harness: "codex",
    enrollmentId,
    limits: { windows: [{ minutes: 300, usedPercent: 86, resetsAt: resets }], reached: false },
  });
  await page.goto("/usage");
  const select = page.getByRole("combobox", { name: "Dispand stops at, 5-hour" });
  await select.focus();
  await select.selectOption("80");
  await expect(page.getByRole("status").filter({ hasText: "Limit saved." })).toBeVisible();
  await expect(select).toBeFocused();
  await expect(page.getByText(/^Past your limit: Dispand waits until/)).toBeVisible();
  expect(await axeViolations(page)).toEqual([]);
  await shots(page, "your-usage", page.getByRole("region", { name: "Codex on Limit box" }));

  // A Job started by hand waits, and its page says why.
  const { runId } = await rpc<{ runId: string }>(page, "jobs/start", { triggerId: button.id });
  await page.goto(`/settings/workflows/runs/${runId}`);
  await expect(page.getByText(/^Waiting: your ChatGPT subscription's 5-hour window is past the 80% you set\. It goes on at /)).toBeVisible();
  await shots(page, "held-job");

  // A chat of theirs: the reply is replaced by a notice.
  await page.goto(`/p/${own.id}`);
  const chat = page.getByRole("region", { name: "Limited chat" });
  const input = chat.getByRole("textbox", { name: "Message", exact: true });
  await input.fill("Hello.");
  await chat.getByRole("button", { name: "Send", exact: true }).click();
  const notice = chat.getByRole("region", { name: "Your ChatGPT subscription's 5-hour window is past the 80% you set for Dispand (86% used)." });
  await expect(notice).toBeVisible();
  await expect(chat.getByText("Hello.", { exact: true })).toBeVisible();
  for (const control of [notice.getByRole("button", { name: "Continue anyway" }), notice.getByRole("link", { name: "Change the limit" })])
    expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await axeViolations(page, '[aria-label="Limited chat"]')).toEqual([]);
  await shots(page, "held-chat", chat);
  await notice.getByRole("button", { name: "Continue anyway" }).click();
  await expect(chat.getByRole("status").filter({ hasText: /^This conversation uses your subscription until .+, past your limit\.$/ })).toBeVisible();
  await expect(input).toBeFocused();

  // Work a consult holds under the chat (`runs.access` says it, no figures): the same notice, reached from the chat's run.
  await page.route("**/api/rpc/runs/access", async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    await route.fulfill({
      response: res,
      json: { ...body, json: { ...body.json, consultPlan: { harness: "codex", window: "300", until: new Date(resets).toISOString() } } },
    });
  });
  await page.reload();
  const consult = chat.getByRole("region", { name: "Work in this chat waits: your ChatGPT subscription's 5-hour window is past the 80% you set for Dispand." });
  await expect(consult).toBeVisible();
  expect(await axeViolations(page, '[aria-label="Limited chat"]')).toEqual([]);
  await shots(page, "held-consult", chat);
  const sent = page.waitForRequest((r) => r.url().endsWith("/api/rpc/jobs/continuePastPlanLimit"));
  await consult.getByRole("button", { name: "Continue anyway" }).click();
  expect((await sent).postDataJSON().json.runId).toMatch(/^run_/);

  // The limit is the person's on that CLI, kept after this test: the next specs read Your usage without it.
  await page.goto("/usage");
  await page.getByRole("combobox", { name: "Dispand stops at, 5-hour" }).selectOption("");
  await expect(page.getByRole("status").filter({ hasText: "Limit removed." })).toBeVisible();
});

test("a manager stops the work nobody waits for at a share of a runner's own login, on Spending", async ({ page }) => {
  await openApp(page);
  shared = await FakeRunner.pair(page, "Shared box", { codex: { version: "0.169.0", signedIn: true } });
  shared.reply({
    type: "plan.limits",
    harness: "codex",
    limits: {
      windows: [
        { minutes: 300, usedPercent: 86, resetsAt: Date.now() + 82 * 60_000 },
        { minutes: 10_080, usedPercent: 40, resetsAt: Date.now() + 3 * 86_400_000 },
      ],
      reached: false,
    },
  });
  await expect
    .poll(async () => {
      const list = await rpc<{ id: string; planLimits: object }[]>(page, "runners/list");
      return Object.keys(list.find((r) => r.id === shared!.runnerId)!.planLimits);
    })
    .toEqual(["codex"]);
  await page.goto("/settings/spending#spending-subscriptions");
  const table = page.getByRole("table", { name: "Codex on Shared box" });
  const select = table.getByRole("combobox", { name: "Dispand stops at, 5-hour" });
  await select.focus();
  await select.selectOption("80");
  await expect(page.getByRole("status").filter({ hasText: "Limit saved." })).toBeVisible();
  await expect(select).toBeFocused();
  await expect(table.getByText(/^Past this limit: work nobody waits for is held until/)).toBeVisible();
  expect((await select.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await axeViolations(page)).toEqual([]);
  await shots(page, "shared-login", table);
});
