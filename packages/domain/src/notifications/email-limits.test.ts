import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agents, emailSends, notes, runLimits, runs, user } from "../db/schema.ts";
import { PushSender, type Send } from "../push/sender.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext, personContext } from "../runners/test-support.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 3));

test("a failed Job and a note are mailed only to who may open each restricted item their run used, at the time it is sent", async () => {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  const { agentId } = await jobIdentity(owner);
  const bo = await personContext(owner, "bo", "member");
  await db.update(user).set({ emailVerified: true }).where(eq(user.id, "bo"));
  await call(router.notifications.update, { email: true, push: false, note: true }, { context: { ...bo, noticeEmail: async () => {} } });
  // Bo's Job used the owner's own agent: it keeps it as a limit, and Bo can't open it.
  await db.update(agents).set({ access: "private", ownerId: owner.ownerId }).where(eq(agents.id, agentId));
  await tick();
  const run = { workspaceId, ownerId: "bo", source: "agent" as const, agentId, version: 1 };
  await db.insert(runs).values([
    { ...run, id: "run_failed", status: "failed", error: "Payroll", finishedAt: new Date() },
    { ...run, id: "run_noted", status: "succeeded", finishedAt: new Date() },
  ]);
  await db.insert(runLimits).values(["run_failed", "run_noted"].map((runId) => ({ runId, itemType: "agent" as const, itemId: agentId })));
  await db.insert(notes).values({ id: "note_1", runId: "run_noted", addresseeId: "bo", text: "Payroll" });
  const mails: { to: string; subject: string; text: string }[] = [];
  const sender = new PushSender(db, owner.engine, owner.secrets, {
    subject: "mailto:push@example.com",
    send: vi.fn<Send>(),
    email: { send: async (mail) => void mails.push(mail), appUrl: "https://dispand.example.com" },
  });
  onTestFinished(() => sender.stop());

  await sender.flush();
  expect(mails).toEqual([]);
  // Opened to the workspace, both reach Bo in the next e-mail.
  await db.update(agents).set({ access: "workspace" }).where(eq(agents.id, agentId));
  await db.delete(emailSends);
  await sender.flush();
  expect(mails).toHaveLength(1);
  expect(mails[0]!.to).toBe("bo@example.com");
  expect(mails[0]!.text).not.toContain("Payroll");
});
