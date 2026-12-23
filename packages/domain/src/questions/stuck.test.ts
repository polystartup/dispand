import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agentTools, tools } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";

test("a tool whose sign-in stopped working is stuck for whoever signed it in and managers, until it is signed in again", async () => {
  const owner = await ownerContext();
  const dee = await personContext(owner, "dee", "member");
  const bo = await personContext(owner, "bo", "member");
  const cy = await personContext(owner, "cy", "manager");
  const signedInAt = new Date("2026-12-03T10:12:00Z");
  await owner.db.insert(tools).values({
    id: "tool_gmail",
    workspaceId: owner.workspaceId,
    name: "Gmail",
    kind: "http",
    auth: "oauth",
    oauthStatus: "connected",
    signedInAt,
    signedInBy: "dee",
  } as never);
  const agent = await call(router.agents.list, undefined, { context: owner });
  if (agent[0]) await owner.db.insert(agentTools).values({ agentId: agent[0].id, toolId: "tool_gmail" });
  const stuck = async (context: typeof owner) => (await call(router.questions.stuck, undefined, { context })).signIns;
  const counted = async (context: typeof owner) => (await call(router.questions.count, undefined, { context })).count;
  // Connected: nothing is stuck.
  expect(await stuck(dee)).toEqual([]);
  const before = { dee: await counted(dee), bo: await counted(bo), cy: await counted(cy) };
  await owner.db.update(tools).set({ oauthStatus: "reauthorize" }).where(eq(tools.id, "tool_gmail"));
  const item = { id: "tool_gmail", name: "Gmail", signedInAt, signedInBy: "dee", agents: agent[0] ? 1 : 0, triggers: 0 };
  expect(await stuck(dee)).toEqual([item]);
  expect(await stuck(cy)).toEqual([item]);
  // Another member, who didn't sign it in, has nothing to do there.
  expect(await stuck(bo)).toEqual([]);
  expect({ dee: await counted(dee), bo: await counted(bo), cy: await counted(cy) }).toEqual({ dee: before.dee + 1, bo: before.bo, cy: before.cy + 1 });
  // An agent that gets it through a skill requiring it uses it too, counted once beside one given it directly.
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const mail = await call(
    router.skills.create,
    { name: "mail", description: "Mail", instructions: "Reply.", requiredToolIds: ["tool_gmail"] },
    { context: owner },
  );
  const clerk = await call(
    router.agents.create,
    { name: "Clerk", harnessId: harness.id, systemPrompt: "", skillPackageIds: [mail.packageId] },
    { context: owner },
  );
  expect(await stuck(cy)).toMatchObject([{ agents: item.agents + 1 }]);
  await owner.db.insert(agentTools).values({ agentId: clerk.id, toolId: "tool_gmail" });
  expect(await stuck(cy)).toMatchObject([{ agents: item.agents + 1 }]);
  // Signed in again: it leaves by itself.
  await owner.db.update(tools).set({ oauthStatus: "connected" }).where(eq(tools.id, "tool_gmail"));
  expect(await stuck(cy)).toEqual([]);
});
