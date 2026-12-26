// Its "zz" prefix is historical: it asserts only the questions it makes, so it passes anywhere in its chain.
import { expect, type Locator, test } from "@playwright/test";
import type { HarnessEvent } from "@dispand/runner-protocol";
import { shoot } from "./budget-setup.ts";
import { FakeRunner } from "./fake-runner.ts";
import { openApp } from "./session.ts";
import { expectBadgeMatchesCount, pendingIds, rpc } from "./fixtures.ts";

// Asserts only the questions it asks itself (other specs may leave some waiting in the Inbox).
let runner: FakeRunner | undefined;
test.afterAll(() => runner?.close());

test("questions of three kinds reach the Inbox and the answers reach their sessions", async ({ page }) => {
  await openApp(page);
  runner = await FakeRunner.pair(page, "Asker");
  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    name: "Claude on Asker",
    runnerId: runner.runnerId,
    kind: "claude-code",
    permissionMode: "default",
  });
  const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Asker agent", harnessId: harness.id, systemPrompt: "" });
  const workflow = await rpc<{ id: string }>(page, "workflows/create", { name: "Ask things" });
  await rpc(page, "workflows/update", {
    id: workflow.id,
    name: "Ask things",
    def: {
      trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
      steps: [{ id: "n_ask", key: "ask", type: "agent", name: "Ask", agentId: agent.id, prompt: "Ask." }],
      edges: [{ from: "n_go", to: "n_ask" }],
    },
  });

  const before = await pendingIds(page);
  const payloads: Extract<HarnessEvent, { type: "question" }>["payload"][] = [
    {
      kind: "choice",
      questions: [
        {
          question: "Which tone should the post have?",
          header: "Tone",
          options: [
            { label: "Formal", description: "Reads like a letter" },
            { label: "Casual", description: "Reads like a chat" },
          ],
          multiSelect: false,
        },
      ],
    },
    { kind: "permission", toolName: "Bash", input: { command: "git status", description: "Check the tree" }, canAlwaysAllow: true },
    { kind: "confirm-outputs", values: { idea: "A weekly newsletter", audience: "Small shops" } },
  ];
  const sessions: string[] = [];
  for (const [i, payload] of payloads.entries()) {
    await rpc(page, "runs/start", { workflowId: workflow.id });
    const { start } = await runner.waitFor("session.start");
    sessions.push(start.sessionId);
    runner.emit(start.sessionId, { type: "question", questionId: `rq_${i}`, payload });
  }

  // The questions the three runs ask: what the badge counts besides what other specs left waiting.
  await expect.poll(async () => (await pendingIds(page)).filter((id) => !before.includes(id))).toHaveLength(3);
  const ownIds = (await pendingIds(page)).filter((id) => !before.includes(id));
  const ownWaiting = async () => (await pendingIds(page)).filter((id) => ownIds.includes(id)).length;

  await page.goto("/notifications");
  // The earlier address leads to the Inbox.
  await expect(page).toHaveURL(/\/inbox$/);
  const waiting = page.getByRole("region", { name: "Waiting for you" });
  const own = (text: string) => waiting.getByRole("article").filter({ hasText: text });
  await page.setViewportSize({ width: 1100, height: 1500 });
  for (const text of ["Which tone", "git status", "A weekly newsletter"]) await expect(own(text)).toHaveCount(1);
  await expectBadgeMatchesCount(page);
  await page.screenshot({ path: test.info().outputPath("inbox-questions-light.png"), fullPage: true });

  // Answer the choice question: the answer reaches its session and its card leaves the list.
  const choice = own("Which tone");
  await choice.getByRole("radio", { name: /Casual/ }).click();
  await choice.getByRole("button", { name: "Send answer" }).click();
  const { answer, questionId, sessionId } = await runner.waitFor("session.answer");
  expect({ sessionId, questionId, answer }).toEqual({
    sessionId: sessions[0],
    questionId: "rq_0",
    answer: { kind: "choice", answers: { "Which tone should the post have?": "Casual" } },
  });
  await expect(own("Which tone")).toHaveCount(0);
  await expect.poll(ownWaiting).toBe(2);
  await expectBadgeMatchesCount(page);

  const confirm = own("A weekly newsletter");
  await confirm.getByLabel("Feedback").fill("Name the day");
  await confirm.getByRole("button", { name: "Not yet" }).click();
  expect((await runner.waitFor("session.answer")).answer).toEqual({ kind: "confirm-outputs", confirmed: false, feedback: "Name the day" });
  await own("git status").getByRole("button", { name: "Deny" }).click();
  expect((await runner.waitFor("session.answer")).answer).toEqual({ kind: "permission", decision: "deny" });
  await expect(own("git status")).toHaveCount(0);
  await expect(own("A weekly newsletter")).toHaveCount(0);
  await expect.poll(ownWaiting).toBe(0);
  await expectBadgeMatchesCount(page);
  // What was answered stays, under Done, with the answer.
  const done = page.getByRole("region", { name: "Done" });
  await expect(
    done
      .getByRole("article")
      .filter({ hasText: "Which tone should the post have?" })
      .getByText(/Casual/),
  ).toBeVisible();
  await expect(done.getByRole("article").filter({ hasText: "Not confirmed: Name the day" })).toHaveCount(1);
  await expect(done.getByRole("article").filter({ hasText: "git status" }).getByText("Denied", { exact: true })).toBeVisible();
});

