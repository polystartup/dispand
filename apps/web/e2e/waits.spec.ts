// It makes what it needs (a runner, an agent, its triggers), so it passes anywhere in its chain.
import { expect as baseExpect, type Locator, type Page, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { FakeRunner } from "./fake-runner.ts";
import { jobTool, rpc } from "./fixtures.ts";
import { openApp } from "./session.ts";

const WAIT_MS = 20_000;
const expect = baseExpect.configure({ timeout: WAIT_MS });
test.describe.configure({ timeout: 180_000 });

let runner: FakeRunner | undefined;
test.afterAll(() => runner?.close());

const HOUR = 3_600_000;

/** Light and dark, at a laptop's width, in the test's output folder. */
async function shots(page: Page, name: string, locator?: Locator) {
  await page.setViewportSize({ width: 1280, height: 900 });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await locator?.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`${name}-${colorScheme}.png`), animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: "light" });
}

test("a waiting Job's line, Go on now and Change deadline; a waiting chat's card; the agent's switch", async ({ page }) => {
  await openApp(page);
  runner = await FakeRunner.pair(page, "Waits box");
  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    name: "Claude on Waits box",
    runnerId: runner.runnerId,
    kind: "claude-code",
    permissionMode: "default",
  });
  const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Order watcher", harnessId: harness.id, systemPrompt: "" });
  const button = await rpc<{ id: string }>(page, "triggers/create", {
    agentId: agent.id,
    name: "Watch",
    instructions: "Watch the order.",
    config: { kind: "manual", placement: "button" },
  });
  await rpc(page, "triggers/create", { agentId: agent.id, name: "Talk", config: { kind: "manual", placement: "chat" } });

  // A Job whose agent waits two hours: its page says until when, with Go on now and Change deadline.
  const { runId } = await rpc<{ runId: string }>(page, "jobs/start", { triggerId: button.id });
  const { start } = await runner.waitFor("session.start", WAIT_MS);
  const until = new Date(Date.now() + 2 * HOUR).toISOString();
  expect(await jobTool<{ waiting: boolean }>(page, start.jobToken!, "jobs_wait", { until })).toMatchObject({ waiting: true });
  await page.goto(`/settings/workflows/runs/${runId}`);
  const line = page.getByText(/^Waiting until /);
  await expect(line).toBeVisible();
  await expect(line.locator("time")).toHaveAttribute("datetime", until);
  const goOn = page.getByRole("button", { name: "Go on now" });
  for (const control of [goOn, page.getByRole("button", { name: "Change deadline" })]) expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await axeViolations(page)).toEqual([]);
  await shots(page, "job-page-line", line);

  // Change deadline: a time past its limit is refused in words, a good one saved.
  await page.getByRole("button", { name: "Change deadline" }).click();
  const dialog = page.getByRole("dialog", { name: "Change deadline" });
  const field = dialog.getByLabel("New deadline");
  await expect(field).toBeFocused();
  expect(await axeViolations(page, '[role="dialog"]')).toEqual([]);
  await shots(page, "change-deadline");
  await field.fill("2020-01-01T09:00");
  await dialog.getByRole("button", { name: "Save deadline" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(/^Pick a time between now and /);
  const later = new Date(Date.now() + 26 * HOUR);
  const local = new Date(later.getTime() - later.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  await field.fill(local);
  await dialog.getByRole("button", { name: "Save deadline" }).click();
  await expect(dialog).toBeHidden();
  await expect(line.locator("time")).not.toHaveAttribute("datetime", until);

  // Go on now: no confirmation, the line says so and takes the focus.
  await goOn.click();
  const ended = page.getByText("You ended the wait. The agent was told.");
  await expect(ended).toBeVisible();
  await expect(page.getByRole("button", { name: "Go on now" })).toHaveCount(0);

  // A chat that waits: its card under the answer.
  await page.goto(`/assistant?agent=${agent.id}&run=new`);
  const chat = page.getByRole("region", { name: "Order watcher" });
  await chat.getByLabel("Message", { exact: true }).fill("Tell me when the order ships.");
  await chat.getByRole("button", { name: "Send" }).click();
  const { start: talk } = await runner.waitFor("session.start", WAIT_MS);
  await runner.waitFor("session.send", WAIT_MS);
  runner.emit(talk.sessionId, { type: "text", delta: "I'll check again in an hour." });
  await expect(chat.getByText("I'll check again in an hour.")).toBeVisible();
  await jobTool(page, talk.jobToken!, "jobs_wait", { until: new Date(Date.now() + HOUR).toISOString() });
  await expect(chat.getByText("Send a message to end the wait.")).toBeVisible();
  await expect(chat.getByRole("button", { name: "Go on now" })).toBeVisible();
  expect(await axeViolations(page, '[aria-label="Order watcher"]')).toEqual([]);
  await shots(page, "chat-card", chat.getByText("Send a message to end the wait."));

  // The agent's switch, on its settings, under its tools.
  await page.goto(`/settings/agents/${agent.id}`);
  const toggle = page.getByRole("switch", { name: "Can wait before going on" });
  await expect(toggle).toBeChecked();
  await expect(page.getByText("Turning this off doesn't end waits already open.")).toBeVisible();
  await shots(page, "agent-switch", toggle);
  await toggle.click();
  await expect.poll(async () => (await rpc<{ canWait: boolean }>(page, "agents/get", { id: agent.id })).canWait).toBe(false);
  await rpc(page, "agents/setCanWait", { agentId: agent.id, on: true });
});
