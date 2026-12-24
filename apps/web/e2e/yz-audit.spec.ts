import { readFile } from "node:fs/promises";
import { expect as baseExpect, test } from "@playwright/test";
import { startFakeMcp, type FakeMcp } from "../../../packages/domain/src/tools/test-server.ts";
import { AUDIT_SENTINELS, auditRows, type AuditRow } from "./audit.ts";
import { startFakeModel, type ChatMessage, type FakeModel, type Turn } from "@dispand/fakes/model";
import { FakeRunner } from "./fake-runner.ts";
import { hydrated } from "./hydrated.ts";
import { openApp } from "./session.ts";
import { rpc } from "./fixtures.ts";

// Audit's acceptance, on a small law firm set up here: a new email found by a poll starts the intake
// Job, which reads and writes the firm's data (the row it makes fires the upkeep Job, on a paired
// runner), writes to its memory and drafts a reply the owner approves. Audit names each of these,
// with no content, and the intake Job's rows carry the one trace that holds its whole work.
// Before zzz-telemetry, which reads these rows back against the sentinels below.
const COLLECTOR = "http://127.0.0.1:3199";
const WAIT_MS = 20_000;
const expect = baseExpect.configure({ timeout: WAIT_MS });
// A poll's interval is a minute at least, and its first poll records a baseline only.
test.describe.configure({ timeout: 240_000 });

let model: FakeModel | undefined;
let mail: FakeMcp | undefined;
let runner: FakeRunner | undefined;
test.afterAll(async () => {
  runner?.close();
  await mail?.close();
  await model?.close();
});

/** The spans the collector received, by trace. */
async function spansOf(traceId: string): Promise<string[]> {
  const exports = (await (await fetch(`${COLLECTOR}/dump`)).json()) as { path: string; body: string }[];
  return exports
    .filter((e) => e.path.endsWith("/v1/traces"))
    .flatMap((e) => (JSON.parse(e.body) as { resourceSpans: { scopeSpans: { spans: { traceId: string; name: string }[] }[] }[] }).resourceSpans)
    .flatMap((r) => r.scopeSpans.flatMap((s) => s.spans))
    .filter((s) => s.traceId === traceId)
    .map((s) => s.name);
}

