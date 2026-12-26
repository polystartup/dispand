// Its "yzz" prefix is historical: it makes what it needs, so it passes anywhere in its chain.
import { expect, test } from "@playwright/test";
import { FakeRunner } from "./fake-runner.ts";
import { openApp } from "./session.ts";
import { rpc } from "./fixtures.ts";

let runner: FakeRunner | undefined;
test.afterAll(() => runner?.close());

// What the runner's supervisor reports for a Codex login; the same identity every time, or Dispand ends the enrollment.
const identity = `sha256:${"a".repeat(64)}`;
const codex = { version: "0.169.0", signedIn: true };
const reported = (signInNeeded: boolean) => ({ codex, subscriptions: [{ harness: "codex" as const, identity, signInNeeded }] });

test("a person enrolls their subscription from Settings, sees when it needs a fresh sign-in, and their own Job runs on it", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 1000 });
  await openApp(page);
  runner = await FakeRunner.pair(page, "Subscriber box", reported(false));

  await page.goto("/settings/harnesses/runners");
  await page.getByRole("button", { name: /Subscriber box/ }).click();
  const sheet = page.getByRole("dialog");
  const card = sheet.getByLabel("Codex", { exact: true });
  await expect(card.getByText("Not enrolled.")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("subscription-not-enrolled.png") });

  // Waiting for confirmation: the command holds no secret, the challenge is its own value.
  await card.getByRole("button", { name: "Enroll my subscription" }).click();
  await expect(card.getByText("Waiting for you to confirm it on the runner.")).toBeVisible();
  await expect(card.getByLabel("Command", { exact: true })).toHaveText("sudo docker exec -it dispand-runner dispand-runner enroll codex");
  const challenge = (await card.getByLabel("Challenge", { exact: true }).innerText()).trim();
  expect(challenge).toMatch(/^[A-Za-z0-9_-]{16,}$/);
  await expect(card.getByLabel("Command", { exact: true })).not.toContainText(challenge);
  await page.screenshot({ path: test.info().outputPath("subscription-waiting.png") });

  // The person confirms it on the runner: the app shows it enrolled and forgets the challenge.
  runner.reply({ type: "subscription.enroll", askId: "ask_1", harness: "codex", identity, challenge });
  expect((await runner.waitFor("subscription.enrolled")).enrollmentId).toBeTruthy();
  await expect(card.getByText("Your subscription is enrolled on this runner.")).toBeVisible();
  await expect(page.getByText(challenge)).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("subscription-enrolled.png") });

  // The runner reports its login can't renew: a fresh sign-in is needed, with the command and no link or code.
  await sheet.getByRole("button", { name: "Refresh CLIs" }).click();
  const asked = await runner.waitFor("clis.request");
  runner.reply({ type: "clis.replied", requestId: asked.requestId, clis: reported(true) });
  await expect(card.getByText(/A fresh sign-in is needed/)).toBeVisible();
  await expect(card.getByLabel("Command", { exact: true })).toHaveText("sudo docker exec -it dispand-runner dispand-runner sign-in codex -- --device-auth");
  await expect(card.getByRole("link")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("subscription-sign-in-needed.png") });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: /Subscriber box/ })).toContainText("Sign-in needed");
  await page.screenshot({ path: test.info().outputPath("subscription-runner-list.png") });

  // Their own attended Job on that runner waits for the sign-in and says so; once the runner reports the login serves
  // again, it runs on their subscription by itself, and the run says so.
  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    name: "Codex on Subscriber box",
    runnerId: runner.runnerId,
    kind: "codex",
    permissionMode: "default",
  });
  const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Personal agent", harnessId: harness.id, systemPrompt: "" });
  const trigger = await rpc<{ id: string }>(page, "triggers/create", {
    agentId: agent.id,
    name: "Go",
    instructions: "Work.",
    config: { kind: "manual", placement: "button" },
  });
  const { runId } = await rpc<{ runId: string }>(page, "jobs/start", { triggerId: trigger.id });
  await page.goto(`/settings/workflows/runs/${runId}`);
  await expect(page.getByText("Paused: its subscription needs a new sign-in on its runner")).toBeVisible();
  runner.reply({ type: "clis.replied", requestId: "signed-in-again", clis: reported(false) });
  const { start } = await runner.waitFor("session.start");
  expect(start.grant?.enrollmentId).toBeTruthy();
  await expect(page.getByText("Personal subscription")).toBeVisible();
  await expect(page.getByText("Paused: its subscription needs a new sign-in on its runner")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("subscription-run-credential.png") });

  // Revoked: it says so, and offers to enroll again.
  await page.goto("/settings/harnesses/runners");
  await page.getByRole("button", { name: /Subscriber box/ }).click();
  await card.getByRole("button", { name: "Stop using my subscription" }).click();
  await expect(card.getByText("Your enrollment was revoked.")).toBeVisible();
  await expect(card.getByRole("button", { name: "Enroll my subscription" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("subscription-revoked.png") });
});
