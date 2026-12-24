import { expect, test, type Browser, type Page } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { FakeRunner } from "./fake-runner.ts";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { signIn } from "./session.ts";

// A person passes an item to a colleague, who sees it arrive; a manager takes over one that waited. The real server, three
// people. On the app of consent-escalation.spec.ts (`playwright.config.ts`), where a manager may take an item over after
// 20 seconds instead of a day (`DISPAND_TAKE_OVER_MS`, development only). Approvals have no deadline, so none of them moves on its own there.
const BASE = "http://localhost:3107";
test.use({ baseURL: BASE });

const owner = { name: "Ada", email: "ada@example.com", password: "correct horse battery" };
const alex = { name: "Alex", email: "alex@example.test", password: "alex's own password" };
const noor = { name: "Noor", email: "noor@example.test", password: "noor's own password" };

let runner: FakeRunner | undefined;
test.afterAll(() => runner?.close());

/** A person who joined through an invitation, signed in on a browser of their own. */
async function colleague(page: Page, browser: Browser, who: typeof alex, role: "member" | "manager") {
  const [scope] = await rpc<{ workspaceId: string; organizationId: string }[]>(page, "workspace/managed");
  const { token } = await rpc<{ token: string }>(page, "workspace/invite", { ...scope, email: who.email, role });
  const joined = await page.request.post("/api/rpc/workspace/registerInvitation", {
    headers: { "x-csrf-token": "orpc" },
    data: { json: { token, email: who.email, name: who.name, password: who.password } },
  });
  expect(joined.ok(), `registerInvitation: ${joined.status()}`).toBe(true);
  const context = await browser.newContext({ baseURL: BASE, storageState: { cookies: [], origins: [] } });
  const there = await context.newPage();
  await signIn(there, who);
  return there;
}

/** Ada's Job, on a runner, that asks for an approval: `runId`, and the approval's `command`. */
async function approvalOf(page: Page, command: string) {
  runner ??= await FakeRunner.pair(page, "Inbox pass box");
  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    name: `Claude ${command}`,
    runnerId: runner.runnerId,
    kind: "claude-code",
    permissionMode: "default",
  });
  const agent = await rpc<{ id: string }>(page, "agents/create", { name: `Clerk ${command}`, harnessId: harness.id, systemPrompt: "" });
  const trigger = await rpc<{ id: string }>(page, "triggers/create", {
    agentId: agent.id,
    name: "Go",
    instructions: "Work.",
    config: { kind: "manual", placement: "button" },
  });
  const { runId } = await rpc<{ runId: string }>(page, "jobs/start", { triggerId: trigger.id });
  const { start } = await runner.waitFor("session.start");
  runner.emit(start.sessionId, {
    type: "question",
    questionId: `rq_${command}`,
    payload: { kind: "permission", toolName: "Bash", input: { command }, canAlwaysAllow: false },
  });
  return { runId, agent: `Clerk ${command}` };
}

test("a person passes an approval to a colleague, who sees it arrive", async ({ page, browser }) => {
  test.setTimeout(120_000);
  await signIn(page, owner);
  const max = await colleague(page, browser, alex, "member");
  const { agent } = await approvalOf(page, "ls");

  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto("/inbox");
  await hydrated(page);
  const card = page.getByRole("article", { name: `Approval from ${agent}` });
  await card.getByRole("button", { name: "More for this item" }).click();
  await page.getByRole("menuitem", { name: "Pass to…" }).click();
  const dialog = page.getByRole("dialog", { name: "Pass this to a colleague" });
  await expect(dialog.getByRole("option", { name: "Alex, Member" })).toBeVisible();
  await dialog.getByRole("searchbox", { name: "Search by name" }).fill("nobody of that name");
  await expect(dialog.getByRole("status")).toHaveText("No one by that name.");
  expect(await axeViolations(page, "[role=dialog]")).toEqual([]);
  await dialog.getByRole("searchbox", { name: "Search by name" }).fill("ale");
  expect(await axeViolations(page, "[role=dialog]")).toEqual([]);
  await dialog.getByRole("option", { name: "Alex, Member" }).click();
  await dialog.getByRole("button", { name: "Pass to Alex" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Passed to Alex." })).toBeVisible();
  await expect(card).toHaveCount(0);

  // Alex has it as his own, and is told who passed it.
  await max.goto("/inbox");
  await hydrated(max);
  const theirs = max.getByRole("article", { name: `Approval from ${agent}` });
  await expect(theirs.getByText("Ada passed this to you.")).toBeVisible();
  await expect(theirs.getByRole("button", { name: "Allow", exact: true })).toBeVisible();
  await expect(theirs.getByText("Remember")).toHaveCount(0);
  // And it is no longer Ada's.
  await page.reload();
  await hydrated(page);
  await expect(page.getByRole("article", { name: `Approval from ${agent}` })).toHaveCount(0);
});

test("a manager takes over an approval that waited, and the person it left no longer has it", async ({ page, browser }) => {
  test.setTimeout(120_000);
  await signIn(page, owner);
  const manager = await colleague(page, browser, noor, "manager");
  const { runId, agent } = await approvalOf(page, "pwd");

  await manager.setViewportSize({ width: 1100, height: 900 });
  await manager.goto(`/settings/workflows/runs/${runId}`);
  await hydrated(manager);
  // Before it has waited long enough: the line, and no way to take it over.
  await expect(manager.getByText(/^Waiting on Ada since /)).toBeVisible();
  await expect(manager.getByRole("button", { name: "More for this item" })).toHaveCount(0);
  // Waited `DISPAND_TAKE_OVER_MS` since before the page opened: long enough that opening it never uses it up.
  await manager.waitForTimeout(20_500);
  await manager.reload();
  await hydrated(manager);
  await manager.getByRole("button", { name: "More for this item" }).click();
  await manager.getByRole("menuitem", { name: "Take over" }).click();
  const confirm = manager.getByRole("dialog", { name: "Take over this Approval?" });
  await expect(confirm.getByText("It moves to your Inbox, and Ada can no longer answer it.")).toBeVisible();
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
  expect(await axeViolations(manager, "[role=dialog]")).toEqual([]);
  await confirm.getByRole("button", { name: "Take over" }).click();
  // The line that takes the focus, which says it again under the list.
  await expect(manager.getByRole("status").getByText("Taken over by Noor", { exact: true })).toBeVisible();

  await manager.goto("/inbox");
  await hydrated(manager);
  await expect(manager.getByRole("article", { name: `Approval from ${agent}` })).toBeVisible();
  await page.goto("/inbox");
  await hydrated(page);
  await expect(page.getByRole("article", { name: `Approval from ${agent}` })).toHaveCount(0);

  // Passed back from the Job's page: the line that says so stays in sight, with focus, once the item's fold closes.
  await manager.goto(`/settings/workflows/runs/${runId}`);
  await hydrated(manager);
  await manager.getByRole("button", { name: "More for this item" }).click();
  await manager.getByRole("menuitem", { name: "Pass to…" }).click();
  await manager.getByRole("option", { name: "Ada, Owner" }).click();
  await manager.getByRole("button", { name: "Pass to Ada" }).click();
  await expect(manager.getByText("Passed to Ada.", { exact: true })).toBeFocused();
  await expect(manager.getByText("Passed to Ada.", { exact: true })).toBeVisible();
});
