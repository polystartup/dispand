import { expect, test, type Page } from "@playwright/test";
import { FakeRunner } from "./fake-runner.ts";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";

// A manager answers a question of someone's personal action, then that subscriber continues it: the real
// server, two people. On an app of its own (`playwright.config.ts`), where the person who started a run has
// a second before its question escalates (`DISPAND_STARTER_HOP_MS`, development only), rather than 72 h:
// that is the only way a manager's answer reaches a personal action, and no other spec's questions move there.
const BASE = "http://localhost:3107";
test.use({ baseURL: BASE });

const owner = { name: "Ada", email: "ada@example.com", password: "correct horse battery" };
const manager = { name: "Max", email: "max@example.test", password: "a-manager-password" };
// What the runner's supervisor reports for a Codex login; the same identity every time, or Dispand ends the enrollment.
const identity = `sha256:${"a".repeat(64)}`;
const clis = { codex: { version: "0.169.0", signedIn: true }, subscriptions: [{ harness: "codex" as const, identity, signInNeeded: false }] };

let runner: FakeRunner | undefined;
test.afterAll(() => runner?.close());

/** Signs `who` in on this app; its owner is created on its first launch (its server is fresh at each run). */
async function signIn(page: Page, who: typeof owner) {
  await page.goto("/");
  await expect(page).toHaveURL(/\/(setup|login)$/);
  await hydrated(page);
  if (page.url().endsWith("/setup")) {
    await page.getByLabel("Name").fill(who.name);
    await page.getByLabel("Organization (optional)").fill("Northwind");
    await page.getByLabel("Workspace (optional)").fill("Engineering");
    await page.getByLabel("Setup code").fill("dev-setup-code-0123456789");
    await page.getByLabel("Email").fill(who.email);
    await page.getByLabel("Password").fill(who.password);
    await page.getByRole("button", { name: "Create account" }).click();
  } else {
    await page.getByLabel("Email").fill(who.email);
    await page.getByLabel("Password").fill(who.password);
    await page.getByRole("button", { name: "Sign in" }).click();
  }
  await expect(page).toHaveURL(/\/(assistant)?$/, { timeout: 15_000 });
}

test("a manager answers a question of the subscriber's personal Job, and the subscriber continues it with one action", async ({ page, browser }) => {
  test.setTimeout(120_000);
  await signIn(page, owner);
  // A manager, who joined through an invitation, on a browser of their own.
  const [scope] = await rpc<{ workspaceId: string; organizationId: string }[]>(page, "workspace/managed");
  const { token } = await rpc<{ token: string }>(page, "workspace/invite", { ...scope, email: manager.email, role: "manager" });
  const joined = await page.request.post("/api/rpc/workspace/registerInvitation", {
    headers: { "x-csrf-token": "orpc" },
    data: { json: { token, email: manager.email, name: manager.name, password: manager.password } },
  });
  expect(joined.ok(), `registerInvitation: ${joined.status()}`).toBe(true);
  const elsewhere = await browser.newContext({ baseURL: BASE, storageState: { cookies: [], origins: [] } });
  const max = await elsewhere.newPage();
  await signIn(max, manager);

  // Ada enrolls her Codex subscription on her runner.
  const created = await rpc<{ runnerId: string; pairingCode: string }>(page, "runners/create", { name: "Subscriber box" });
  runner = await FakeRunner.pair(page, created.pairingCode, clis);
  const { challenge } = await rpc<{ challenge: string }>(page, "runners/startEnrollment", { runnerId: created.runnerId });
  runner.reply({ type: "subscription.enroll", askId: "ask_1", harness: "codex", identity, challenge });
  expect((await runner.waitFor("subscription.enrolled")).enrollmentId).toBeTruthy();

  // Max made the agent, which may escalate: past Ada, its questions reach him (its creator).
  const harness = await rpc<{ id: string }>(max, "harnesses/create", {
    name: "Codex on Subscriber box",
    runnerId: created.runnerId,
    kind: "codex",
    permissionMode: "default",
  });
  const agent = await rpc<{ id: string }>(max, "agents/create", { name: "Personal agent", harnessId: harness.id, systemPrompt: "", escalateMode: "auto" });
  const trigger = await rpc<{ id: string }>(max, "triggers/create", {
    agentId: agent.id,
    name: "Go",
    instructions: "Work.",
    config: { kind: "manual", placement: "button" },
  });

  // Ada's own attended Job runs on her subscription, and asks a question: Ada first, for a second, then Max.
  await rpc(page, "jobs/start", { triggerId: trigger.id });
  const { start } = await runner.waitFor("session.start");
  expect(start.grant?.enrollmentId).toBeTruthy();
  runner.emit(start.sessionId, {
    type: "question",
    questionId: "rq_region",
    payload: { kind: "choice", questions: [{ question: "Which region?", header: "Region", multiSelect: false, options: [{ label: "EU", description: "" }] }] },
  });
  // Ada's Inbox, read once her second is over, sends it on (check at use), as the scheduler's sweep would.
  await expect
    .poll(
      async () => {
        await rpc(page, "questions/list", { status: "pending" });
        return (await rpc<{ id: string }[]>(max, "questions/list", { status: "pending" })).length;
      },
      { timeout: 30_000 },
    )
    .toBe(1);

  await max.goto("/inbox");
  await hydrated(max);
  const theirs = max.getByRole("region", { name: "Waiting for you" }).getByRole("article");
  await expect(theirs.getByText("Which region?")).toBeVisible();
  await theirs.getByRole("radio", { name: "EU" }).check();
  await theirs.getByRole("button", { name: "Send answer" }).click();
  // Answered, it waits for the subscriber: nothing reaches her worker yet.
  await expect(max.getByRole("region", { name: "Done" }).getByText("Answered. Waiting for the subscriber to continue it.")).toBeVisible();

  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto("/inbox");
  await hydrated(page);
  const waiting = page.getByRole("region", { name: "Waiting for you" });
  const card = waiting.getByRole("article");
  await expect(card.getByText(/Someone else answered this on your personal action/)).toBeVisible();
  await expect(card.getByText("Answered by someone else")).toBeVisible();
  await expect(card.getByRole("button", { name: "Send answer" })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("subscription-consent-waiting.png") });
  const answers = () => runner!.received.filter((m) => m.type === "session.answer");
  // Until she continues, nothing reaches her worker.
  expect(answers()).toEqual([]);
  await card.getByRole("button", { name: "Continue with this answer" }).click();
  await expect(waiting.getByRole("article")).toHaveCount(0);
  // Max's answer reaches the worker that asked, once.
  await expect.poll(() => answers().length).toBe(1);
  expect(answers()[0]).toMatchObject({ sessionId: start.sessionId, questionId: "rq_region", answer: { kind: "choice", answers: { "Which region?": "EU" } } });
  await elsewhere.close();
});