test("a polled email's Job, the Job its row fires, its memory write and its approved draft are audited, in one trace", async ({ page }) => {
  model = await startFakeModel("audit-model");
  const threads: { id: string; subject: string }[] = [];
  const drafts: unknown[] = [];
  mail = await startFakeMcp([
    {
      name: "search_threads",
      annotations: { readOnlyHint: true },
      call: () => ({ content: [{ type: "text", text: JSON.stringify({ threads }) }], structuredContent: { threads } }),
    },
    {
      name: "create_draft",
      inputSchema: { type: "object", properties: { thread: { type: "string" }, body: { type: "string" } } },
      call: (args) => (drafts.push(args), { content: [{ type: "text", text: "Draft saved." }] }),
    },
  ]);
  await openApp(page);
  runner = await FakeRunner.pair(page, "Audit box");

  const cloud = await rpc<{ id: string }>(page, "harnesses/create", {
    type: "cloud",
    name: "Audit model",
    kind: "openai-compatible",
    baseUrl: model.baseUrl,
    model: "audit-model",
    systemPrompt: "",
  });
  const cli = await rpc<{ id: string }>(page, "harnesses/create", {
    name: "Claude on Audit box",
    runnerId: runner.runnerId,
    kind: "claude-code",
    permissionMode: "default",
  });
  const tool = await rpc<{ id: string }>(page, "tools/create", { name: "Audit mail", url: mail.url, transport: "streamable-http", headers: {} });
  const matters = await rpc<{ id: string }>(page, "tables/create", { name: "Audit matters" });
  await rpc(page, "tables/setPrimitive", { id: matters.id, primitive: true });
  const field = (await rpc<{ fields: { id: string }[] }>(page, "tables/get", { id: matters.id })).fields[0]!.id;
  const intake = await rpc<{ id: string }>(page, "agents/create", {
    name: "Audit intake",
    harnessId: cloud.id,
    systemPrompt: "Record each new client email and draft its reply.",
    toolIds: [tool.id],
    toolPermissions: [{ toolId: tool.id, unasked: ["search_threads"] }],
    bundles: ["data"],
    dataTables: [matters.id],
    selfLearning: ["agent"],
  });
  const upkeep = await rpc<{ id: string }>(page, "agents/create", {
    name: "Audit upkeep",
    harnessId: cli.id,
    systemPrompt: "Keep each matter up to date.",
    bundles: ["data"],
    dataTables: [matters.id],
  });
  await rpc(page, "triggers/create", {
    agentId: upkeep.id,
    name: "Audit matter made",
    instructions: "Bring the matter up to date.",
    config: { kind: "primitive", tableId: matters.id, operations: ["created"] },
  });

  // The intake Job's turns, by how many tool results it has had; the upkeep Job runs on the runner.
  const turns: Turn[] = [
    { call: { name: "rows_list", args: { tableId: matters.id } } },
    { call: { name: "rows_create", args: { tableId: matters.id, values: { [field]: AUDIT_SENTINELS.auditRow } } } },
    {
      call: {
        name: "memory_add",
        args: { scope: "agent", path: "clients/audit.md", name: "A client", description: "Who wrote", type: "fact", body: AUDIT_SENTINELS.auditMemory },
      },
    },
    { call: { name: "Audit_mail_create_draft", args: { thread: "t1", body: AUDIT_SENTINELS.auditDraft } } },
    { text: "The reply is drafted for your review." },
  ];
  model.script(...turns.map(() => (m: ChatMessage[]) => turns[m.filter((x) => x.role === "tool").length]!));

  // The poll: its first call records a baseline; the email that arrives after it starts a Job.
  const trigger = await rpc<{ id: string }>(page, "triggers/create", {
    agentId: intake.id,
    name: "Audit new email",
    instructions: "A new email arrived.",
    config: { kind: "poll", toolId: tool.id, action: "search_threads", arguments: {}, itemsPath: "threads", idPath: "id", interval: 60 },
  });
  try {
    await expect.poll(async () => (await auditRows(page)).some((r) => r.action === "poll.run" && r.resourceId === trigger.id), { timeout: 60_000 }).toBe(true);
    threads.push({ id: "t1", subject: AUDIT_SENTINELS.auditMail });
    const jobOf = async () => (await rpc<{ id: string }[]>(page, "runs/list", { triggerId: trigger.id }))[0]?.id;
    await expect.poll(jobOf, { timeout: 120_000 }).toBeTruthy();
    const jobId = (await jobOf())!;

    // The draft asks first: the owner approves it in the Inbox.
    const pending = async () =>
      (await rpc<{ id: string; runId: string | null }[]>(page, "questions/list", { status: "pending" })).find((q) => q.runId === jobId);
    await expect.poll(pending).toBeTruthy();
    const question = (await pending())!;
    await rpc(page, "questions/answer", { questionId: question.id, answer: { kind: "permission", decision: "allow" } });
    await expect.poll(async () => (await rpc<{ status: string }>(page, "jobs/get", { id: jobId })).status).toBe("succeeded");
    expect(drafts).toEqual([{ thread: "t1", body: AUDIT_SENTINELS.auditDraft }]);

    // The row the Job made fired the upkeep Job, on the runner.
    const { start } = await runner.waitFor("session.start", WAIT_MS);
    runner.emit(start.sessionId, { type: "result", text: "Up to date." });

    // Audit, on the Job's page and through audit.list.
    let rows: AuditRow[] = [];
    await expect
      .poll(async () => {
        rows = await auditRows(page);
        const made = rows.find((r) => r.action === "job.created" && r.details.agentId === upkeep.id);
        return rows.some((r) => r.action === "job.finished" && !!made && r.jobId === made.jobId);
      })
      .toBe(true);
    const mine = rows.filter((r) => r.jobId === jobId);
    const one = (action: string, extra: (r: AuditRow) => boolean = () => true) => {
      const found = mine.filter((r) => r.action === action && extra(r));
      expect(found, action).toHaveLength(1);
      return found[0]!;
    };
    expect(rows.find((r) => r.action === "poll.run" && r.resourceId === trigger.id && r.details.found === 1)).toMatchObject({
      details: { toolId: tool.id, action: "search_threads", status: "polled" },
    });
    expect(one("job.created").details).toMatchObject({ causeKind: "poll", agentId: intake.id, agentName: "Audit intake", triggerId: trigger.id });
    expect(one("job.started").details).toMatchObject({ harnessId: cloud.id, harnessName: "Audit model" });
    one("platform.call", (r) => r.details.tool === "rows_list" && r.details.tableId === matters.id);
    one("platform.call", (r) => r.details.tool === "rows_create" && r.details.tableId === matters.id && r.result === "ok");
    one("platform.call", (r) => r.details.tool === "memory_add" && r.result === "ok");
    one(
      "memory.written",
      (r) => r.details.scope === "agent" && r.details.operation === "add" && r.details.agentId === intake.id && r.resourceType === "memory",
    );
    one("question.asked", (r) => r.details.questionKind === "approval");
    one("question.answered", (r) => r.details.decision === "allow" && r.details.answeredBy === "person");
    one("tool.call", (r) => r.details.toolId === tool.id && r.details.action === "create_draft" && r.result === "ok");
    one("job.finished");
    const event = rows.find((r) => r.action === "event.recorded" && r.details.tableId === matters.id && r.details.operation === "created")!;
    expect(event).toBeDefined();
    const upkeepJob = rows.find((r) => r.action === "job.created" && r.details.agentId === upkeep.id)!;
    expect(upkeepJob.details).toMatchObject({ causeKind: "event", eventId: event.details.eventId, agentName: "Audit upkeep" });
    expect(rows.find((r) => r.action === "job.started" && r.jobId === upkeepJob.jobId)!.details).toMatchObject({
      harnessName: "Claude on Audit box",
      runnerId: runner.runnerId,
      runnerName: "Audit box",
    });

    // One trace: the Job's creation, its session, its model turns, its Dispand and tool calls.
    const traceId = one("job.created").traceId!;
    for (const action of ["job.started", "platform.call", "memory.written", "tool.call", "job.finished"])
      for (const r of mine.filter((x) => x.action === action)) expect(r.traceId, action).toBe(traceId);
    await expect
      .poll(async () => {
        const names = await spansOf(traceId);
        return ["scheduler.poll", "engine.job", "engine.session.start", "model.turn", "rows.create", "tool.call"].filter((n) => !names.includes(n));
      })
      .toEqual([]);

    await page.goto(`/settings/workflows/runs/${jobId}`);
    // What it did, counted from the same rows.
    const did = page.getByRole("region", { name: "What it did" });
    await expect(did.getByText("Audit matters: 1 row created")).toBeVisible();
    await expect(did.getByText("Audit mail · create_draft: 1 done")).toBeVisible();
    await expect(did.getByText("Asked 1 approval: 1 allowed, 0 denied")).toBeVisible();
    await expect(did.getByText("Wrote to memory 1 time")).toBeVisible();
    await expect(did.getByText("Finished without changing anything.")).toHaveCount(0);
    const section = page.getByRole("region", { name: "Audit" });
    await expect(section.getByText("Tool action called")).toBeVisible();
    await expect(section.getByRole("button", { name: "Copy the trace id" }).first()).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("audit-job.png"), fullPage: true });
    // On a phone no id is cut off at the list's edge: it wraps.
    await page.setViewportSize({ width: 360, height: 780 });
    const auditList = section.locator("ul").first();
    await expect.poll(() => auditList.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: test.info().outputPath("audit-job-360.png"), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 720 });
    // The Audit page, filtered on that Job: the filter is in the URL and survives a reload.
    await page.goto(`/audit?jobId=${jobId}`);
    await hydrated(page);
    await expect(page.getByText("What agents and people did, when, and how it ended.")).toBeVisible();
    await expect(page.getByText(`Only the Job ${jobId}`)).toBeVisible();
    await expect(page.getByText("Tool action called")).toBeVisible();
    await page.reload();
    await hydrated(page);
    await expect(page.getByText(`Only the Job ${jobId}`)).toBeVisible();
    await page.getByLabel(/^What/).selectOption("memory");
    await expect(page).toHaveURL(/action=memory/);
    await expect(page.getByText("Memory written")).toBeVisible();
    await expect(page.getByText("Tool action called")).toBeHidden();
    // A manager downloads the rows as a CSV: the file starts with the byte-order mark and the header.
    await page.goto("/audit");
    await hydrated(page);
    await page.getByRole("button", { name: "Download" }).click();
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: "CSV (for spreadsheets)" }).click()]);
    expect(download.suggestedFilename()).toMatch(/^audit-.+-\d{4}-\d{2}-\d{2}\.csv$/);
    const bytes = await readFile(await download.path());
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.toString("utf8").slice(1).startsWith("time_utc,actor_kind,actor_name,action,resource_kind,resource_id,result,trace_id\r\n")).toBe(true);
    await expect(page.getByRole("status").filter({ hasText: /^Downloaded \d+ rows?\.$/ })).toBeVisible();
  } finally {
    await rpc(page, "triggers/delete", { id: trigger.id });
  }
});

