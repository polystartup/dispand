import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { conversationFor } from "../connector/conversations.ts";
import { artifacts, messages, stepRuns } from "../db/schema.ts";
import { isSteered } from "../engine/steering.ts";
import type { RunEvent } from "../engine/views.ts";
import { router } from "../rpc/router.ts";
import { asCli, launchedStep, onCloudSession, ownerContext, runnerWithClis, stemOf } from "../runners/test-support.ts";
import { callPlatformTool, toolsOf, type JobIdentity } from "./call.ts";

/** The owner's Stem with a cloud chat going, and a connector conversation of the same Stem. */
async function twoStems() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const { agentId, triggerId } = await stemOf(context, harness.id);
  const { runId: chat } = await call(router.jobs.start, { triggerId }, { context });
  await launchedStep(context.db, chat);
  await onCloudSession(context.db, chat);
  const grant = {
    grantId: "grant_1",
    userId: context.ownerId,
    organizationId: context.organizationId,
    workspaceId: context.workspaceId,
    role: "owner" as const,
  };
  const conversation = await conversationFor(context, grant, undefined, true);
  const job = (runId: string): JobIdentity => ({ runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId });
  return { context, cloud: job(chat), host: job(conversation) };
}

/** A result with the two runs' ids made alike, and the times the calls read left out. */
const alike = (result: unknown, ids: string[]) =>
  JSON.parse(ids.reduce((text, id) => text.replaceAll(id, "RUN"), JSON.stringify(result)).replace(/"\d{4}-\d\d-\d\dT[^"]+"/g, '"AT"'));

/** Stem's tools a connector conversation doesn't have, and why. */
const CLOUD_ONLY: Record<string, string> = {
  // It parks a session to wake it later: a connected AI app's conversation has no session of Dispand's to park (`Rights.host`).
  jobs_wait: "a wait holds a session of Dispand's",
};

test("every tool Stem has answers a connector conversation as it answers Stem's cloud chat, but those it can't hold", async () => {
  const { context, cloud, host } = await twoStems();
  const all = await toolsOf(context.db, cloud);
  expect(Object.keys(CLOUD_ONLY).filter((name) => !all.some((t) => t.name === name))).toEqual([]);
  const tools = all.filter((t) => !(t.name in CLOUD_ONLY));
  expect((await toolsOf(context.db, host)).map((t) => t.name)).toEqual(tools.map((t) => t.name));
  const differ: string[] = [];
  for (const tool of tools) {
    const there = alike(await callPlatformTool(context, cloud, tool.name, {}), [cloud.runId, host.runId]);
    let here = alike(await callPlatformTool(context, host, tool.name, {}), [cloud.runId, host.runId]);
    // The Audit log the second call reads holds the first call's row: whether it answered is what compares.
    if (tool.name === "audit_list") here = { ...here, output: there.output };
    if (JSON.stringify(here) !== JSON.stringify(there)) differ.push(`${tool.name}: ${JSON.stringify(here)} vs ${JSON.stringify(there)}`);
  }
  expect(differ).toEqual([]);
});

test("in a connector conversation, a result from outside steers it, as in Stem's cloud chat", async () => {
  const { context, host } = await twoStems();
  expect(await isSteered(context.db, host.runId)).toBe(false);
  expect(await callPlatformTool(context, host, "plugins_discover", {})).toMatchObject({ ok: true });
  expect(await isSteered(context.db, host.runId)).toBe(true);
});

test("a connector conversation keeps its cards without a step: shown Jobs, artifacts and its setup card", async () => {
  const { context, cloud, host } = await twoStems();
  const seen: RunEvent[] = [];
  const unsubscribe = context.engine.events.subscribe(host.runId, (e) => seen.push(e));
  onTestFinished(unsubscribe);
  expect(await callPlatformTool(context, host, "jobs_show", { id: cloud.runId })).toEqual({ ok: true, output: { id: cloud.runId } });
  expect(
    await callPlatformTool(context, host, "artifact_show", { title: "Plan", format: "svg", code: "<svg xmlns='http://www.w3.org/2000/svg'/>" }),
  ).toMatchObject({
    ok: true,
  });
  expect(await callPlatformTool(context, host, "setup_steps", { add: [{ title: "Sign in", instructions: [] }] })).toMatchObject({ ok: true });
  const cards = await context.db.select().from(messages).where(eq(messages.runId, host.runId));
  expect(cards.map((m) => [m.text, m.stepRunId])).toEqual([
    ["jobs_show", null],
    ["artifact_show", null],
    ["setup", null],
  ]);
  expect((await context.db.select().from(artifacts).where(eq(artifacts.runId, host.runId))).map((a) => a.stepRunId)).toEqual([null]);
  expect(seen.filter((e) => e.type === "message")).toHaveLength(3);
  // Still no step: nothing a card does starts a session for it.
  expect(await context.db.select().from(stepRuns).where(eq(stepRuns.runId, host.runId))).toEqual([]);
});

test("a setup step done wakes no session in a connector conversation", async () => {
  const { context, host } = await twoStems();
  await callPlatformTool(context, host, "setup_steps", { add: [{ title: "Sign in", instructions: [] }] });
  expect(await context.engine.wakeChat(host.runId, { kind: "event", event: "steps-changed" }, context.ownerId)).toBe(false);
  await context.engine.idle();
  expect(await context.db.select().from(stepRuns).where(eq(stepRuns.runId, host.runId))).toEqual([]);
});
