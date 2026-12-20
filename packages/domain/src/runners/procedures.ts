import { PluginOperation, PROTOCOL_VERSION, servedProtocol } from "@dispand/runner-protocol";
import { ORPCError } from "@orpc/server";
import { and, asc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { harnesses, runners as runnersTable } from "../db/schema.ts";
import type { Db } from "../db/client.ts";
import type { Auth } from "../auth.ts";
import { managerProcedure, memberProcedure } from "../rpc/context.ts";
import { newId } from "../ids.ts";
import { type RunnerHub, RunnerRequestFailed } from "./hub.ts";
import { imageUpdate, pairCommand, runnerImage } from "./image.ts";
import { createRunner, revokeRunner } from "./pairing.ts";
import { moveProcedures } from "./move.ts";
import { subscriptionProcedures } from "./subscriptions.ts";
import { workspacePlugin, workspaceSkills } from "./workspace-plugin.ts";
import { message } from "../messages/index.ts";

const Name = z.string().trim().min(1).max(100);

/**
 * How a manager sets up a machine before its runner exists: the command that pairs the container
 * runner with this server there (it asks for the code, which never goes in a command line), and the
 * runner image to run, built from this server's commit, with the commit of the setup files. The
 * pairing code comes from `create`, once the machine is up: it expires 15 minutes after.
 */
function setupOf(context: { auth: Auth; commit?: string }) {
  // `ref`: where the setup files are read, the same commit as the image, so neither moves with `main`.
  return { pairCommand: pairCommand(context.auth.options.baseURL), image: runnerImage(context.commit), ref: context.commit ?? "main" };
}

const setup = managerProcedure.handler(({ context }) => setupOf(context));

/** A new runner: its pairing code, only in this answer, to the manager who created it, with its setup (`setup`). */
const create = managerProcedure.input(z.object({ name: Name })).handler(async ({ input, context }) => {
  const { runnerId, pairingCode } = await createRunner(context.db, context.actorId, input.name, context.access);
  return { runnerId, pairingCode, ...setupOf(context) };
});

/**
 * A runner's kind, from its stored row: the container runner reports `sandboxed` at each hello. A
 * runner without it is the bare install only if its last hello was at a protocol the hub takes (older
 * ones never reported it); any other (never connected, or older) is of unknown kind, never taken as bare.
 */
export function runnerKind(row: { clis: { sandboxed?: boolean }; protocolVersion: number | null }): "container" | "bare" | "unknown" {
  if (row.clis.sandboxed) return "container";
  return row.protocolVersion !== null && servedProtocol(row.protocolVersion) ? "bare" : "unknown";
}

/**
 * The workspace's live runners, each with its status as this process's hub sees it: online,
 * outdated (refused for another protocol, with what to run instead) or offline, and the protocol it
 * last connected with or was refused for (null if neither). Only the workspace's own runners are asked about.
 */
export async function workspaceRunners(context: { db: Db; hub: RunnerHub; auth: Auth; access: { workspaceId: string }; commit?: string }) {
  const rows = await context.db
    .select({
      id: runnersTable.id,
      name: runnersTable.name,
      lastSeenAt: runnersTable.lastSeenAt,
      clis: runnersTable.clis,
      // The MCP servers in its own config, for runner tools.
      tools: runnersTable.tools,
      protocolVersion: runnersTable.protocolVersion,
      planLimits: runnersTable.planLimits,
    })
    .from(runnersTable)
    .where(and(eq(runnersTable.workspaceId, context.access.workspaceId), isNull(runnersTable.revokedAt)))
    .orderBy(asc(runnersTable.createdAt), asc(runnersTable.id));
  // An outdated runner can't connect (the hub answers 426, or 400 to one ahead of it) until it runs
  // this server's build, updated in place: its config and token stay. The container runner pulls the
  // image built from this server's commit; the bare install installs the build this server serves.
  const update = imageUpdate(context.commit);
  const updateCommand = `curl -fsSL ${context.auth.options.baseURL}/runner/install.sh | sh -s -- --update`;
  return Promise.all(
    rows.map(async ({ protocolVersion, ...row }) => {
      const r = { ...row, kind: runnerKind({ clis: row.clis, protocolVersion }), runnerUpdate: await context.hub.updates.status(row.id) };
      const runner = context.hub.isOnline(r.id)
        ? { ...r, status: "online" as const }
        : protocolVersion !== null && !servedProtocol(protocolVersion)
          ? {
              ...r,
              status: "outdated" as const,
              ahead: protocolVersion > PROTOCOL_VERSION,
              imageUpdate: update,
              // An outdated runner is never known to be bare (that takes a hello at this protocol): one
              // of unknown kind gets both ways.
              ...(r.kind === "container" ? {} : { updateCommand }),
            }
          : { ...r, status: "offline" as const };
      return { runner, protocolVersion };
    }),
  );
}

const list = memberProcedure.handler(async ({ context }) => (await workspaceRunners(context)).map(({ runner }) => runner));

/** The workspace's live runner, or NOT_FOUND. */
async function requireRunner(context: { db: Db; access: { workspaceId: string } }, runnerId: string) {
  const [runner] = await context.db
    .select({ id: runnersTable.id, ownerId: runnersTable.ownerId })
    .from(runnersTable)
    .where(and(eq(runnersTable.id, runnerId), eq(runnersTable.workspaceId, context.access.workspaceId), isNull(runnersTable.revokedAt)));
  if (!runner) throw new ORPCError("NOT_FOUND", message("tools.runnerNotFound"));
  return runner;
}

const update = managerProcedure.input(z.object({ runnerId: z.string(), name: Name })).handler(async ({ input, context }) => {
  const [row] = await context.db
    .update(runnersTable)
    .set({ name: input.name })
    .where(and(eq(runnersTable.id, input.runnerId), eq(runnersTable.workspaceId, context.access.workspaceId), isNull(runnersTable.revokedAt)))
    .returning({ id: runnersTable.id });
  if (!row) throw new ORPCError("NOT_FOUND", message("tools.runnerNotFound"));
});

const revoke = managerProcedure.input(z.object({ runnerId: z.string() })).handler(async ({ input, context }) => {
  if (!(await revokeRunner(context.db, context.actorId, input.runnerId, context.access))) throw new ORPCError("NOT_FOUND", message("tools.runnerNotFound"));
  context.hub.disconnect(input.runnerId);
  // Its open sessions can't come back: fail them rather than leave their runs waiting (in the runner's workspace, as all of this).
  await context.engine.runnerRevoked(input.runnerId);
});

/**
 * Native plugin operations of any source, on the runner's own machine: only for the manager who
 * registered it, since what they install runs under that machine's account. A workspace's verified
 * plugins and skills go through `workspacePlugin`, for any manager.
 */
const plugins = managerProcedure.input(z.object({ runnerId: z.string(), operation: PluginOperation })).handler(async ({ input, context }) => {
  const runner = await requireRunner(context, input.runnerId);
  if (runner.ownerId !== context.actorId) throw new ORPCError("FORBIDDEN", message("runners.registrantOnly"));
  if ("targets" in input.operation) {
    const available = await context.db
      .select({ kind: harnesses.kind })
      .from(harnesses)
      .where(and(eq(harnesses.runnerId, runner.id), eq(harnesses.workspaceId, context.access.workspaceId), eq(harnesses.type, "cli")));
    if (input.operation.targets.some((h) => !available.some((a) => a.kind === h))) throw new ORPCError("BAD_REQUEST", message("runners.targetNeedsHarness"));
  }
  try {
    return (await context.hub.plugins(runner.id, { type: "plugin.request", requestId: newId("req"), operation: input.operation })).report;
  } catch (error) {
    if (!(error instanceof RunnerRequestFailed)) throw error;
    throw new ORPCError("CONFLICT", message("runners.unavailable"));
  }
});

const refreshClis = managerProcedure.input(z.object({ runnerId: z.string() })).handler(async ({ input, context }) => {
  const runner = await requireRunner(context, input.runnerId);
  try {
    const reply = await context.hub.refreshClis(runner.id, newId("req"));
    if (reply.error) throw new ORPCError("CONFLICT", message("runners.cliRefreshFailed"));
  } catch (error) {
    if (!(error instanceof RunnerRequestFailed)) throw error;
    throw new ORPCError("CONFLICT", message("runners.cliRefreshFailed"));
  }
});

const installUpdate = managerProcedure.input(z.object({ runnerId: z.string() })).handler(async ({ input, context }) => {
  const runner = await requireRunner(context, input.runnerId);
  if (!(await context.hub.updates.request(runner.id))) throw new ORPCError("CONFLICT", message("runners.noUpdate"));
});

export const runners = {
  setup,
  create,
  list,
  update,
  revoke,
  plugins,
  workspacePlugin,
  workspaceSkills,
  installUpdate,
  refreshClis,
  ...subscriptionProcedures,
  ...moveProcedures,
};