test("tool approvals offer run-only and future-run memory and deliver the selected scope", async ({ page }) => {
  await openApp(page);
  const local = await FakeRunner.pair(page, "Mail test", { claude: "2.1.248" }, ["mail"]);
  try {
    const pending = rpc<{ id: string }>(page, "tools/create", { kind: "runner", name: "Mail", runnerId: local.runnerId, runnerTool: "mail" });
    const discovery = await local.waitFor("tool.discover");
    local.reply({
      type: "tool.discovered",
      requestId: discovery.requestId,
      actions: [{ name: "draft_email", description: "Prepare a draft", inputSchema: { type: "object" } }],
    });
    const tool = await pending;
    const harness = await rpc<{ id: string }>(page, "harnesses/create", {
      name: "Mail harness",
      runnerId: local.runnerId,
      kind: "claude-code",
      permissionMode: "default",
    });
    const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Mail helper", harnessId: harness.id, systemPrompt: "", toolIds: [tool.id] });
    const trigger = await rpc<{ id: string }>(page, "triggers/create", {
      agentId: agent.id,
      name: "Draft",
      instructions: "Prepare a draft.",
      config: { kind: "manual", placement: "button" },
    });
    for (const [index, scope] of (["run", "always"] as const).entries()) {
      await rpc(page, "jobs/start", { triggerId: trigger.id });
      const { start } = await local.waitFor("session.start");
      const server = start.mcpServers.find((s) => s.type === "runner")!;
      local.emit(start.sessionId, {
        type: "question",
        questionId: `rq_scope_${index}`,
        payload: { kind: "permission", toolName: `mcp__${server.name}__draft_email`, input: { subject: "Draft example" }, canAlwaysAllow: false },
      });
      await page.goto("/inbox");
      const card = page.getByRole("region", { name: "Waiting for you" }).getByRole("article").filter({ hasText: "Prepare a draft" });
      await expect(card.getByLabel("Remember this for this run only")).toBeVisible();
      await expect(card.getByLabel("Remember this for this and all future runs")).toBeVisible();
      await card.getByLabel(scope === "run" ? "Remember this for this run only" : "Remember this for this and all future runs").click();
      if (scope === "run") {
        await page.setViewportSize({ width: 1440, height: 1100 });
        await page.screenshot({ path: test.info().outputPath("approval-memory-desktop.png"), animations: "disabled" });
        await page.setViewportSize({ width: 360, height: 900 });
        await card.getByLabel("Remember this for this run only").scrollIntoViewIfNeeded();
        await page.screenshot({ path: test.info().outputPath("approval-memory-phone.png"), animations: "disabled" });
        await page.setViewportSize({ width: 1280, height: 900 });
      }
      await card.getByRole("button", { name: scope === "run" ? "Allow" : "Deny", exact: true }).click();
      expect((await local.waitFor("session.answer")).answer).toEqual({ kind: "permission", decision: scope === "run" ? "allow" : "deny", remember: scope });
      const permissions = await rpc<{ actions: { permission: string }[] }[]>(page, "agents/toolAsk", { id: agent.id });
      expect(permissions[0]!.actions[0]!.permission).toBe(scope === "run" ? "ask" : "off");
      local.emit(start.sessionId, { type: "result", text: "Done." });
    }
  } finally {
    local.close();
  }
});

