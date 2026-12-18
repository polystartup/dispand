import { skillFiles } from "../db/schema.ts";
import { eq } from "drizzle-orm";
import { workspaceNativeKey } from "../skills/native.ts";
import { call } from "@orpc/server";
import { expect, test, vi } from "vitest";
import { router } from "../rpc/router.ts";
import type { HarnessCommand } from "@dispand/runner-protocol";
import { runnerWithClis, ownerContext, personContext } from "../runners/test-support.ts";

test("Assistant catalog supplements native commands, preserves namespaces and falls back on discovery failure", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context, "Runner");
  const harness = await call(router.harnesses.create, { name: "CLI", kind: "claude-code", runnerId, permissionMode: "default" }, { context });
  const assistant = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context });
  const pkg = await call(router.skills.create, { name: "tidy", description: "Tidy", instructions: "Tidy", requiredToolIds: [] }, { context });
  const files = await context.db.select().from(skillFiles).where(eq(skillFiles.packageId, pkg.packageId));
  const key = workspaceNativeKey(files.map((f) => ({ path: f.path, base64: Buffer.from(f.content).toString("base64") })));
  const discover = vi.spyOn(context.hub, "commands").mockResolvedValue({
    type: "commands.replied",
    requestId: "r",
    commands: [
      { name: "tidy:tidy", description: "Native tidy", sourceKey: key },
      { name: "other:tidy", description: "Other tidy" },
    ],
  });
  const cloud = await call(
    router.harnesses.create,
    { type: "cloud", name: "Other", kind: "anthropic", model: "sonnet", apiKey: "local-test-key", systemPrompt: "" },
    { context },
  );
  const draft = await call(router.assistantCommands, { agentId: assistant.agentId, harnessId: cloud.id }, { context });
  expect(draft.entries.every((entry) => entry.source === "dispand")).toBe(true);
  expect(discover).not.toHaveBeenCalled();
  await expect(call(router.assistantCommands, { agentId: assistant.agentId, harnessId: "missing" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const catalog = await call(router.assistantCommands, { agentId: assistant.agentId }, { context });
  expect(catalog.entries.filter((e) => e.name === "tidy:tidy")).toEqual([
    { name: "tidy:tidy", description: "Native tidy", source: "harness", skillId: expect.any(String) },
  ]);
  expect(catalog.entries.some((e) => e.name === "other:tidy")).toBe(true);
  discover.mockRejectedValue(new Error("offline"));
  const fallback = await call(router.assistantCommands, { agentId: assistant.agentId }, { context });
  expect(fallback.nativeUnavailable).toBe(true);
  expect(fallback.entries.find((e) => e.name === "tidy:tidy")).toMatchObject({ source: "dispand", skillId: expect.any(String) });
  discover.mockResolvedValue({
    type: "commands.replied",
    requestId: "r",
    commands: [{ name: `dispand-${pkg.packageId}`.toLowerCase().replaceAll("_", "-") + ":tidy", description: "Native workspace skill", sourceKey: key }],
  });
  const nativeWorkspace = await call(router.assistantCommands, { agentId: assistant.agentId }, { context });
  expect(nativeWorkspace.entries.filter((e) => e.name.endsWith(":tidy"))).toEqual([
    expect.objectContaining({ source: "harness", skillId: expect.any(String) }),
  ]);
  discover.mockResolvedValue({
    type: "commands.replied",
    requestId: "r",
    commands: [{ name: "tidy:tidy", description: "Independent native plugin", sourceKey: "different-source" }],
  });
  const separate = await call(router.assistantCommands, { agentId: assistant.agentId }, { context });
  expect(separate.entries.find((e) => e.source === "harness")).not.toHaveProperty("skillId");
  expect(separate.entries.some((e) => e.name === "tidy:tidy" && e.source === "dispand")).toBe(false);
  await expect(call(router.assistantCommands, { agentId: "missing" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a skill turned off on the machine stays out of the picker, and so does the workspace skill it stands for", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context, "Runner");
  const harness = await call(router.harnesses.create, { name: "Codex", kind: "codex", runnerId, permissionMode: "default" }, { context });
  const assistant = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context });
  const key = async (name: string) => {
    const { packageId } = await call(router.skills.create, { name, description: name, instructions: name, requiredToolIds: [] }, { context });
    const files = await context.db.select().from(skillFiles).where(eq(skillFiles.packageId, packageId));
    return workspaceNativeKey(files.map((f) => ({ path: f.path, base64: Buffer.from(f.content).toString("base64") })));
  };
  const [tidy, sort] = [await key("tidy"), await key("sort")];
  const reply = (commands: HarnessCommand[]) => vi.spyOn(context.hub, "commands").mockResolvedValue({ type: "commands.replied", requestId: "r", commands });
  const picker = async () =>
    (await call(router.assistantCommands, { agentId: assistant.agentId }, { context })).entries
      .map((e) => `${e.source}:${e.name}`)
      .filter((e) => !e.startsWith("dispand:dispand-platform:"));
  // The session's copy, and a native installation of the same files: Codex runs neither.
  reply([
    { name: "tidy:tidy", description: "Tidy", sourceKey: tidy, enabled: false },
    { name: "native:sort", description: "Sort", sourceKey: sort, enabled: false },
    { name: "mine", description: "Mine", enabled: false },
    { name: "other", description: "Other" },
  ]);
  expect(await picker()).toEqual(["harness:other"]);
  // Another skill of the same name, turned off, and an older runner, which leaves off skills out: the workspace's show as before.
  for (const commands of [[{ name: "tidy:tidy", description: "Tidy", enabled: false }], []]) {
    reply([...commands, { name: "other", description: "Other" }]);
    expect(await picker()).toEqual(["harness:other", "dispand:sort:sort", "dispand:tidy:tidy"]);
  }
});

test("the catalog is that of any agent with configure, Stem included, whoever made it: none without it", async () => {
  const context = await ownerContext();
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "anthropic", model: "sonnet", apiKey: "local-test-key", systemPrompt: "" },
    { context },
  );
  await call(router.skills.create, { name: "tidy", description: "Tidy", instructions: "Tidy", requiredToolIds: [] }, { context });
  const make = (name: string, bundles: ("data" | "configure")[]) =>
    call(router.agents.create, { name, harnessId: harness.id, systemPrompt: "", bundles }, { context });
  const builder = await make("Builder", ["configure"]);
  const clerk = await make("Clerk", ["data"]);
  const stem = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context });
  const pat = await personContext(context, "pat", "member");
  for (const agentId of [builder.id, stem.agentId])
    expect((await call(router.assistantCommands, { agentId }, { context: pat })).entries).toContainEqual(
      expect.objectContaining({ name: "tidy:tidy", source: "dispand" }),
    );
  await expect(call(router.assistantCommands, { agentId: clerk.id }, { context: pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
});
