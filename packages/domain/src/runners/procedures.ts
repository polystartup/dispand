import { ownersAloneAt } from "../access/kinds.ts";
import { PROTOCOL_VERSION, SANDBOX_IMAGE_PROTOCOL, servedProtocol } from "@dispand/runner-protocol";
import { ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { RUNNER_ACCESS, runners as runnersTable, user, workspaces } from "../db/schema.ts";
import type { Db } from "../db/client.ts";
import type { Auth } from "../auth.ts";
import { holds, memberProcedure, notJob, permittedTo } from "../rpc/context.ts";
import { newId } from "../ids.ts";
import { isLoopback } from "../harnesses/model.ts";
import { type RunnerHub, RunnerRequestFailed } from "./hub.ts";
import { imageUpdate, moveCommand, pairCommand, runnerImage } from "./image.ts";
import { approvePairing, findPairing, refusePairing, revokeRunner } from "./pairing.ts";
import { unheldAgents } from "./serves.ts";
import { accessible } from "../access/check.ts";
import { canRead, hasRole } from "../workspace/authorize.ts";
import { moveProcedures } from "./move.ts";
import { runnersSeen } from "./seen.ts";
import { subscriptionProcedures } from "./subscriptions.ts";
import { message } from "../messages/index.ts";
import { calledBy, recordAudit, recordAuditAfter } from "../audit/record.ts";
import { changeRunnerPlanLimit, RunnerPlanLimitInput } from "../spending/procedures.ts";
import { refuseHeld } from "../workspace/gate.ts";

/** A runner's name. */
export const Name = z.string().trim().min(1).max(100);

/** What is run on a runner's machine to `pair` it with this server, or to `move` one it has already; null where no runner can reach it. */
export function runnerCommand({ auth }: { auth: Auth }, kind: "pair" | "move"): string | null {
  const server = new URL(auth.options.baseURL);
  // Null without an https address others reach: a container's loopback is its own, and the runner refuses plain http elsewhere.
  if (server.protocol !== "https:" || isLoopback(server)) return null;
  return (kind === "pair" ? pairCommand : moveCommand)(auth.options.baseURL);
}
/**
 * How someone sets up a machine for a runner: the command that pairs the container runner with this
 * server there (it shows a link to approve it in Dispand), and the runner image built from this server's
 * commit, which the clouds' templates take, with the commit of the setup files.
 */
function setupOf(context: { auth: Auth; commit?: string }) {
  // `ref`: where the setup files are read, the same commit as the image, so neither moves with `main`.
  return { pairCommand: runnerCommand(context, "pair"), image: runnerImage(context.commit), ref: context.commit ?? "main" };
}

const setup = memberProcedure.use(notJob).handler(({ context }) => setupOf(context));

const Code = z.string().trim().min(1).max(32);

/** The machine a pairing code finds, for the approval page: pending, or already approved in this workspace (`runnerId`). */
const pairing = memberProcedure
  .use(notJob)
  .input(z.object({ code: Code }))
  .handler(({ input, context }) => findPairing(context.db, context.actorId, input.code, context.access));

/**
 * Approves the machine a pairing code finds into this workspace, as a runner named `name`, Private to the approver or the
 * workspace's (`access`, which takes Manage runners: `approvePairing`). `enroll`: the approver's own subscription.
 */
const approvePairingProcedure = memberProcedure
  .use(notJob)
  .input(z.object({ code: Code, name: Name, enroll: z.boolean().default(false), access: z.enum(RUNNER_ACCESS).default("workspace") }))
  .handler(({ input, context }) => approvePairing(context.db, context.actorId, input, context.access));

const refusePairingProcedure = permittedTo("runners")
  .use(notJob)
  .input(z.object({ code: Code }))
  .handler(({ input, context }) => refusePairing(context.db, context.actorId, input.code, context.access));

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
export async function workspaceRunners(context: { db: Db; hub: RunnerHub; auth: Auth; access: { workspaceId: string }; commit?: string }, seen?: SQL) {
  const rows = await context.db
    .select({
      id: runnersTable.id,
      name: runnersTable.name,
      access: runnersTable.access,
      ownerId: runnersTable.ownerId,
      lastSeenAt: runnersTable.lastSeenAt,
      clis: runnersTable.clis,
      // The MCP servers in its own config, for runner tools.
      tools: runnersTable.tools,
      protocolVersion: runnersTable.protocolVersion,
      planLimits: runnersTable.planLimits,
      planCaps: runnersTable.planCaps,
      disk: runnersTable.disk,
      drain: runnersTable.drain,
      // A Private one whose owner is Read-only now: kept, serving nothing until the role comes back (`runners/serves.ts`).
      paused: sql<boolean>`(${ownersAloneAt(runnersTable.access)} and not ${hasRole(context.db, runnersTable.ownerId, context.access.workspaceId)})`,
    })
    .from(runnersTable)
    .where(and(eq(runnersTable.workspaceId, context.access.workspaceId), isNull(runnersTable.revokedAt), seen))
    .orderBy(asc(runnersTable.createdAt), asc(runnersTable.id));
  // An outdated runner can't connect (the hub answers 426, or 400 to one ahead of it) until it runs
  // this server's build, updated in place: its config and token stay. The container runner pulls the
  // image built from this server's commit; the bare install installs the build this server serves.
  const update = imageUpdate(context.commit);
  const updateCommand = `curl -fsSL ${context.auth.options.baseURL}/runner/install.sh | sh -s -- --update`;
  return Promise.all(
    rows.map(async ({ protocolVersion, drain, ...row }) => {
      const kind = runnerKind({ clis: row.clis, protocolVersion });
      // Whether it takes a runner tool with its own image: a container runner known to (`SANDBOX_IMAGE_PROTOCOL`).
      const sandboxImages = kind === "container" && (protocolVersion ?? 0) >= SANDBOX_IMAGE_PROTOCOL;
      // Stopping (protocol 63), while still connected: how long its turns may still run. Gone, it is offline (or updating).
      const draining = drain && context.hub.isOnline(row.id) ? { leftMs: drainLeft(new Date(drain.until)) } : null;
      const r = { ...row, kind, sandboxImages, runnerUpdate: await context.hub.updates.status(row.id), draining };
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

type Caller = Parameters<typeof holds>[0];

/**
 * The runners the caller sees, each with the agents on it whose work it can't run, as its registrant may not open them
 * (`unheldAgents`): those they may use, and for who oversees the workspace, everyone's. `mine`: the caller's own. Who
 * registered one is never shown to the rest: to who oversees, anyone else's name (`owner`), as for any item.
 */
const list = memberProcedure.handler(async ({ context }) => {
  const caller = { db: context.db, ownerId: context.actorId, job: context.job, approvedBy: context.approvedBy };
  const unheld = await unheldAgents(context.db, context.access.workspaceId, caller);
  const oversees = !context.job && (await holds(context, "oversee"));
  const rows = await workspaceRunners(context, await runnersSeen(context));
  const ownerIds = oversees ? [...new Set(rows.flatMap(({ runner: r }) => (r.ownerId ? [r.ownerId] : [])))] : [];
  // Only while they may still open the workspace, Read-only too: whose paused runner it is.
  const named = ownerIds.length
    ? await context.db
        .select({ id: user.id, name: user.name })
        .from(user)
        .where(and(inArray(user.id, ownerIds), canRead(context.db, user.id, context.access.workspaceId)))
    : [];
  const names = new Map(named.map((u) => [u.id, u.name]));
  return rows.map(({ runner: { ownerId, ...runner } }) => {
    const mine = !context.job && ownerId === context.actorId;
    const name = ownerId && !mine ? names.get(ownerId) : undefined;
    return { ...runner, mine, ...(name === undefined ? {} : { owner: { name } }), unheld: unheld.get(runner.id) ?? [] };
  });
});

/**
 * The live runners the caller may change: all of the workspace's for who manages runners, else their own Private ones, a
 * person's and never a Job's (`managedRunners` reads it again where a write needs it).
 */
async function changeable(context: Caller & { access: { workspaceId: string }; job?: unknown }): Promise<SQL> {
  const live = and(eq(runnersTable.workspaceId, context.access.workspaceId), isNull(runnersTable.revokedAt))!;
  if (await holds(context, "runners")) return live;
  // A Job changes none of its person's own: their runner stays theirs to change.
  return and(live, ownersAloneAt(runnersTable.access), eq(runnersTable.ownerId, context.actorId), context.job ? sql`false` : undefined)!;
}

/**
 * A live runner the caller may change (`changeable`). One they may only see is FORBIDDEN, as the permission it takes says;
 * any other, NOT_FOUND, never telling another person's Private one is there.
 */
async function requireRunner(
  context: Parameters<typeof changeable>[0] & { job?: { runId: string } | undefined; approvedBy?: string | undefined },
  runnerId: string,
) {
  const one = eq(runnersTable.id, runnerId);
  const [runner] = await context.db
    .select({ id: runnersTable.id, ownerId: runnersTable.ownerId })
    .from(runnersTable)
    .where(and(one, await changeable(context)));
  if (runner) return runner;
  const caller = { db: context.db, ownerId: context.actorId, job: context.job, approvedBy: context.approvedBy };
  const [seen] = await context.db
    .select({ id: runnersTable.id })
    .from(runnersTable)
    .where(and(one, eq(runnersTable.workspaceId, context.access.workspaceId), isNull(runnersTable.revokedAt), accessible("runner", caller, "view")));
  throw seen ? new ORPCError("FORBIDDEN", message("workspace.managerOnly")) : new ORPCError("NOT_FOUND", message("tools.runnerNotFound"));
}

const update = memberProcedure
  .use(notJob)
  .input(z.object({ runnerId: z.string(), name: Name }))
  .handler(async ({ input, context }) => {
    await requireRunner(context, input.runnerId);
    await context.db.transaction(async (tx) => {
      const where = and(eq(runnersTable.id, input.runnerId), await changeable({ ...context, db: tx }));
      const [before] = await tx.select({ name: runnersTable.name }).from(runnersTable).where(where).for("update");
      const [row] = await tx.update(runnersTable).set({ name: input.name }).where(where).returning({ id: runnersTable.id });
      if (!before || !row) throw new ORPCError("NOT_FOUND", message("tools.runnerNotFound"));
      if (before.name === input.name) return;
      // Its id alone, never its name: a name can say whose machine it is.
      await recordAudit(tx, {
        ...calledBy(context),
        action: "workspace.runnerRenamed",
        resource: { type: "workspace", id: context.access.workspaceId },
        details: { runnerId: row.id },
      });
    });
  });

const revoke = memberProcedure
  .use(notJob)
  .input(z.object({ runnerId: z.string() }))
  .handler(async ({ input, context }) => {
    // One the caller may change, never a Job; `revokeRunner` reads the person's right again as it writes.
    await requireRunner(context, input.runnerId);
    if (!(await revokeRunner(context.db, context.actorId, input.runnerId, context.access))) throw new ORPCError("NOT_FOUND", message("tools.runnerNotFound"));
    context.hub.disconnect(input.runnerId);
    // Its open sessions can't come back: fail them rather than leave their runs waiting (in the runner's workspace, as all of this).
    await context.engine.runnerRevoked(input.runnerId);
  });

const refreshClis = memberProcedure
  .use(notJob)
  .input(z.object({ runnerId: z.string() }))
  .handler(async ({ input, context }) => {
    const runner = await requireRunner(context, input.runnerId);
    try {
      const reply = await context.hub.refreshClis(runner.id, newId("req"));
      if (reply.error) throw new ORPCError("CONFLICT", message("runners.cliRefreshFailed"));
    } catch (error) {
      if (!(error instanceof RunnerRequestFailed)) throw error;
      throw new ORPCError("CONFLICT", message("runners.cliRefreshFailed"));
    }
  });

const installUpdate = memberProcedure
  .use(notJob)
  .input(z.object({ runnerId: z.string() }))
  .handler(async ({ input, context }) => {
    const runner = await requireRunner(context, input.runnerId);
    // It writes nothing here: the hold is asked before the runner is.
    await refuseHeld(context.db, eq(workspaces.id, context.access.workspaceId));
    if (!(await context.hub.updates.request(runner.id))) throw new ORPCError("CONFLICT", message("runners.noUpdate"));
  });

/** What is left of a stopping runner's wait. */
const drainLeft = (until: Date) => Math.max(0, until.getTime() - Date.now());

/** Who may change a stopping runner stops waiting for it: its turns are held now, each once its calls in flight have finished. */
const stopWaiting = memberProcedure
  .use(notJob)
  .input(z.object({ runnerId: z.string() }))
  .handler(async ({ input, context }) => {
    const runner = await requireRunner(context, input.runnerId);
    const drain = await context.hub.draining(runner.id);
    // Past its deadline the runner pauses its turns already: nothing left to cut short (`holdDrain` says so too).
    if (!drain || !(await context.hub.holdDrain(runner.id))) throw new ORPCError("CONFLICT", message("runners.notDraining"));
    // Who cut the wait short, and on which runner: nothing of the Jobs it waited for, not even how many (some may be private).
    await recordAuditAfter(context.db, {
      workspaceId: context.access.workspaceId,
      ownerId: context.actorId,
      actor: { type: "user", userId: context.actorId },
      action: "workspace.runnerWaitStopped",
      resource: { type: "workspace", id: context.access.workspaceId },
      details: { runnerId: runner.id },
    });
  });

/** The share of a window of the runner's own login at which work nobody waits for stops (`spending/plan-holds.ts`): a manager's, never a Job's. */
const setPlanLimit = permittedTo("budgets")
  .use(notJob)
  .input(RunnerPlanLimitInput)
  .handler(async ({ input, context }) => {
    await changeRunnerPlanLimit({ ...context, at: { workspaceId: context.access.workspaceId, by: context.actorId } }, input);
  });

export const runners = {
  setup,
  pairing,
  approvePairing: approvePairingProcedure,
  refusePairing: refusePairingProcedure,
  list,
  update,
  revoke,
  installUpdate,
  stopWaiting,
  refreshClis,
  setPlanLimit,
  ...subscriptionProcedures,
  ...moveProcedures,
};
