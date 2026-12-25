import { expect as baseExpect, test } from "@playwright/test";
import { AUDIT_SENTINELS } from "./audit.ts";
import { FakeRunner } from "./fake-runner.ts";
import { expectBadgeMatchesCount, pendingIds, rpc, stem } from "./fixtures.ts";
import { openApp } from "./session.ts";

// Generous waits: on a loaded machine the run, its stream and the fake runner can each take a few seconds.
const WAIT_MS = 20_000;
const expect = baseExpect.configure({ timeout: WAIT_MS });
test.describe.configure({ timeout: 180_000 });

let runner: FakeRunner | undefined;
test.afterAll(() => runner?.close());

test("a Job chat completes without asking the owner to confirm empty outputs", async ({ page }) => {
  await openApp(page);
  const local = await FakeRunner.pair(page, "Completion box");
  try {
    const harness = await rpc<{ id: string }>(page, "harnesses/create", {
      name: "Completion harness",
      runnerId: local.runnerId,
      kind: "claude-code",
      permissionMode: "default",
    });
    const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Completion partner", harnessId: harness.id, systemPrompt: "" });
    const trigger = await rpc<{ id: string }>(page, "triggers/create", {
      agentId: agent.id,
      name: "Finish a conversation",
      instructions: "Finish when ready.",
      config: { kind: "manual", placement: "chat" },
    });
    const { runId } = await rpc<{ runId: string }>(page, "jobs/start", { triggerId: trigger.id });
    const { start } = await local.waitFor("session.start", WAIT_MS);
    expect(start.interactive).toBe(true);
    expect(start.expectedOutputs).toEqual([]);
    local.emit(start.sessionId, { type: "text", delta: "All done." });
    local.emit(start.sessionId, { type: "outputs-accepted", values: {} });
    await expect.poll(async () => (await rpc<{ status: string }>(page, "jobs/get", { id: runId })).status).toBe("succeeded");
    await page.goto(`/settings/workflows/runs/${runId}`);
    // The transcript is open.
    await expect(page.getByText("Transcript (1)", { exact: true })).toBeVisible();
    await expect(page.getByText("All done.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Go ahead", exact: true })).toHaveCount(0);
    await expect(page.getByText(/End this chat/)).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("chat-auto-complete.png"), fullPage: true });
  } finally {
    local.close();
  }
});