test("Codex native approvals remember Allow and keep Deny on the current call", async ({ page }) => {
  await openApp(page);
  const local = await FakeRunner.pair(page, "Native test", { codex: { version: "0.167.0", signedIn: true } });
  try {
    const harness = await rpc<{ id: string }>(page, "harnesses/create", {
      name: "Native Codex",
      runnerId: local.runnerId,
      kind: "codex",
      permissionMode: "default",
    });
    const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Native writer", harnessId: harness.id, systemPrompt: "" });
    const trigger = await rpc<{ id: string }>(page, "triggers/create", {
      agentId: agent.id,
      name: "Native work",
      instructions: "Work",
      config: { kind: "manual", placement: "button" },
    });
    await rpc(page, "jobs/start", { triggerId: trigger.id });
    const { start } = await local.waitFor("session.start");
    const payload = { kind: "permission" as const, toolName: "Shell", input: { command: "npm test" }, canAlwaysAllow: true, remembers: 'Shell:["npm","test"]' };
    local.emit(start.sessionId, { type: "question", questionId: "native_allow", payload });
    await page.goto("/inbox");
    const card = page.getByRole("region", { name: "Waiting for you" }).getByRole("article").filter({ hasText: 'Shell:["npm","test"]' });
    await expect(card.getByText("Deny applies only to this call.")).toBeVisible();
    await card.getByLabel("Remember this for this and all future runs").check();
    await page.screenshot({ path: test.info().outputPath("native-codex-memory.png"), fullPage: true });
    await card.getByRole("button", { name: "Allow", exact: true }).click();
    expect((await local.waitFor("session.answer")).answer).toEqual({ kind: "permission", decision: "allow", remember: "always" });
    await rpc(page, "jobs/start", { triggerId: trigger.id });
    const next = (await local.waitFor("session.start")).start;
    expect(next.rules).toEqual({ allow: [payload.remembers], deny: [] });
    local.emit(next.sessionId, {
      type: "question",
      questionId: "native_deny",
      payload: { ...payload, input: { command: "npm publish" }, remembers: "Shell=npm publish" },
    });
    const denied = page.getByRole("region", { name: "Waiting for you" }).getByRole("article").filter({ hasText: "Shell=npm publish" });
    await denied.getByLabel("Remember this for this run only").check();
    await denied.getByRole("button", { name: "Deny", exact: true }).click();
    expect((await local.waitFor("session.answer")).answer).toEqual({ kind: "permission", decision: "deny" });
    expect(await rpc(page, "agents/cliRules", { id: agent.id })).toEqual([{ cli: "codex", rule: payload.remembers, decision: "allow" }]);
  } finally {
    local.close();
  }
});

