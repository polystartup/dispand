import { expect as baseExpect, test, type Page } from "@playwright/test";
import { FakeRunner } from "./fake-runner.ts";
import { openApp } from "./session.ts";
import { rpc, stem } from "./fixtures.ts";

/** The app of the project this spec runs in ("main-1" to "main-4" each have their own). */
const server = () => test.info().project.use.baseURL!;

// Generous waits: on a loaded machine the run, its stream and the fake runner can each take a few seconds.
const WAIT_MS = 20_000;
const expect = baseExpect.configure({ timeout: WAIT_MS });
test.describe.configure({ timeout: 120_000 });

let runner: FakeRunner | undefined;
let harnessId: string | undefined;
test.afterAll(() => runner?.close());

/** Calls one of the Job's tools on its endpoint, as its CLI session would, with the Job's token. */
async function jobTool<T>(page: Page, token: string, name: string, args: unknown): Promise<T> {
  const res = await page.request.post(`${server()}/mcp/job`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
    data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  });
  expect(res.ok(), `${name}: ${res.status()}`).toBe(true);
  const body = await res.text();
  // A JSON body, or one server-sent event.
  const json = body.trimStart().startsWith("{")
    ? body
    : body
        .split("\n")
        .find((line) => line.startsWith("data: "))!
        .slice(6);
  const result = (JSON.parse(json) as { result: { content: { text: string }[]; isError?: boolean } }).result;
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return JSON.parse(result.content[0]!.text) as T;
}

test("a conversation started in the sidebar reaches its Job", async ({ page }) => {
  await openApp(page);
  const created = await rpc<{ runnerId: string; pairingCode: string }>(page, "runners/create", { name: "Assistant box" });
  runner = await FakeRunner.pair(page, created.pairingCode);
  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    name: "Claude on Assistant box",
    runnerId: created.runnerId,
    kind: "claude-code",
    permissionMode: "default",
  });
  harnessId = harness.id;
  // Stem, on its own runner when another spec started it (gone since): moved to this one.
  await stem(page, harness.id);
  const { agentId } = await rpc<{ agentId: string }>(page, "agents/assistant");
  const agent = await rpc<{ name: string; systemPrompt: string; skills: { packageId: string }[] }>(page, "agents/get", { id: agentId });
  const skillPackageIds = agent.skills.map((s) => s.packageId);
  await rpc(page, "agents/update", { id: agentId, name: agent.name, harnessId: harness.id, systemPrompt: agent.systemPrompt, skillPackageIds, toolIds: [] });

  // The page read Stem's absence before it was started: a new load reads it.
  await openApp(page);
  const sidebar = page.getByRole("navigation", { name: "Main" });
  await sidebar.getByRole("button", { name: "New conversation", exact: true }).click();
  await expect(page).toHaveURL(/\/assistant\?run=new$/);

  const chat = page.getByRole("region", { name: "Stem" });
  await chat.getByLabel("Message", { exact: true }).fill("What fires a Job?");
  await chat.getByRole("button", { name: "Send" }).click();
  const { start } = await runner.waitFor("session.start", WAIT_MS);
  expect(start.interactive).toBe(true);
  expect(start.systemPrompt).toMatch(/^You are Stem, the built-in agent of this Dispand workspace/);
  expect((await runner.waitFor("session.send", WAIT_MS)).text).toBe("What fires a Job?");
  runner.emit(start.sessionId, { type: "text", delta: "A trigger does." });
  await expect(chat.getByText("A trigger does.")).toBeVisible();

  // The URL holds the conversation: a reload reopens it.
  await expect(page).toHaveURL(/\/assistant\?run=run_/);
  await page.reload();
  await expect(chat.getByText("A trigger does.")).toBeVisible();

  const recent = sidebar.getByRole("region", { name: "Conversations" });
  const personal = recent.getByRole("button", { name: "Yours", exact: true });
  await expect(personal).toHaveAttribute("aria-expanded", "true");
  await personal.click();
  await expect(personal).toHaveAttribute("aria-expanded", "false");
  // Nobody shared one: no group for it.
  await expect(recent.getByRole("button", { name: "Shared by others", exact: true })).toHaveCount(0);
  await personal.click();
  await expect(personal).toHaveAttribute("aria-expanded", "true");

  // A new conversation starts empty, and is listed above the first.
  await page.getByRole("main").getByRole("button", { name: "New conversation", exact: true }).click();
  await expect(page).toHaveURL(/\/assistant\?(.+&)?run=new(&|$)/);
  await expect(chat.getByText("Describe your business or use case and how you'd like to automate it.")).toBeVisible();
  await expect(chat.getByText("A trigger does.")).toBeHidden();
  await chat.getByLabel("Message", { exact: true }).fill("And what stops one?");
  await chat.getByRole("button", { name: "Send" }).click();
  const second = await runner.waitFor("session.start", WAIT_MS);
  expect((await runner.waitFor("session.send", WAIT_MS)).text).toBe("And what stops one?");
  runner.emit(second.start.sessionId, { type: "text", delta: "Stopping it does." });
  await expect(chat.getByText("Stopping it does.")).toBeVisible();
  await expect(recent.getByRole("link").filter({ hasText: /And what stops one\?|What fires a Job\?/ })).toHaveText([
    /And what stops one\?/,
    /What fires a Job\?/,
  ]);

  // Opening the first shows its messages, not the second's.
  await recent.getByRole("link", { name: /What fires a Job\?/ }).click();
  await expect(chat.getByText("A trigger does.")).toBeVisible();
  await expect(chat.getByText("Stopping it does.")).toBeHidden();

  // It is listed with the other agents; its page is an agent's, its name kept.
  const assistant = await rpc<{ agentId: string }>(page, "agents/assistant");
  await page.goto(`/settings/agents/${assistant.agentId}`);
  await expect(page.getByLabel("Name")).toBeDisabled();
  await expect(page.getByRole("checkbox", { name: /Change tables and fields/ })).toBeChecked();
});

