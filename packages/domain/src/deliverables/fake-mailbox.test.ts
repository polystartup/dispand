import { expect, test } from "vitest";
import { tools } from "../db/schema.ts";
import { ownerContext } from "../runners/test-support.ts";
import { fakeMailboxes } from "./fake-mailbox.ts";

test("development's mailboxes: one per tool that exists, kept between reads, signed in by whoever added the tool", async () => {
  const context = await ownerContext();
  await context.db.insert(tools).values({
    id: "tool_mail",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "Mail",
    kind: "http",
    url: "https://mcp.example.com/",
    transport: "streamable-http",
    actions: [],
  });
  const mailboxOf = fakeMailboxes();
  expect(await mailboxOf(context, null)).toBeNull();
  expect(await mailboxOf(context, "tool_none")).toBeNull();
  const box = (await mailboxOf(context, "tool_mail"))!;
  expect(await box.signer()).toBe(context.ownerId);
  const { draftId } = await box.mailbox.create({ to: ["a@example.com"], cc: [], bcc: [], subject: "S", body: "B", html: false, attachments: [] }, null);
  expect((await (await mailboxOf(context, "tool_mail"))!.mailbox.read(draftId))?.content.subject).toBe("S");
});
