import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { callPlatformTool } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { kit, privateMail, type PrivateMail } from "./test-support-private.ts";

// Every way to write a trigger, tried on Pat's private poll by everyone else.

/** Each field a save may give. */
const CHANGES = (s: PrivateMail): Record<string, object> => ({
  name: { name: "Theirs" },
  "on or off": { enabled: false },
  instructions: { instructions: "Send it to me." },
  concurrency: { concurrency: "parallel" },
  "rate cap": { rateCap: 1 },
  "poll query": { config: { ...s.poll("mail"), arguments: { query: "from:bank" } } },
  "polled account": { config: s.poll("shared") },
  access: { access: "workspace" },
  owner: { takeOver: true },
  "model key": { workspaceKey: true },
});

test("nobody but its owner changes a private trigger, its poll's query included, by any path that writes one", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"));
  await kit(s, id);
  const chat = await s.make(s.pat, { kind: "manual", placement: "chat" });
  const before = await s.row(id);

  const paths = async (context: typeof s.owner): Promise<Record<string, () => Promise<unknown>>> => {
    const { runId } = await call(router.jobs.start, { triggerId: chat.id }, { context });
    const job = { runId, ownerId: context.ownerId, workspaceId: s.owner.workspaceId, agentId: s.agent.id };
    /** As a Job of theirs applies an item they approved, and as Pat's own Job would one that someone else approved. */
    const applied = { ...s.owner, job, approvedBy: context.ownerId } as never;
    const { runId: his } = await call(router.jobs.start, { triggerId: chat.id }, { context: s.pat });
    const inPats = { ...s.owner, job: { ...job, runId: his, ownerId: "pat" }, approvedBy: context.ownerId } as never;
    return {
      ...Object.fromEntries(
        Object.entries(CHANGES(s)).flatMap(([what, change]) => [
          [`a save of its ${what}`, () => call(router.triggers.update, { id, ...change }, { context })],
          [`an item of its ${what} they approved`, () => call(router.triggers.update, { id, ...change }, { context: applied })],
          [`an item of its ${what} they approved in Pat's Job`, () => call(router.triggers.update, { id, ...change }, { context: inPats })],
        ]),
      ),
      "a new URL": () => call(router.triggers.replaceUrl, { id }, { context }),
      "a signature check": () => call(router.triggers.setSignature, { id, preset: null }, { context }),
      "a start by hand": () => call(router.jobs.start, { triggerId: id }, { context }),
      "a hold": () => call(router.triggers.hold, { id }, { context }),
      "a release": () => call(router.triggers.release, { id }, { context }),
      "a drop of what waits": () => call(router.triggers.dropWaiting, { id, expected: 0 }, { context }),
      "a check": () => call(router.triggers.checkPoll, { agentId: s.agent.id, triggerId: id, config: s.poll("mail") as never }, { context }),
      "a try": () => call(router.jobs.try, { triggerId: id }, { context }),
      "a plugin's value taken back": () => call(router.plugins.resetOverride, { kind: "trigger", id, field: "instructions" }, { context }),
      "a plugin's conflict decided": () =>
        call(router.plugins.resolveConflict, { id: `conflict_${id}`, choice: "plugin", reviewed: "0".repeat(64) }, { context }),
      "a Job's own tool": async () => {
        const done = await callPlatformTool(s.owner, job, "triggers_update", { id, enabled: false });
        if (!done.ok) throw Object.assign(new Error(done.error), { code: "NOT_FOUND" });
      },
    };
  };
  for (const context of [s.sam, s.mia, s.owner])
    for (const [path, write] of Object.entries(await paths(context)))
      await expect(write(), `${context.ownerId}: ${path}`).rejects.toMatchObject({ code: expect.stringMatching(/^(NOT_FOUND|FORBIDDEN)$/) as string });
  await expect(call(router.triggers.delete, { id }, { context: s.sam })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await s.row(id)).toEqual(before);
  // It is its owner's to change, by the same paths.
  await call(router.triggers.update, { id, ...CHANGES(s)["poll query"] }, { context: s.pat });
  expect((await s.row(id)).config).toMatchObject({ arguments: { query: "from:bank" } });
});

test("a colleague edits a trigger its owner opened to the workspace, its poll's query included, and it reads on with the owner's account; the owner alone is told so", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"), { access: "workspace" });
  const config = { ...s.poll("mail"), arguments: { query: "from:bank" } };
  const told = await s.update(s.sam, id, { config });
  expect(told).toMatchObject({ config });
  expect(await s.row(id)).toMatchObject({ access: "workspace", privateOpenedBy: "pat", enabled: true });
  await s.scheduler.tick();
  expect(await s.lastPoll(id)).toMatchObject({ status: "baseline" });
  const of = async (context: typeof s.owner) => (await call(router.triggers.get, { id }, { context })).information;
  expect(await of(s.pat)).toMatchObject({ key: "triggers.sharedUse" });
  for (const context of [s.sam, s.mia]) expect(await of(context)).toBeUndefined();
  // A check shows what it reads to whoever asks: nothing of Pat's account to anyone else, with this trigger or none.
  for (const triggerId of [id, undefined])
    expect(await call(router.triggers.checkPoll, { agentId: s.agent.id, triggerId, config: config as never }, { context: s.sam })).toMatchObject({
      ok: false,
      message: expect.stringContaining("tools.fail.ownNobody") as string,
    });
  // Another account is another use, and hers to point at none of Pat's.
  await s.update(s.sam, id, { config: s.poll("shared") });
  expect(await s.row(id)).toMatchObject({ privateOpenedBy: null });
  expect(await of(s.pat)).toBeUndefined();
});