test("Approvals of one agent for one action are answered in one go, once each was on screen", async ({ page }) => {
  await openApp(page);
  const local = await FakeRunner.pair(page, "Support mail", { claude: "2.1.248" }, ["gmail"]);
  try {
    const pending = rpc<{ id: string }>(page, "tools/create", { kind: "runner", name: "Gmail", runnerId: local.runnerId, runnerTool: "gmail" });
    const discovery = await local.waitFor("tool.discover");
    local.reply({
      type: "tool.discovered",
      requestId: discovery.requestId,
      actions: [{ name: "send_message", description: "Sends a message", inputSchema: { type: "object" } }],
    });
    const tool = await pending;
    const harness = await rpc<{ id: string }>(page, "harnesses/create", {
      name: "Support harness",
      runnerId: local.runnerId,
      kind: "claude-code",
      permissionMode: "default",
    });
    await rpc(page, "harnesses/setLimit", { id: harness.id, maxWorking: 4 });
    const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Support agent", harnessId: harness.id, systemPrompt: "", toolIds: [tool.id] });
    const trigger = await rpc<{ id: string }>(page, "triggers/create", {
      agentId: agent.id,
      name: "Reply",
      instructions: "Reply.",
      config: { kind: "manual", placement: "button" },
    });
    const sessions: string[] = [];
    // The last one's input is longer than the box that shows it.
    const long = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of the message.`);
    for (const [index, to] of ["ana@example.com", "bo@example.com", "cleo@example.com"].entries()) {
      await rpc(page, "jobs/start", { triggerId: trigger.id });
      const { start } = await local.waitFor("session.start");
      const server = start.mcpServers.find((s) => s.type === "runner")!;
      sessions.push(start.sessionId);
      local.emit(start.sessionId, {
        type: "question",
        questionId: `rq_group_${index}`,
        payload: {
          kind: "permission",
          toolName: `mcp__${server.name}__send_message`,
          input: { to, subject: "Your order", ...(index === 2 ? { long } : {}) },
          canAlwaysAllow: false,
        },
      });
    }

    await page.setViewportSize({ width: 1100, height: 900 });
    await page.goto("/inbox");
    const group = page.getByRole("group", { name: "3 waiting: Gmail send_message, by Support agent" });
    const allow = group.getByRole("button", { name: "Allow these 3" });
    await expect(group.getByRole("article")).toHaveCount(3);
    await expect(allow).toBeDisabled();
    await page.evaluate(() => scrollTo(0, 0));
    await shoot(page, "approvals-together");

    // On a phone the heading stays under the app's bar while its cards scroll, its buttons as wide as it is.
    await page.setViewportSize({ width: 390, height: 844 });
    await group.getByRole("article").first().getByRole("button", { name: "Deny" }).scrollIntoViewIfNeeded();
    await expect(allow).toBeInViewport({ ratio: 1 });
    expect((await allow.boundingBox())!.width).toBeGreaterThan(300);
    // Opaque: the cards that scroll behind it don't show through.
    await expect(group.getByRole("heading").locator("../..")).toHaveCSS("background-color", /^rgb\(/);
    await expect(allow).toBeDisabled();
    await page.screenshot({ path: test.info().outputPath("approvals-together-phone.png"), animations: "disabled" });

    // Every card's top and end, then the end of each input that fits its box: the long one's stays hidden in its own.
    const show = (edge: Locator) =>
      edge.evaluate((el) => {
        el.scrollIntoView({ block: "center" });
        // The browser tells what is on screen after the next frame.
        return new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done, 50)));
      });
    const cards = group.getByRole("listitem");
    for (const edge of await cards.locator("> [data-edge]").all()) await show(edge);
    const input = group.getByLabel("Tool input").filter({ hasText: "Line 40 of the message." });
    for (const edge of await group.getByLabel("Tool input").filter({ hasNotText: "Line 40" }).locator("[data-edge]").all()) await show(edge);
    await show(input);
    expect(await input.evaluate((el) => el.scrollTop)).toBe(0);
    await expect(allow).toBeDisabled();
    await input.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await expect(allow).toBeEnabled();

    // A card with a reply started is left out, until the reply is cleared.
    const reply = group.getByRole("article").first().getByLabel("Message to the agent");
    await reply.fill("Not today");
    await expect(group.getByText("1 left for you to answer: you started a reply on it.")).toBeVisible();
    await expect(group.getByRole("button", { name: "Allow these 2" })).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: test.info().outputPath("approvals-together-left-phone.png"), animations: "disabled" });
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.evaluate(() => scrollTo(0, 0));
    await shoot(page, "approvals-together-left");
    await reply.clear();
    await expect(allow).toBeEnabled();
    await page.evaluate(() => scrollTo(0, 0));
    await shoot(page, "approvals-together-ready");
    await allow.click();
    const answers = [await local.waitFor("session.answer"), await local.waitFor("session.answer"), await local.waitFor("session.answer")];
    expect(answers.map((a) => a.sessionId).sort()).toEqual([...sessions].sort());
    for (const { answer } of answers) expect(answer).toEqual({ kind: "permission", decision: "allow" });
    const summary = page.getByText("Allowed 3.", { exact: true });
    await expect(summary).toBeVisible();
    await expect(summary.locator("..")).toBeFocused();
    await expect(group).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("approvals-together-answered.png"), animations: "disabled" });
  } finally {
    local.close();
  }
});
