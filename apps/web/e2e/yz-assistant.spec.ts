import { expect as baseExpect, test, type Page } from "@playwright/test";
import { FakeRunner } from "./fake-runner.ts";
import { openApp, signIn } from "./session.ts";
import { rpc, stem } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";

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
  // The open conversation is the marked one.
  await expect(recent.getByRole("link", { name: /What fires a Job\?/ })).toHaveAttribute("aria-current", "page");

  // A new conversation starts empty, and is listed above the first.
  await page.getByRole("main").getByRole("button", { name: "New conversation", exact: true }).click();
  await expect(page).toHaveURL(/\/assistant\?run=new&/);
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
  await box.press("Enter");
  await expect(chat.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await expect(box).toHaveValue("Which cases would this affect?");
  await first.getByRole("button", { name: "Approve", exact: true }).click();
  expect((await runner!.waitFor("session.answer", WAIT_MS)).answer).toEqual({ kind: "permission", decision: "allow" });
  await expect(chat.getByText("You approved it")).toBeVisible();
  await expect(chat.getByRole("button", { name: "Approve" })).toHaveCount(0);

  const second = await ask(5, 2);
  await second.getByRole("button", { name: "Request changes" }).click();
  await second.getByRole("textbox", { name: "What should change?" }).fill("Approve it, but three at most");
  await second.evaluate((card) => card.scrollIntoView({ block: "start" }));
  await second.screenshot({ path: test.info().outputPath("proposal-revision.png"), animations: "disabled" });
  await second.getByRole("button", { name: "Send feedback" }).click();
  expect((await runner!.waitFor("session.answer", WAIT_MS)).answer).toEqual({ kind: "permission", decision: "deny", message: "Approve it, but three at most" });
  await expect(chat.getByText("You declined it: Approve it, but three at most")).toBeVisible();
  await expect(box).toHaveValue("Which cases would this affect?");

  // The Inbox shows both answered from the chat.
  await page.goto("/inbox");
  const done = page.getByRole("region", { name: "Done" });
  await expect(done.getByRole("article").filter({ hasText: "May the harness run 2 at once?" })).toContainText("Approved");
  await expect(done.getByRole("article").filter({ hasText: "May the harness run 5 at once?" })).toContainText("Denied: Approve it, but three at most");
});

test("a colleague reads the conversation as it streams, with its file, and can't send in it or stop it", async ({ page, browser }) => {
  test.skip(!runner || !harnessId, "needs Stem on the fake runner, from the first test");
  await openApp(page);
  await page.goto("/assistant?run=new");
  const chat = page.getByRole("region", { name: "Stem" });
  const chooser = page.waitForEvent("filechooser");
  await chat.getByRole("button", { name: "Attach a file" }).click();
  await (await chooser).setFiles({ name: "prices.txt", mimeType: "text/plain", buffer: Buffer.from("Tea: 4 euros") });
  await expect(chat.getByText("prices.txt")).toBeVisible();
  await chat.getByLabel("Message", { exact: true }).fill("Read our price list.");
  await chat.getByRole("button", { name: "Send" }).click();
  const { start } = await runner!.waitFor("session.start", WAIT_MS);
  await runner!.waitFor("session.send", WAIT_MS);
  runner!.emit(start.sessionId, { type: "text", delta: "I am reading it." });
  await expect(chat.getByText("I am reading it.")).toBeVisible();
  await expect(page).toHaveURL(/run=run_/);
  const runId = new URL(page.url()).searchParams.get("run")!;

  // Bo joins the workspace, in a browser of his own.
  const bo = { name: "Bo", email: "bo@example.test", password: "a colleague's own password" };
  const [scope] = await rpc<{ workspaceId: string; organizationId: string }[]>(page, "workspace/managed");
  const { token } = await rpc<{ token: string }>(page, "workspace/invite", { ...scope, email: bo.email, role: "member" });
  const elsewhere = await browser.newContext({ baseURL: server(), storageState: { cookies: [], origins: [] } });
  try {
    const his = await elsewhere.newPage();
    await rpc(his, "workspace/registerInvitation", { token, email: bo.email, name: bo.name, password: bo.password });
    await signIn(his, bo);

    // The one list names who started it, and opens it on its run's page.
    const listed = his.getByRole("region", { name: "Conversations" }).getByRole("link", { name: /Read our price list\./ });
    await expect(listed).toContainText("Stem · Ada");
    await listed.click();
    const onItsPage = (url: URL) => url.pathname === `/settings/workflows/runs/${runId}`;
    await expect(his).toHaveURL(onItsPage);
    const read = his.getByRole("main");
    await expect(read.getByText("Read-only: this run belongs to Ada.")).toBeVisible();
    // Over its title and on its step: the agent is named, though Bo has a Stem of his own.
    await expect(read.getByText("Stem", { exact: true })).toHaveCount(2);
    await expect(read.getByText("I am reading it.")).toBeVisible();
    // What is said while his page is open reaches it.
    runner!.emit(start.sessionId, { type: "text", delta: " Tea is at 4 euros." });
    await expect(read.getByText("I am reading it. Tea is at 4 euros.")).toBeVisible();
    const file = read.getByRole("link", { name: /prices\.txt/ });
    const body = await his.request.get((await file.getAttribute("href"))!);
    expect(await body.text()).toBe("Tea: 4 euros");
    await his.screenshot({ path: test.info().outputPath("colleague-run.png"), animations: "disabled" });

    // No way to act on it: none on the page, none in the chat's own address, none from the server.
    await expect(his.getByLabel("Message", { exact: true })).toHaveCount(0);
    await expect(read.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
    await his.goto(`/assistant?run=${runId}`);
    await hydrated(his);
    await expect(his).toHaveURL(onItsPage);
    for (const [path, input] of [
      ["sendChat", { runId, text: "From Bo" }],
      ["stop", { runId }],
    ] as const) {
      const refused = await his.request.post(`/api/rpc/runs/${path}`, { headers: { "x-csrf-token": "orpc" }, data: { json: input } });
      expect(refused.status(), path).toBe(404);
    }
    expect(runner!.received.filter((m) => m.type === "session.send" && m.text === "From Bo")).toEqual([]);
  } finally {
    await elsewhere.close();
  }
});