test("a Job's token, its runner's token, a chat message and a Question's own-words answer reach no Audit row and no telemetry", async ({ page }) => {
  await openApp(page);
  const local = await FakeRunner.pair(page, "Audit chat box");
  try {
    const harness = await rpc<{ id: string }>(page, "harnesses/create", {
      name: "Claude on Audit chat box",
      runnerId: local.runnerId,
      kind: "claude-code",
      permissionMode: "default",
    });
    const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Audit chat partner", harnessId: harness.id, systemPrompt: "" });
    const trigger = await rpc<{ id: string }>(page, "triggers/create", {
      agentId: agent.id,
      name: "Audit chat",
      instructions: "",
      config: { kind: "manual", placement: "chat" },
    });
    const { runId } = await rpc<{ runId: string }>(page, "jobs/start", { triggerId: trigger.id });
    const { start } = await local.waitFor("session.start", WAIT_MS);
    expect(start.jobToken).toBeTruthy();
    await rpc(page, "runs/sendChat", { runId, text: AUDIT_SENTINELS.chatMessage });
    expect((await local.waitFor("session.send", WAIT_MS)).text).toBe(AUDIT_SENTINELS.chatMessage);
    const asked = "Which client is it?";
    local.emit(start.sessionId, {
      type: "question",
      questionId: "aq_audit",
      payload: { kind: "choice", questions: [{ question: asked, header: "Client", options: [{ label: "A new one" }], multiSelect: false }] },
    });
    const pending = async () =>
      (await rpc<{ id: string; runId: string | null }[]>(page, "questions/list", { status: "pending" })).find((q) => q.runId === runId);
    await expect.poll(pending).toBeTruthy();
    await rpc(page, "questions/answer", {
      questionId: (await pending())!.id,
      answer: { kind: "choice", answers: { [asked]: AUDIT_SENTINELS.ownWordsAnswer } },
    });
    expect((await local.waitFor("session.answer", WAIT_MS)).answer).toEqual({ kind: "choice", answers: { [asked]: AUDIT_SENTINELS.ownWordsAnswer } });
    local.emit(start.sessionId, { type: "outputs-accepted", values: {} });
    await expect.poll(async () => (await rpc<{ status: string }>(page, "jobs/get", { id: runId })).status).toBe("succeeded");

    const rows = await auditRows(page);
    expect(rows.filter((r) => r.jobId === runId).map((r) => r.action)).toEqual(
      expect.arrayContaining(["job.created", "question.asked", "question.answered", "job.finished"]),
    );
    // The tokens exist for this run only: checked here, against the rows and what the collector got so far.
    await page.waitForTimeout(2_000);
    const exported = JSON.stringify(await (await fetch(`${COLLECTOR}/dump`)).json());
    const audited = JSON.stringify(rows);
    for (const [what, sentinel] of Object.entries({
      jobToken: start.jobToken!,
      runnerToken: local.token,
      chat: AUDIT_SENTINELS.chatMessage,
      answer: AUDIT_SENTINELS.ownWordsAnswer,
    })) {
      expect(audited.includes(sentinel), `${what} found in an Audit row`).toBe(false);
      expect(exported.includes(sentinel), `${what} found in exported telemetry`).toBe(false);
    }
  } finally {
    local.close();
  }
});

