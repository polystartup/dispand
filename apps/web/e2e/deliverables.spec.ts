import { expect, type Locator, type Page, test } from "@playwright/test";
import { startFakeMcp, type FakeMcp } from "../../../packages/domain/src/tools/test-server.ts";
import { FakeRunner } from "./fake-runner.ts";
import { jobTool, rpc } from "./fixtures.ts";
import { openApp } from "./session.ts";

// An agent's mail draft from end to end, in a mailbox in memory (`DISPAND_FAKE_MAILBOX`, development only): the Job
// drafts and asks, its person opens the draft from the Inbox, edits and saves it, marks it reviewed and sends it, and
// the Job reads the decision.

/** The page around `at` in light, dark and at a phone's width, among the test's outputs. */
async function shots(page: Page, name: string, at: Locator) {
  for (const [scheme, width, height, suffix] of [
    ["light", 1280, 900, "light"],
    ["dark", 1280, 900, "dark"],
    ["light", 390, 844, "phone"],
  ] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width, height });
    await at.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await page.screenshot({ path: test.info().outputPath(`${name}-${suffix}.png`), animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 720 });
}

let server: FakeMcp | undefined;
let runner: FakeRunner | undefined;
test.afterAll(async () => {
  runner?.close();
  await server?.close();
});

test("a Job's mail draft is reviewed, edited and sent from the Inbox, and the Job reads the decision", async ({ page }) => {
  await openApp(page);
  runner = await FakeRunner.pair(page, "Mail box");
  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    name: "Mail clerk's CLI",
    runnerId: runner.runnerId,
    kind: "claude-code",
    permissionMode: "default",
  });
  server = await startFakeMcp([{ name: "create_draft" }]);
  const tool = await rpc<{ id: string }>(page, "tools/create", { name: "Draft mail", url: server.url, transport: "streamable-http", headers: {} });
  const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Mail clerk", harnessId: harness.id, systemPrompt: "", toolIds: [tool.id] });
  await rpc(page, "agents/setToolPermission", { agentId: agent.id, toolId: tool.id, action: "create_draft", permission: "run" });
  const trigger = await rpc<{ id: string }>(page, "triggers/create", {
    agentId: agent.id,
    name: "Answer the client",
    instructions: "Draft the answer.",
    config: { kind: "manual", placement: "button" },
  });
  await rpc(page, "jobs/start", { triggerId: trigger.id });
  const { start } = await runner.waitFor("session.start", 20_000);
  const token = start.jobToken!;

  const made = await jobTool<{ id: string }>(page, token, "deliverables_create", {
    toolId: tool.id,
    to: ["client@example.com"],
    subject: "Re: Invoice 114",
    body: "Hello,\n\nThe invoice is paid.",
  });
  await jobTool(page, token, "deliverables_request_review", { id: made.id, version: 1, message: "Please check the amount." });

  // The Inbox names the draft and opens it on the Job's page.
  await page.goto("/inbox");
  await expect(page.getByText("Review a reply draft: Re: Invoice 114")).toBeVisible();
  await shots(page, "inbox-row", page.getByRole("link", { name: "Open draft" }));
  await page.getByRole("link", { name: "Open draft" }).click();
  const draft = page.getByRole("group", { name: "Draft: Re: Invoice 114" });
  await expect(draft.getByText("Mail clerk asked you to review this draft.")).toBeVisible({ timeout: 20_000 });
  await shots(page, "draft-open", draft.getByText("Mail clerk asked you to review this draft."));

  // Edited and saved: version 2, which the review then marks read.
  await draft.getByLabel("Body").fill("Hello,\n\nThe invoice was paid this morning.");
  await draft.getByRole("button", { name: "Save" }).click();
  await expect(draft.getByText(/^Version 2 · Saved to Gmail/)).toBeVisible();
  await draft.getByRole("button", { name: "Mark reviewed" }).click();
  await expect(page.getByRole("article", { name: "Mail draft: Re: Invoice 114" }).getByText(/^Reviewed by .* · Version 2$/)).toBeVisible();

  // Sent after its confirmation, which lists every recipient.
  await draft.getByRole("button", { name: "Send…" }).click();
  const confirm = page.getByRole("dialog", { name: "Send this email?" });
  await expect(confirm.getByText("client@example.com")).toBeVisible();
  await shots(page, "send-confirmation", confirm);
  await confirm.getByRole("button", { name: "Send email" }).click();
  await expect(page.getByText(/^Sent at .*The draft is no longer in Gmail's drafts\.$/)).toBeVisible();
  await expect(page.getByText("Saved to Gmail as version 2")).toBeHidden();
  await shots(page, "draft-sent", page.getByRole("article", { name: "Mail draft: Re: Invoice 114" }));

  // The Job reads what its person decided, and the draft as sent.
  const read = await jobTool<{ state: string; versions: { version: number; review?: { state: string } }[] }>(page, token, "deliverables_get", { id: made.id });
  expect(read.state).toBe("sent");
  expect(read.versions[0]).toMatchObject({ version: 2, review: { state: "reviewed" } });
  // The Job ends, so the specs after this one find none of it running.
  runner.emit(start.sessionId, { type: "result", text: "Sent." });
});
