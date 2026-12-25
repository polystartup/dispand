import { call } from "@orpc/server";
import { expect, onTestFinished, test, vi } from "vitest";
import { createEngine } from "../engine/cli-harness.ts";
import { platformToolCaller } from "../platform/cloud.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, stemOf } from "../runners/test-support.ts";
import { fakeModel, say } from "./test-model.ts";

// The model's prompt cache reads a prefix only where an earlier request wrote one, byte for byte (`anthropic.ts`
// caches at the end of the tools and of the system prompt). Anything that varies from one conversation to the next
// (a date, an id, the person, the question, an unordered list) put in the tools or the system prompt makes every new
// conversation write them all again: on Stem, about 35k tokens, most of what a question costs.
test("two people's new conversations with Stem send the same tools and system prompt", async () => {
  const base = await ownerContext();
  const model = fakeModel(say("A harness is how an agent reaches a model."), say("People, then Invite person."));
  const engine = createEngine(base.db, base.hub, base.secrets, base.dataEvents, {
    connector: base.tools,
    tools: platformToolCaller(() => owner),
    client: model.client,
    files: base.files,
  });
  onTestFinished(() => engine.stop());
  const owner = { ...base, engine, actorId: base.ownerId, access: { workspaceId: base.workspaceId } };
  const harness = await call(
    router.harnesses.create,
    {
      type: "cloud",
      name: "Cloud",
      kind: "openai-compatible",
      baseUrl: "https://llm.invalid/v1",
      apiKey: "unused",
      // A listed price: an unpriced model is counted at the dearest rates, and two such calls would pass Stem's daily budget.
      model: "claude-haiku-5-5",
      systemPrompt: "Be brief.",
    } as never,
    { context: owner },
  );
  const stem = await stemOf(owner, harness.id);
  const other = { ...(await personContext(base, "user_mia", "manager")), engine };
  for (const [context, text] of [
    [owner, "What's a harness?"],
    [other, "How do I invite my accountant?"],
  ] as const) {
    const { runId } = await call(router.jobs.start, { triggerId: stem.triggerId }, { context });
    await call(router.runs.sendChat, { runId, text }, { context });
  }
  await vi.waitFor(() => expect(model.inputs).toHaveLength(2), { timeout: 10_000 });
  const [first, second] = model.inputs;
  // Stem's own tools are there: the comparison covers what a new conversation would otherwise write again.
  expect(first!.tools.length).toBeGreaterThan(20);
  expect(second!.tools).toEqual(first!.tools);
  expect(second!.system).toBe(first!.system);
  expect(first!.system).not.toContain("What's a harness?");
});