test("a consult's question, an attached file's name, a conversation's title and what it keeps in its person's private memory reach no Audit row and no telemetry", async ({
  page,
}) => {
  const chatModel = await startFakeModel("audit-consult-model");
  try {
    await openApp(page);
    const harness = await rpc<{ id: string }>(page, "harnesses/create", {
      type: "cloud",
      name: "Audit consult model",
      kind: "openai-compatible",
      baseUrl: chatModel.baseUrl,
      model: "audit-consult-model",
      systemPrompt: "",
    });
    const expert = await rpc<{ id: string }>(page, "agents/create", { name: "Audit expert", harnessId: harness.id, systemPrompt: "Answer briefly." });
    const asker = await rpc<{ id: string }>(page, "agents/create", {
      name: "Audit asker",
      harnessId: harness.id,
      systemPrompt: "",
      consultMode: "whitelist",
      consults: [{ agentId: expert.id }],
      selfLearning: ["agent"],
    });
    const trigger = await rpc<{ id: string }>(page, "triggers/create", {
      agentId: asker.id,
      name: "Audit consult chat",
      instructions: "",
      config: { kind: "manual", placement: "chat" },
    });
    // The asker asks the expert, keeps an entry, then answers; the expert answers in between (one model, one queue).
    chatModel.script(
      () => ({ call: { name: "ask", args: { to: expert.id, questions: [{ question: AUDIT_SENTINELS.consultQuestion }] } } }),
      () => ({ text: "Noted." }),
      () => {
        const kept = AUDIT_SENTINELS.privateMemory;
        return { call: { name: "memory_add", args: { scope: "person", path: `${kept}.md`, name: kept, description: kept, type: "fact", body: kept } } };
      },
      () => ({ text: "Done." }),
    );
    const { runId } = await rpc<{ runId: string }>(page, "jobs/start", { triggerId: trigger.id });
    // A file held in the composer, with the sentinel for its name.
    const held = await page.request.post("/api/rpc/files/hold", {
      headers: { "x-csrf-token": "orpc" },
      multipart: {
        data: JSON.stringify({ json: { file: null }, maps: [["file"]] }),
        "0": { name: `${AUDIT_SENTINELS.fileName}.txt`, mimeType: "text/plain", buffer: Buffer.from("hello") },
      },
    });
    expect(held.ok(), `files/hold: ${held.status()}`).toBe(true);
    const { id: fileId } = ((await held.json()) as { json: { id: string } }).json;
    // The title is the first words of the first message.
    await rpc(page, "runs/sendChat", { runId, text: AUDIT_SENTINELS.conversationTitle, attachmentIds: [fileId] });
    await expect.poll(() => chatModel.requests.length).toBe(4);
    const kept = await rpc<{ entries: { body: string }[] }>(page, "memories/list", { scope: "person", agentId: asker.id });
    expect(kept.entries.map((e) => e.body)).toEqual([AUDIT_SENTINELS.privateMemory]);
    await expect
      .poll(
        async () =>
          (await rpc<{ id: string; title: string | null }[]>(page, "runs/list", { agentId: asker.id, kind: "chat" })).find((r) => r.id === runId)?.title,
      )
      .toBe(AUDIT_SENTINELS.conversationTitle);

    await page.waitForTimeout(2_000);
    const exported = JSON.stringify(await (await fetch(`${COLLECTOR}/dump`)).json());
    const audited = JSON.stringify(await auditRows(page));
    for (const [what, sentinel] of Object.entries({
      consultQuestion: AUDIT_SENTINELS.consultQuestion,
      fileName: AUDIT_SENTINELS.fileName,
      conversationTitle: AUDIT_SENTINELS.conversationTitle,
      privateMemory: AUDIT_SENTINELS.privateMemory,
    })) {
      expect(audited.includes(sentinel), `${what} found in an Audit row`).toBe(false);
      expect(exported.includes(sentinel), `${what} found in exported telemetry`).toBe(false);
    }
  } finally {
    await chatModel.close();
  }
});