test("a proposal in Stem's chat: approved or revised on its card while the message draft stays intact", async ({ page }) => {
  test.skip(!runner || !harnessId, "needs Stem on the fake runner, from the test above");
  await openApp(page);
  await page.goto("/assistant?run=new");
  const chat = page.getByRole("region", { name: "Stem" });
  const box = chat.getByLabel("Message", { exact: true });
  await box.fill("Let the Assistant box run two sessions at once.");
  await chat.getByRole("button", { name: "Send" }).click();
  const { start } = await runner!.waitFor("session.start", WAIT_MS);
  await runner!.waitFor("session.send", WAIT_MS);
  await expect(chat.getByRole("button", { name: "Approve" })).toHaveCount(0);

  // Each request names the exact proposal the card can answer.
  const ask = async (maxWorking: number, n: number) => {
    const { proposalId } = await jobTool<{ proposalId: string }>(page, start.jobToken!, "propose", {
      outcome: "Set it up",
      difference: "It works once approved.",
      items: [{ tool: "harnesses_set_limit", input: { id: harnessId, maxWorking } }],
    });
    runner!.emit(start.sessionId, {
      type: "question",
      questionId: `rq_${n}`,
      payload: {
        kind: "permission",
        toolName: "request_approval",
        input: { message: `May the harness run ${maxWorking} at once?`, proposal: proposalId },
        canAlwaysAllow: false,
      },
    });
    const card = chat.getByRole("region", { name: "Proposal" }).filter({ hasText: `May the harness run ${maxWorking} at once?` });
    await expect(card.getByText("Change how many sessions of a harness work at once")).toBeVisible();
    return card;
  };
  // Room for the message above the card: the quote toolbar shows over a selection in view.
  await page.setViewportSize({ width: 1280, height: 1000 });
  const first = await ask(2, 1);
  const said = chat.getByText("Let the Assistant box run two sessions at once.", { exact: true });
  // Selected again until the toolbar takes it: the thread may still scroll to its end meanwhile.
  await expect(async () => {
    await said.scrollIntoViewIfNeeded();
    await said.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await page.getByRole("button", { name: "Quote in reply", exact: true }).click({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(chat.getByLabel("Quoted text")).toContainText("Let the Assistant box run two sessions at once.");
  await box.fill("Which cases would this affect?");
  await expect(chat.getByText("To ask for changes, just reply. Nothing is approved by replying.")).toBeVisible();
  await first.getByRole("button", { name: "Approve", exact: true }).click();
  expect((await runner!.waitFor("session.answer", WAIT_MS)).answer).toEqual({ kind: "permission", decision: "allow" });
  await expect(chat.getByText("You approved it")).toBeVisible();
  await expect(chat.getByRole("button", { name: "Approve" })).toHaveCount(0);
  await expect(box).toHaveValue("Which cases would this affect?");

  const second = await ask(5, 2);
  await box.fill("Approve it, but three at most");
  await second.evaluate((card) => card.scrollIntoView({ block: "start" }));
  await second.screenshot({ path: test.info().outputPath("proposal-revision.png"), animations: "disabled" });
  // Just replied: nothing is approved, whatever the words say, and they go to the agent as themselves.
  await box.press("Enter");
  expect((await runner!.waitFor("session.answer", WAIT_MS)).answer).toMatchObject({ kind: "permission", decision: "deny" });
  expect((await runner!.waitFor("session.send", WAIT_MS)).text).toContain("Approve it, but three at most");
  await expect(chat.getByText("You replied instead of approving")).toBeVisible();
  await expect(chat.getByText("Approve it, but three at most")).toHaveCount(1);
  await expect(box).toHaveValue("");

  // The Inbox shows both answered from the chat.
  await page.goto("/inbox");
  const done = page.getByRole("region", { name: "Done" });
  await expect(done.getByRole("article").filter({ hasText: "May the harness run 2 at once?" })).toContainText("Approved");
  await expect(done.getByRole("article").filter({ hasText: "May the harness run 5 at once?" })).toContainText("Answered in the conversation, not approved");
});

test("a skill command in the chat of another agent that changes the workspace, and none in one that doesn't", async ({ page }) => {
  test.skip(!runner || !harnessId, "needs the fake runner, from the first test above");
  await openApp(page);
  const { packageId } = await rpc<{ packageId: string }>(page, "skills/create", {
    name: "greet-client",
    description: "How we greet a client",
    instructions: "Say hello.",
    requiredToolIds: [],
  });
  const chatOf = async (name: string, bundles: string[]) => {
    const { id } = await rpc<{ id: string }>(page, "agents/create", { name, harnessId, systemPrompt: "", bundles });
    const { triggerId } = await rpc<{ triggerId: string }>(page, "agents/chat", { agentId: id });
    await page.goto(`/assistant?run=new&trigger=${triggerId}&agent=${id}`);
    return page.getByLabel("Message", { exact: true });
  };
  const option = page.getByRole("option", { name: /greet-client/ });
  const box = await chatOf("Operator", ["data", "configure"]);
  // Typed before the agents are read, "/" offers nothing yet: again until it does.
  await expect(async () => {
    await box.fill("/greet");
    await expect(option).toBeVisible({ timeout: 2_000 });
  }).toPass();
  await box.press("Enter");
  await expect(box).toHaveValue("/greet-client:greet-client ");
  await box.pressSequentially("Acme");
  await box.press("Enter");
  expect(JSON.stringify((await runner!.waitFor("session.start", WAIT_MS)).start.skills)).toContain(packageId);
  expect((await runner!.waitFor("session.send", WAIT_MS)).text).toContain("greet-client Acme");

  const plain = await chatOf("Clerk only", ["data"]);
  // Its name read, so are its rights: "/" opens no picker, not even an empty one.
  await page
    .getByRole("button", { name: /Clerk only/ })
    .first()
    .waitFor();
  await plain.fill("/greet");
  await expect(plain).toHaveValue("/greet");
  await expect(page.getByRole("listbox", { name: "Commands and skills" })).toHaveCount(0);
});
