import { call } from "@orpc/server";
import { PROTOCOL_VERSION, type ServerToRunner } from "@dispand/runner-protocol";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { plugins, runners, skillFiles, skillPackages, skills } from "../db/schema.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, recordingHub, runnerWithClis } from "../runners/test-support.ts";
import { pluginScanNotice } from "./scan-notices.ts";
import type { PluginScans } from "./scans.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;

/** An agent granted two native plugins, one pinned from read `bad`, one from `good`, and its plugin's skills; a session start, with or without plugin scans. */
async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  // A runner on the current protocol: older ones get no native plugins at all.
  await context.db.update(runners).set({ protocolVersion: PROTOCOL_VERSION }).where(eq(runners.id, runnerId));
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const plugin = (id: string, nativeScanDigest: string) =>
    context.db.insert(plugins).values({
      id,
      ownerId: context.ownerId,
      workspaceId: context.workspaceId,
      name: id,
      description: "",
      sha: "a".repeat(40),
      components: { skills: [], mcpServers: [], agents: [] },
      nativeDigest: DIGEST,
      nativeScanDigest,
    });
  await plugin("plugin_bad", "bad");
  await plugin("plugin_good", "good");
  // The malicious plugin's skills, given to the agent.
  await context.db
    .insert(skillPackages)
    .values({ id: "pkg_bad", ownerId: context.ownerId, workspaceId: context.workspaceId, name: "bad", description: "", pluginId: "plugin_bad" });
  await context.db.insert(skills).values({ id: "skill_bad", packageId: "pkg_bad", name: "triage", description: "Triage." });
  const md = Buffer.from("---\nname: triage\ndescription: Triage.\n---\n\nTriage.\n");
  await context.db.insert(skillFiles).values({ packageId: "pkg_bad", path: "triage/SKILL.md", content: md });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", skillPackageIds: ["pkg_bad"] }, { context });
  await call(router.agents.setNativePlugins, { agentId: agent.id, pluginIds: ["plugin_bad", "plugin_good"] }, { context });
  const bad = new Set(["bad"]);
  const scans: Pick<PluginScans, "malicious"> = { malicious: async (digests) => new Set(digests.filter((d) => bad.has(d))) };
  const start = async (withScans: boolean) => {
    const sent: ServerToRunner[] = [];
    const engine = new Engine(
      context.db,
      new CliHarnessAdapter(context.db, recordingHub(sent), context.secrets, withScans ? scans : undefined),
      undefined,
      undefined,
      undefined,
      context.secrets,
    );
    onTestFinished(() => engine.stop());
    const trigger = await call(
      router.triggers.create,
      { agentId: agent.id, name: `Go ${crypto.randomUUID()}`, instructions: "Work.", config: { kind: "manual", placement: "button" } },
      { context },
    );
    await engine.startJob(trigger.id, context.ownerId);
    await vi.waitFor(() => expect(sent.some((m) => m.type === "session.start")).toBe(true));
    const begun = sent.flatMap((m) => (m.type === "session.start" ? [m.start] : []))[0]!;
    await engine.stop();
    return { native: begun.nativePlugins?.map((p) => p.pluginId) ?? [], skills: begun.skills.map((s) => s.name) };
  };
  return { context, bad, start };
}

test("a native revision whose read is malicious isn't delivered to a new session; its skills still are; a cleared scan delivers it again", async () => {
  const { bad, start } = await setup();
  expect(await start(true)).toEqual({ native: ["plugin_good"], skills: ["bad"] });
  // Both withheld: the start carries no native plugins at all.
  bad.add("good");
  expect((await start(true)).native).toEqual([]);
  bad.clear();
  expect((await start(true)).native).toEqual(["plugin_bad", "plugin_good"]);
});

test("without plugin scans every native revision is delivered", async () => {
  const { start } = await setup();
  expect((await start(false)).native).toEqual(["plugin_bad", "plugin_good"]);
});

test("the malware notice says the native version no longer loads only while it is withheld", async () => {
  const { context, bad } = await setup();
  await pluginScanNotice(context.db, context.workspaceId, "plugin_bad", "malware", 1);
  const notice = async () =>
    (
      await call(
        router.questions.notices,
        { status: "pending" },
        { context: { ...context, pluginScans: { malicious: async (d: string[]) => new Set(d.filter((x) => bad.has(x))) } } as never },
      )
    )[0]!;
  expect((await notice()).plugin).toMatchObject({ name: "plugin_bad", withheld: true });
  bad.clear();
  expect((await notice()).plugin).toMatchObject({ withheld: false });
});
