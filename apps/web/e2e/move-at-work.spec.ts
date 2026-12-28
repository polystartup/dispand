import { MIN_CLAUDE } from "@dispand/runner-protocol";
import { expect as baseExpect, type Page, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { FakeRunner } from "./fake-runner.ts";
import { leftRunnersGone, rpc } from "./fixtures.ts";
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
test("a move ends every session and waits until their runner says they are gone: a turn ends, is stopped, or the owner cancels the move", async ({ page }) => {
  test.setTimeout(240_000);
  await openApp(page);
  const [scope] = await rpc<{ workspaceName: string; workspaceId: string }[]>(page, "workspace/managed");
  const { workspaceName: name, workspaceId } = scope!;
  await leftRunnersGone(page);
  const runner = await FakeRunner.pair(page, "Move box", { claude: MIN_CLAUDE, sandboxed: true, modelKeys: ["anthropic"] });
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
  const ended = (sessionId: string) => runner.emit(sessionId, { type: "session-ended" });
  /** The stop of this session: the server tells each session again until its runner says it is gone, in no promised order. */
  const stopOf = async (sessionId: string) => {
    for (;;) {
      const stop = await runner.waitFor("session.stop");
      if (stop.sessionId === sessionId) return stop;
    }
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
  const session = "A session of Mover, on Move box";
  const bare = await FakeRunner.pair(page, "Bare box");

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

    // Wait: past its time, the list stays until the Job's session is gone, and the move goes on by itself.
    await page.clock.install();
    const waiting = await move(page, name);
    await expect(waiting.dialog.getByText(/^Getting ready ends every session, each chat's and each Job's/)).toBeVisible();
    const background = waiting.dialog.getByRole("list", { name: /^1 session may still have something running in the background/ });
    await expect(background.getByText("Mover, on Move box")).toBeVisible();
    await waiting.start();
    await expect(waiting.dialog.getByText(session, { exact: true })).toHaveCount(2);
    await expect(waiting.dialog.getByText("Getting ready ends by itself in 30 minutes, and new Jobs start again then.")).toBeVisible();
    // A runner that can't say what its sessions left is named, and marked gone.
    await expect(
      waiting.dialog.getByText(
        "Bare box runs sessions without containers, so Dispand can't make sure what they started has ended. Mark it gone to move without it.",
      ),
    ).toBeVisible();
    expect(await axeViolations(page, "[role=dialog]")).toEqual([]);
    await waiting.dialog.getByRole("button", { name: "Mark Bare box gone" }).click();
    await expect(waiting.dialog.getByRole("heading", { name: "Mark Bare box gone?" })).toBeFocused();
    await expect(waiting.dialog.getByText(/^This revokes the runner: it must be paired again to be used\./)).toBeVisible();
    expect(await axeViolations(page, "[role=dialog]")).toEqual([]);
    await waiting.dialog.getByRole("button", { name: "Mark it gone" }).click();
    await page.clock.fastForward(5_000);
    await expect(waiting.dialog.getByText(/^Bare box/)).toHaveCount(0);
    await stopOf(idle.sessionId);
    ended(idle.sessionId);
    await page.clock.fastForward("10:00");
    await expect(waiting.dialog.getByText(/^Wait 10 minutes more, stop them now, or cancel the move\./)).toBeVisible();
    for (const choice of ["Wait", "Stop it", "Cancel move"]) await expect(waiting.dialog.getByRole("button", { name: choice, exact: true })).toBeVisible();
    await waiting.dialog.getByRole("button", { name: "Wait", exact: true }).click();
    await expect(waiting.dialog.getByText(session, { exact: true })).toHaveCount(1);
    // Its result isn't its end: it is told to, and the move waits for its runner's word.
    runner.emit(first.sessionId, { type: "result", text: "Done." });
    await stopOf(first.sessionId);
    await page.clock.fastForward(5_000);
    await expect(waiting.dialog.getByText(session, { exact: true })).toBeVisible();
    ended(first.sessionId);
    await page.clock.fastForward(5_000);
    await movedThenReleased(waiting.dialog);

    // Stop: its Job is over at once and says that the move stopped it, its session is gone once its runner says so.
    const second = await started(button.id);
    const stopping = await move(page, name);
    await stopping.start();
    await stopping.dialog.getByRole("button", { name: "Stop it" }).click();
    await stopOf(second.sessionId);
    await expect(stopping.dialog.getByText(session, { exact: true })).toBeVisible();
    ended(second.sessionId);
    await page.clock.fastForward(5_000);
    await movedThenReleased(stopping.dialog);

    // Cancel: nothing is held, and the Job made meanwhile starts.
    const third = await started(button.id);
    const cancelled = await move(page, name);
    await cancelled.start();
    await expect(cancelled.dialog.getByText(session, { exact: true })).toBeVisible();
    const { runId: late } = await rpc<{ runId: string }>(page, "jobs/start", { triggerId: button.id });
    await cancelled.dialog.getByRole("button", { name: "Cancel move" }).click();
    await expect(cancelled.download).toBeVisible();
    runner.emit(third.sessionId, { type: "result", text: "Done." });
    ended(third.sessionId);
    const { start } = await runner.waitFor("session.start", 40_000);
    expect(start.cwd.runKey).toContain(late);
    runner.emit(start.sessionId, { type: "result", text: "Done." });
    ended(start.sessionId);
    expect(await rpc(page, "workspace/held")).toMatchObject({ held: false, readying: false });

    // The chat says what became of its session, and the stopped Job, its workspace released since, that it can be run again here.
    await page.goto(`/assistant?run=${idle.runId}`);
    await hydrated(page);
    await expect(page.getByText(/^This chat’s session was ended to get the workspace ready to move\./)).toBeVisible();
    await page.goto(`/settings/workflows/runs/${second.runId}`);
    await hydrated(page);
    await expect(page.getByText("Stopped while getting ready for a move that was cancelled: you can run it again here.").first()).toBeVisible();
  } finally {
    // Never leaves the shared workspace getting ready or held for the specs after it, whatever failed.
    const left = await rpc<{ held: boolean; readying: boolean }>(page, "workspace/held").catch(() => null);
    if (left?.readying) await rpc(page, "organization/cancelReadying", { workspaceId }).catch(() => {});
    if (left?.held) {
      await rpc(page, "organization/confirm", { password: "correct horse battery" }).catch(() => {});
      await rpc(page, "organization/releaseWorkspace", { workspaceId }).catch(() => {});
    }
    await rpc(page, "agents/delete", { id: agent.id }).catch(() => {});
    runner.close();
    bare.close();
  }
});
