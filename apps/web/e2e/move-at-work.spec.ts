import { expect as baseExpect, type Page, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { FakeRunner } from "./fake-runner.ts";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp } from "./session.ts";

const expect = baseExpect.configure({ timeout: 25_000 });

/** The dialog of a move asked for while something is at work, on a page whose clock the test moves. */
async function move(page: Page, name: string) {
  await page.goto("/settings/people");
  await hydrated(page);
  await page.getByRole("button", { name: "Download an encrypted copy" }).click();
  const dialog = page.getByRole("dialog", { name: `Download an encrypted copy of ${name}` });
  await dialog.getByRole("button", { name: "Suggest one" }).click();
  await dialog.getByRole("radio", { name: /^Move with this file/ }).check();
  const password = dialog.getByLabel("Enter your password to continue");
  const download = dialog.getByRole("button", { name: "Download", exact: true });
  return {
    dialog,
    start: async () => {
      // Asked again only when five minutes have gone, which the page asks first.
      await expect.poll(async () => (await password.isVisible()) || (await download.isEnabled())).toBe(true);
      if (await password.isVisible()) await password.fill("correct horse battery");
      await download.click();
    },
    download,
  };
}

// It gives back what it takes: the workspace is released each time, its notices closed, and its agent deleted.
test("a move waits for what is at work: it ends, is stopped, or the owner cancels, and an idle chat's session ends with its background", async ({ page }) => {
  test.setTimeout(240_000);
  await openApp(page);
  const [scope] = await rpc<{ workspaceName: string }[]>(page, "workspace/managed");
  const name = scope!.workspaceName;
  const runner = await FakeRunner.pair(page, "Move box");
  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    ...{ name: "Move CLI", runnerId: runner.runnerId, kind: "claude-code", permissionMode: "acceptEdits" },
  });
  const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Mover", harnessId: harness.id, systemPrompt: "" });
  const trigger = (label: string, placement: "button" | "chat") =>
    rpc<{ id: string }>(page, "triggers/create", { agentId: agent.id, name: label, instructions: "Go.", config: { kind: "manual", placement } });
  const [button, chat] = [await trigger("Move it", "button"), await trigger("Ask the mover", "chat")];
  const started = async (triggerId: string) => {
    const { runId } = await rpc<{ runId: string }>(page, "jobs/start", { triggerId });
    return { runId, sessionId: (await runner.waitFor("session.start", 40_000)).start.sessionId };
  };
  /** The saved copy, then the workspace released and its notices closed. */
  const movedThenReleased = async (dialog: Awaited<ReturnType<typeof move>>["dialog"]) => {
    await expect(dialog.getByText(`${name} is now read-only here`)).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();
    await page.getByRole("button", { name: `Release ${name}` }).click();
    const release = page.getByRole("dialog", { name: `Release ${name}?` });
    await release.getByRole("button", { name: `Release ${name}` }).click();
    await expect(release).toBeHidden();
    for (const { id } of await rpc<{ id: string }[]>(page, "questions/notices", { status: "pending" }))
      await rpc(page, "questions/acknowledge", { questionId: id });
  };
  const job = `A Job of Mover`;

  try {
    // An idle chat that left a server running, and a Job in its turn.
    const idle = await started(chat.id);
    runner.emit(idle.sessionId, { type: "cli-session", cliSessionId: "mover-1" });
    runner.emit(idle.sessionId, { type: "turn-start", turnId: "t1", interruptible: true });
    runner.emit(idle.sessionId, { type: "tool", name: "Bash", status: "started", args: [{ name: "run_in_background", value: "true" }] });
    runner.emit(idle.sessionId, { type: "tool", name: "Bash", status: "done" });
    runner.emit(idle.sessionId, { type: "text", delta: "The build runs." });
    runner.emit(idle.sessionId, { type: "turn-end", turnId: "t1" });
    const first = await started(button.id);

    // Wait: past its time, the list stays until the Job ends, and the move goes on by itself.
    await page.clock.install();
    const waiting = await move(page, name);
    await expect(waiting.dialog.getByText(/^Getting ready ends the sessions of idle chats/)).toBeVisible();
    const background = waiting.dialog.getByRole("list", { name: /idle chats may still have something running in the background:$/ });
    await expect(background.getByText("A chat with Mover, on Move box")).toBeVisible();
    await waiting.start();
    await expect(waiting.dialog.getByText(job, { exact: true })).toBeVisible();
    await expect(waiting.dialog.getByText("Getting ready ends by itself in 30 minutes, and new Jobs start again then.")).toBeVisible();
    expect(await axeViolations(page, "[role=dialog]")).toEqual([]);
    expect(await runner.waitFor("session.stop")).toMatchObject({ sessionId: idle.sessionId });
    await expect(waiting.dialog.getByText("A session of Mover, still running on Move box")).toBeVisible();
    runner.emit(idle.sessionId, { type: "session-ended" });
    await page.clock.fastForward("10:00");
    const keep = waiting.dialog.getByRole("button", { name: "Keep waiting" });
    await keep.click();
    await expect(waiting.dialog.getByText(job, { exact: true })).toBeVisible();
    runner.emit(first.sessionId, { type: "result", text: "Done." });
    await movedThenReleased(waiting.dialog);

    // Stop: its Job is over at once, its session once its runner says so, and the move goes on.
    const second = await started(button.id);
    const stopping = await move(page, name);
    await stopping.start();
    await stopping.dialog.getByRole("button", { name: "Stop the Job" }).click();
    expect(await runner.waitFor("session.stop")).toMatchObject({ sessionId: second.sessionId });
    await expect(stopping.dialog.getByText("A session of Mover, still running on Move box")).toBeVisible();
    runner.emit(second.sessionId, { type: "session-ended" });
    await movedThenReleased(stopping.dialog);

    // Cancel: nothing is held, and the Job made meanwhile starts.
    const third = await started(button.id);
    const cancelled = await move(page, name);
    await cancelled.start();
    await expect(cancelled.dialog.getByText(job, { exact: true })).toBeVisible();
    const { runId: late } = await rpc<{ runId: string }>(page, "jobs/start", { triggerId: button.id });
    await cancelled.dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(cancelled.download).toBeVisible();
    runner.emit(third.sessionId, { type: "result", text: "Done." });
    const { start } = await runner.waitFor("session.start", 40_000);
    expect(start.cwd.runKey).toContain(late);
    runner.emit(start.sessionId, { type: "result", text: "Done." });
    expect(await rpc(page, "workspace/held")).toMatchObject({ held: false, readying: false });

    // The chat says what became of its session.
    await page.goto(`/assistant?run=${idle.runId}`);
    await hydrated(page);
    await expect(page.getByText(/^This chat’s session was ended to get the workspace ready to move\./)).toBeVisible();
  } finally {
    await rpc(page, "agents/delete", { id: agent.id }).catch(() => {});
    runner.close();
  }
});
