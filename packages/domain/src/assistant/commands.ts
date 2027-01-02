import { hasLevel } from "../access/items.ts";
import { accessible } from "../access/check.ts";
import { pluginNativeKey, workspaceNativeKey } from "../skills/native.ts";
import { filesOverridden } from "../skills/runner-access.ts";
import { ORPCError } from "@orpc/server";
import type { HarnessCommand } from "@dispand/runner-protocol";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { agents, harnesses, runs, skillPackages, skills, skillFiles, plugins, stepRuns } from "../db/schema.ts";
import { newId } from "../ids.ts";
import { memberProcedure, notJob } from "../rpc/context.ts";
import { message } from "../messages/index.ts";
import { openAgent, triggerReader } from "../triggers/access.ts";
import { readableRun } from "../workspace/access.ts";

export type CommandEntry = { name: string; description: string; source: "harness" | "dispand"; skillId?: string };

/** The native catalog plus skills installed in this workspace, without duplicate invocations. */
export const assistantCommands = memberProcedure
  .use(notJob)
  .input(z.object({ agentId: z.string(), runId: z.string().optional(), harnessId: z.string().max(100).optional() }))
  .handler(async ({ input, context }) => {
    // An agent with `configure`, in this workspace.
    const [agent] = await context.db
      .select()
      .from(agents)
      .where(
        and(
          eq(agents.id, input.agentId),
          eq(agents.workspaceId, context.access.workspaceId),
          openAgent(triggerReader(context)),
          sql`${agents.bundles} ? 'configure'`,
        ),
      );
    if (!agent) throw new ORPCError("NOT_FOUND", message("agent.notFound"));
    const [saved] = await context.db
      .select()
      .from(harnesses)
      .where(and(eq(harnesses.id, (!input.runId && input.harnessId) || agent.harnessId), eq(harnesses.workspaceId, context.access.workspaceId)));
    if (!input.runId && input.harnessId && !saved) throw new ORPCError("NOT_FOUND", message("agent.harnessNotFound"));
    let target: { harnessId: string; runnerId: string; kind: "codex" | "claude-code" } | null =
      saved?.type === "cli" ? { harnessId: saved.id, runnerId: saved.runnerId!, kind: saved.kind as "codex" | "claude-code" } : null;
    let sessionId: string | undefined;
    if (input.runId) {
      const [run] = await context.db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.id, input.runId),
            eq(runs.ownerId, context.actorId),
            eq(runs.agentId, agent.id),
            readableRun({ db: context.db, ownerId: context.actorId }),
          ),
        );
      if (!run) throw new ORPCError("NOT_FOUND", message("workflows.runNotFound"));
      const steps = await context.db.select().from(stepRuns).where(eq(stepRuns.runId, run.id));
      const step = steps.find((s) => s.start?.interactive);
      const historical = run.snapshot
        ? (
            await context.db
              .select()
              .from(harnesses)
              .where(and(eq(harnesses.id, run.snapshot.harnessId), eq(harnesses.workspaceId, context.access.workspaceId)))
          )[0]
        : undefined;
      const h =
        (step?.chatSelection?.pending ? undefined : step?.harness) ??
        (historical?.type === "cli" ? { id: historical.id, runnerId: historical.runnerId!, kind: historical.kind as "codex" | "claude-code" } : undefined);
      target = h && !("type" in h && h.type === "cloud") && "runnerId" in h ? { harnessId: h.id, runnerId: h.runnerId, kind: h.kind } : null;
      sessionId = !step?.chatSelection?.pending && (run.status === "running" || run.status === "waiting") ? (step?.sessionId ?? undefined) : undefined;
    }
    // Only from a harness and a runner the caller may have work run on: a Private one asks its owner's machine.
    const caller = { db: context.db, ownerId: context.actorId };
    const ws = context.access.workspaceId;
    if (
      target &&
      !(
        (await hasLevel(caller, ws, { kind: "harness", id: target.harnessId }, "view")) &&
        (await hasLevel(caller, ws, { kind: "runner", id: target.runnerId }, "view"))
      )
    )
      target = null;
    let native: HarnessCommand[] = [];
    let nativeUnavailable = false;
    if (target) {
      try {
        const reply = await context.hub.commands(target.runnerId, {
          type: "commands.request",
          requestId: newId("commands"),
          harness: target.kind,
          ...(sessionId ? { sessionId } : {}),
        });
        if (reply.error || !reply.commands) throw new Error("Discovery failed");
        native = reply.commands;
      } catch {
        nativeUnavailable = true;
      }
    }
    const entries: CommandEntry[] = native.map((c) => ({ name: c.name, description: c.description, source: "harness" }));
    const installed = await context.db
      .select({
        skillId: skills.id,
        name: skills.name,
        description: skills.description,
        package: skillPackages.name,
        packageId: skillPackages.id,
        plugin: plugins,
      })
      .from(skills)
      .innerJoin(skillPackages, eq(skillPackages.id, skills.packageId))
      .leftJoin(plugins, eq(plugins.id, skillPackages.pluginId))
      .where(
        and(
          eq(skillPackages.workspaceId, context.access.workspaceId),
          // Only those the person may open: someone's Private skill is theirs alone.
          accessible("skill", { db: context.db, ownerId: context.actorId }, "view"),
        ),
      )
      .orderBy(asc(skillPackages.name), asc(skills.name));
    const keys = new Map<string, string | undefined>();
    for (const skill of installed) {
      const name = `${skill.package}:${skill.name}`;
      const sameSkill = (c: HarnessCommand) =>
        c.name
          .replace(/~[a-f0-9]{12}$/, "")
          .split(":")
          .at(-1) === skill.name;
      if (!keys.has(skill.packageId)) {
        let key = skill.plugin && !(await filesOverridden(context.db, skill.packageId)) ? pluginNativeKey(skill.plugin) : undefined;
        if (!skill.plugin && native.some((c) => c.sourceKey?.startsWith("workspace:") && sameSkill(c))) {
          const files = await context.db.select().from(skillFiles).where(eq(skillFiles.packageId, skill.packageId));
          key = workspaceNativeKey(files.map((f) => ({ path: f.path, base64: Buffer.from(f.content).toString("base64") })));
        }
        if (key) keys.set(skill.packageId, key);
      }
      const key = keys.get(skill.packageId);
      const nativeIndex = key ? native.findIndex((c) => c.sourceKey === key && sameSkill(c)) : -1;
      if (nativeIndex >= 0) entries[nativeIndex]!.skillId ??= skill.skillId;
      // One turned off that only shares its name is another skill: the session's copy of this one still runs.
      else if (!native.some((c) => c.enabled !== false && (c.name === name || c.aliases?.includes(name))))
        entries.push({ name, description: skill.description, source: "dispand", skillId: skill.skillId });
    }
    // A skill turned off on the machine goes, with the workspace skill its key made it stand for above.
    return { entries: entries.filter((_, i) => native[i]?.enabled !== false), nativeUnavailable, skillsOnly: target?.kind === "codex" };
  });