test("a chat widget on a page: inline question, confirmation, then the next step's result", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await openApp(page);
  runner = await FakeRunner.pair(page, "Journey box");
  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    name: "Claude on Journey box",
    runnerId: runner.runnerId,
    kind: "claude-code",
    permissionMode: "default",
  });
  await stem(page, harness.id);
  const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Idea partner", harnessId: harness.id, systemPrompt: "" });
  const workflow = await rpc<{ id: string }>(page, "workflows/create", { name: "Plan an idea" });
  await rpc(page, "workflows/update", {
    id: workflow.id,
    name: "Plan an idea",
    def: {
      trigger: { type: "manual", field: { id: "n_chat", key: "chat", type: "chat", label: "Chat", agentId: agent.id, prompt: "Find an idea with the owner." } },
      steps: [{ id: "n_write", key: "write", type: "agent", name: "Write it up", agentId: agent.id, prompt: "Write about {{chat.idea}}." }],
      edges: [{ from: "n_chat", to: "n_write" }],
    },
  });

  // Add the widget from the sheet; its title defaults to the workflow name and can be renamed.
  const own = await rpc<{ id: string }>(page, "pages/create", { title: "Ideas" });
  await page.goto(`/p/${own.id}`);
  await page.getByRole("button", { name: "Add widget" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Workflow: Plan an idea" }).click();
  const widget = page.getByRole("region", { name: "Plan an idea" });
  await expect(widget).toBeVisible();
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("Widget title").fill("Plan an idea now");
  await page.getByLabel("Widget title").press("Enter");
  await page.getByRole("button", { name: "Done" }).click();
  const chat = page.getByRole("region", { name: "Plan an idea now" });
  await expect(chat).toBeVisible();

  // The composer grows for multiline drafts, then returns to one line.
  const input = chat.getByRole("textbox", { name: "Message", exact: true });
  const initialHeight = (await input.boundingBox())!.height;
  await input.fill("One\nTwo\nThree");
  await expect.poll(async () => (await input.boundingBox())!.height).toBeGreaterThan(initialHeight);

  // The first message starts the run.
  await chat.getByRole("textbox", { name: "Message", exact: true }).fill("Hello");
  await chat.getByRole("button", { name: "Send" }).click();
  const { start } = await runner.waitFor("session.start", WAIT_MS);
  expect(start.interactive).toBe(true);
  expect(start.expectedOutputs.map((o) => o.name)).toEqual(["idea"]);
  expect((await runner.waitFor("session.send", WAIT_MS)).text).toBe("Hello");
  // In the transcript only: until the send resolves, the textarea still holds "Hello" and the
  // "Say hello to start." placeholder shows. A text match on both is a strict mode violation,
  // which fails at once instead of waiting.
  await expect(chat.getByRole("listitem").getByText("Hello", { exact: true })).toBeVisible();

  runner.emit(start.sessionId, { type: "text", delta: "Hi! Let's " });
  runner.emit(start.sessionId, { type: "text", delta: "find an idea." });
  await expect(chat.getByText("Hi! Let's find an idea.")).toBeVisible();
  const searched = `newsletter ideas ${AUDIT_SENTINELS.callArgument}`;
  runner.emit(start.sessionId, { type: "tool", name: "WebSearch", status: "started", args: [{ name: "query", value: searched }] });
  // The words and the tool's trace are the turn's work: a line, collapsed.
  await chat.getByRole("button", { name: /^Worked for/ }).click();
  await expect(chat.getByText("WebSearch")).toBeVisible();
  // Its row says what it searched, and opens to it (zzz-telemetry.spec.ts: never in telemetry or Audit).
  const search = chat.getByRole("button", { name: /^WebSearch/ });
  await search.click();
  await expect(search).toHaveAttribute("aria-expanded", "true");
  await expect(chat.locator("dd", { hasText: searched })).toBeVisible();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const example =
    "## A starting point\n\n" +
    Array.from({ length: 12 }, (_, i) => `- Idea ${i + 1}: a useful update for readers`).join("\n") +
    '\n\nHere is a small example:\n\n```ts\nconst idea = "A weekly newsletter";\n```';
  runner.emit(start.sessionId, { type: "text", delta: example });
  await expect(chat.getByRole("heading", { name: "A starting point" })).toBeVisible();
  // A copy finishes after the click returns (here 750ms later), and the page says "Copied" once it has: that is when to read.
  await page.evaluate(() => {
    const write = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = (text) => new Promise((done) => setTimeout(done, 750)).then(() => write(text));
  });
  const copyCode = chat.getByRole("button", { name: "Copy code" });
  await copyCode.click();
  await expect(copyCode.getByRole("status")).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('const idea = "A weekly newsletter";\n');
  const copyMessage = chat.getByRole("button", { name: "Copy message" }).last();
  await copyMessage.click();
  await expect(copyMessage.getByRole("status")).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(example);
  const viewport = chat.locator('[aria-live="polite"]');
  await expect.poll(() => viewport.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await viewport.hover();
  await page.mouse.wheel(0, -10000);
  const jump = chat.getByRole("button", { name: "Jump to latest message" });
  await expect(jump).toBeVisible();
  await jump.click();
  await expect(jump).toBeHidden();
  await chat.screenshot({ path: test.info().outputPath("chat-controls-light.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "dark" });
  await chat.screenshot({ path: test.info().outputPath("chat-controls-dark.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "light" });
  // Other specs may have left questions waiting (and they end while this runs): only this question is followed.
  const pending = () => pendingIds(page);
  const before = await pending();
  runner.emit(start.sessionId, {
    type: "question",
    questionId: "aq_1",
    payload: {
      kind: "choice",
      questions: [
        {
          question: "Who is it for?",
          header: "Audience",
          options: [{ label: "Makers", description: "People who build things" }, { label: "Shops" }],
          multiSelect: false,
        },
      ],
    },
  });
  await expect(chat.getByRole("radio", { name: /Makers/ })).toBeVisible();
  // Also counted in the Inbox.
  const asked = (await pending()).filter((id) => !before.includes(id));
  expect(asked).toHaveLength(1);
  await expectBadgeMatchesCount(page, WAIT_MS);
  await page.screenshot({ path: test.info().outputPath("home-chat-light.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: test.info().outputPath("home-chat-dark.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "light" });

  // Opening the page again shows the conversation, with the question still waiting inline.
  await page.reload();
  await expect(chat.getByRole("heading", { name: "A starting point" })).toBeVisible();
  await chat.getByRole("radio", { name: /Makers/ }).click();
  await chat.getByRole("button", { name: "Send answer" }).click();
  const answered = await runner.waitFor("session.answer", WAIT_MS);
  expect(answered).toMatchObject({ sessionId: start.sessionId, questionId: "aq_1", answer: { kind: "choice", answers: { "Who is it for?": "Makers" } } });
  await expect(chat.getByRole("radio", { name: /Makers/ })).toHaveCount(0);
  await expect.poll(pending).not.toContain(asked[0]);
  await expectBadgeMatchesCount(page, WAIT_MS);

  // submit_outputs: the owner confirms the values, then the next step runs.
  runner.emit(start.sessionId, { type: "tool", name: "submit_outputs", status: "started" });
  runner.emit(start.sessionId, { type: "question", questionId: "aq_2", payload: { kind: "confirm-outputs", values: { idea: "x" } } });
  await chat.getByRole("button", { name: "Go ahead" }).click();
  expect((await runner.waitFor("session.answer", WAIT_MS)).answer).toEqual({ kind: "confirm-outputs", confirmed: true });
  runner.emit(start.sessionId, { type: "outputs-accepted", values: { idea: "x" } });

  const next = (await runner.waitFor("session.start", WAIT_MS)).start;
  expect(next.prompt).toBe("Write about x.");
  await expect(chat.getByText("Write it up")).toBeVisible();
  runner.emit(next.sessionId, { type: "result", text: "A post about x." });
  await expect(chat.getByText("A post about x.")).toBeVisible();
  await expect(chat.getByText("All done")).toBeVisible();
  // The finished workflow's chat can go on in the same run (its follow-up doesn't run again).
  await expect(chat.getByRole("textbox", { name: "Message", exact: true })).toBeEnabled();

  // The workflow changes afterwards: the run still shows its own version's names and its transcript.
  await rpc(page, "workflows/update", {
    id: workflow.id,
    name: "Plan an idea",
    def: {
      trigger: { type: "manual", field: { id: "n_talk", key: "chat", type: "chat", label: "Talk", agentId: agent.id, prompt: "Find an idea." } },
      steps: [{ id: "n_publish", key: "publish", type: "agent", name: "Publish it", agentId: agent.id, prompt: "Publish {{chat.idea}}." }],
      edges: [{ from: "n_talk", to: "n_publish" }],
    },
  });
  await page.reload();
  await expect(chat.getByRole("heading", { name: "A starting point" })).toBeVisible();
  await expect(chat.getByText("Write it up")).toBeVisible();
  await expect(chat.getByText("A post about x.")).toBeVisible();
  await expect(chat.getByText("Publish it")).toHaveCount(0);

  await chat.getByRole("button", { name: "New conversation" }).click();
  await expect(chat.getByRole("heading", { name: "A starting point" })).toHaveCount(0);
  await expect(chat.getByRole("textbox", { name: "Message", exact: true })).toBeEnabled();

  // Phone width: the widget fills the column, nothing scrolls sideways.
  await page.setViewportSize({ width: 360, height: 740 });
  await expect(chat).toBeVisible();
  await expect.poll(async () => (await chat.boundingBox())!.width).toBeLessThanOrEqual(360);
  // The grid lays out again for the new breakpoint: wait for it to settle, then nothing overflows.
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.screenshot({ path: test.info().outputPath("home-chat-phone.png"), animations: "disabled" });

  // The run, to debug it: the Runs tab of the workflows lists it, its page shows each step.
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto("/settings/workflows");
  const tabs = page.getByRole("navigation", { name: "Tabs" });
  await expect(tabs.getByRole("link", { name: "Workflows" })).toHaveAttribute("aria-current", "page");
  await tabs.getByRole("link", { name: "Runs" }).click();
  await expect(tabs.getByRole("link", { name: "Runs" })).toHaveAttribute("aria-current", "page");
  // The run by its status: the tab can be current while the page left is still shown, and the workflows' list links "Plan an idea" too.
  await page
    .getByRole("link", { name: /Succeeded.*Plan an idea/ })
    .first()
    .click();
  // Names as the run's version had them.
  const brief = page.getByRole("region", { name: "Chat" });
  await expect(brief.getByText("succeeded")).toBeVisible();
  await brief.getByText("Outputs", { exact: true }).click();
  await expect(brief.getByText('{ "idea": "x" }', { exact: true })).toBeVisible();
  const write = page.getByRole("region", { name: "Write it up" });
  await write.getByText("First message", { exact: true }).click();
  await expect(write.getByText("Write about x.")).toBeVisible();
  await write.getByText("Outputs", { exact: true }).click();
  await expect(write.getByText('{ "result": "A post about x." }', { exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("workflow-run-light.png"), fullPage: true });

  // Back to the workflow's own runs, a tab next to its editor.
  await page.getByRole("link", { name: "Runs" }).first().click();
  const workflowTabs = page.getByRole("navigation", { name: "Tabs" });
  await expect(workflowTabs.getByRole("link", { name: "Runs" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("link", { name: /Succeeded/ })).toHaveCount(1);
  await workflowTabs.getByRole("link", { name: "Editor" }).click();
  await expect(page.getByLabel("Workflow name")).toHaveValue("Plan an idea");
});

test("a finished Job chat continues in the same conversation after the former process exits", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await openApp(page);
  const local = await FakeRunner.pair(page, "Continuation box");
  const ownPage = await rpc<{ id: string }>(page, "pages/create", { title: "Continue a conversation" });
  try {
    const harness = await rpc<{ id: string }>(page, "harnesses/create", {
      name: "Continuation harness",
      runnerId: local.runnerId,
      kind: "claude-code",
      permissionMode: "default",
    });
    const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Conversation partner", harnessId: harness.id, systemPrompt: "" });
    const trigger = await rpc<{ id: string }>(page, "triggers/create", {
      agentId: agent.id,
      name: "Continue a chat",
      instructions: "",
      config: { kind: "manual", placement: "chat" },
    });
    await rpc(page, "widgets/create", { pageId: ownPage.id, type: "trigger-form", triggerId: trigger.id, title: "Our conversation" });
    await page.goto(`/p/${ownPage.id}`);
    const chat = page.getByRole("region", { name: "Our conversation" });
    const input = chat.getByRole("textbox", { name: "Message", exact: true });
    await input.fill("First request.");
    await chat.getByRole("button", { name: "Send", exact: true }).click();
    const old = (await local.waitFor("session.start", WAIT_MS)).start;
    expect((await local.waitFor("session.send", WAIT_MS)).text).toBe("First request.");
    const jobs = await rpc<{ id: string }[]>(page, "runs/list", { triggerId: trigger.id });
    expect(jobs).toHaveLength(1);
    const runId = jobs[0]!.id;
    local.emit(old.sessionId, { type: "cli-session", cliSessionId: "cli_conversation" });
    local.emit(old.sessionId, { type: "text", delta: "First answer." });
    local.emit(old.sessionId, { type: "outputs-accepted", values: {} });
    await expect.poll(async () => (await rpc<{ status: string }>(page, "jobs/get", { id: runId })).status).toBe("succeeded");
    await expect(chat.getByText("First answer.", { exact: true })).toBeVisible();
    await expect(input).toBeEnabled();
    await input.fill("One more thing.");
    await chat.getByRole("button", { name: "Send", exact: true }).click();
    expect((await local.waitFor("session.stop", WAIT_MS)).sessionId).toBe(old.sessionId);
    expect(local.received.filter((m) => m.type === "session.start")).toHaveLength(1);
    // Logical completion can arrive late, but cannot close this new turn.
    local.emit(old.sessionId, { type: "result", text: "Old final result." });
    await expect.poll(async () => (await rpc<{ status: string }>(page, "jobs/get", { id: runId })).status).toBe("running");
    local.emit(old.sessionId, { type: "session-ended" });
    const resumed = (await local.waitFor("session.start", WAIT_MS)).start;
    expect(resumed.sessionId).not.toBe(old.sessionId);
    expect(resumed.cwd).toEqual(old.cwd);
    expect(resumed.resumeCliSessionId).toBe("cli_conversation");
    expect(resumed.prompt).toContain("One more thing.");
    expect(resumed.prompt).not.toContain("First request.");
    local.emit(resumed.sessionId, { type: "text", delta: "Second answer." });
    local.emit(resumed.sessionId, { type: "outputs-accepted", values: {} });
    await expect.poll(async () => (await rpc<{ status: string }>(page, "jobs/get", { id: runId })).status).toBe("succeeded");
    for (const text of ["First request.", "First answer.", "One more thing.", "Second answer."])
      await expect(chat.getByRole("listitem").getByText(text, { exact: true })).toBeVisible();
    expect(await rpc(page, "runs/list", { triggerId: trigger.id })).toHaveLength(1);
    await expect(input).toBeEnabled();
    await chat.screenshot({ path: test.info().outputPath("chat-reopened.png"), animations: "disabled" });
  } finally {
    local.close();
    await rpc(page, "pages/delete", { id: ownPage.id });
  }
});
