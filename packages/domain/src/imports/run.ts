import { symmetricEncrypt } from "better-auth/crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import type { Kind } from "../archive/format.ts";
import { each } from "../archive/parts.ts";
import { turnOnAgain } from "../archive/repairs.ts";
import { recordAudit } from "../audit/record.ts";
import { importsFiles } from "../data/files.ts";
import type { Tx } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { errorCode, errorKind, logError } from "../log.ts";
import { type Message, message, say, SayError } from "../messages/index.ts";
import { type InitialContext, orgOwnerProcedure } from "../rpc/context.ts";
import { followJobs } from "../retention/cases.ts";
import { runnerCommand } from "../runners/procedures.ts";
import { tellImported } from "../spending/items.ts";
import { emitLog, inSpan, tracer } from "../telemetry/index.ts";
import { deleteWorkspaceIn } from "../workspace/deletion.ts";
import { holding, lockHold, pastHold } from "../workspace/hold.ts";
import { emailInvitation, inviteIn } from "../workspace/invitations.ts";
import type { Held } from "./ground.ts";
import type { Into } from "./ids.ts";
import { isIn, removeAccounts, takePushKeys, writeAccounts, writeMembers } from "./people.ts";
import { add, list, type Listed, MAX_LISTED, type Receiving, type Refused, type Reviewed, withReviewed } from "./review.ts";
import { IMPORTS } from "./staged.ts";
import { type Asked, counted, isAlone, Opening, reading, targetOf } from "./start.ts";
import { bytesOf, fileOwner, type Loading, textIn, Writer } from "./write.ts";

// Loads a file an organization's owner uploaded into its workspace, in place of anything there: reviewed again, its files stored first, then
// every record in one transaction. A failure leaves the workspace as it was, and the store.

const traces = tracer("workspace");

/** What was loaded, and what is left for its owner to do. */
export type ImportDone = {
  ok: true;
  workspaceId: string;
  counts: Partial<Record<Kind, number>>;
  /** What isn't loaded as it was, each said by its item. */
  repairs: Listed<Message>;
  /**
   * `complete`: they sign in as before, on an install that holds nothing else. `invited`: by the link to send them, for a week, whether or not they have an account
   * here; `emailed`, whether this install e-mailed it to them already; `held`, how much waits for them. `left`: someone who isn't in the workspace any more, of whom something is held.
   */
  people: Listed<
    { name: string; email: string } & ({ is: "complete" } | { is: "invited"; link: string; emailed: boolean; held: Held } | { is: "left"; held: Held })
  >;
  /** The access tokens that stayed behind, by their name and whose they are: each is made again by its person. */
  tokens: Listed<{ person: string; name: string }>;
  /** `people`: whose provider's sign-in didn't come with their account. */
  /** `subscriptions`: each one a person enrolls again, as a file enrolls none. */
  signInAgain: {
    tools: Listed<string>;
    apps: Listed<string>;
    people: Listed<{ person: string; provider: string }>;
    subscriptions: Listed<{ person: string; harness: (typeof schema.subscriptionEnrollments.$inferSelect)["harness"] }>;
  };
  turnNotificationsOn: number;
  /**
   * `command`: what takes the runner to this install, run on its machine; null for one that `reconnects` by itself, and where this install has no
   * address a runner may use. `again`: another workspace here has it already, so it is paired anew, as another runner.
   */
  runners: Listed<{ id: string; name: string; reconnects: boolean; again: boolean; command: string | null }>;
  stopOldSide: boolean;
};

type Context = Asked & Pick<InitialContext, "auth" | "secrets" | "engine" | "hub" | "now" | "gitFileUrls" | "commit" | "inviteEmail">;

/** Stores the files the archive has, each under the id it gets here. `stored`: how many were begun, for `removeFiles`. */
async function storeFiles(context: Context, { model, archive, ground }: Reviewed, ownerId: string, stored: { count: number }): Promise<void> {
  await each(model.files, async ({ bytes: _bytes, ...file }) => {
    if (ground.isPackaged(file)) return;
    stored.count++;
    const held = ground.holds("files", file as never) !== undefined;
    await context.files.put(fileOwner(ground, file, held, ownerId), ground.map.of(file.id), await bytesOf(archive, file.id));
  });
}
/** Removes the files of an import that failed. One left is removed by the attachment sweep, as no row names it. */
async function removeFiles(context: Context, { model, ground }: Reviewed, ownerId: string, stored: { count: number }): Promise<void> {
  let left = stored.count;
  await each(model.files, async ({ bytes: _bytes, ...file }) => {
    if (left === 0 || ground.isPackaged(file)) return;
    left--;
    const held = ground.holds("files", file as never) !== undefined;
    await context.files.delete(fileOwner(ground, file, held, ownerId), ground.map.of(file.id));
  });
}

/** Refuses once the install isn't what the review said: it may hold another workspace since. None is made until `tx` ends. */
async function stillSo(context: Context, tx: Tx, { into, alone, target }: Receiving): Promise<void> {
  if (alone) {
    await tx.execute(sql`lock table ${schema.workspaces} in share row exclusive mode`);
    if (!(await isAlone(context.db, into.workspaceId, tx))) throw new ORPCError("CONFLICT", message("import.changed"));
  }
  // Under the workspace's own lock, which every write there takes: nothing comes in between.
  if ((await targetOf(tx, into)) !== target) throw new ORPCError("CONFLICT", message("import.changed"));
}

/** Empties the workspace, and gives it the archive's name. What it had goes with its row, as a deletion's does; the row comes back at once. `parts`: those of the file, which is loaded once this commits. */
async function emptied(context: Context, tx: Tx, { workspaceId, organizationId }: Into, name: string) {
  // A held one is written by its import alone, whose last write releases it.
  await pastHold(tx, "delete", workspaceId);
  const parts = await tx.delete(schema.importParts).where(eq(schema.importParts.workspaceId, workspaceId)).returning({ id: schema.importParts.id });
  const had = await deleteWorkspaceIn(tx, context.engine, workspaceId);
  await tx.insert(schema.workspaces).values({ id: workspaceId, organizationId, name });
  return { ...had, parts };
}

/** The invitations one load e-mails at most: a file names whom it likes, and the rest get their link from its owner. */
export const MAX_MOVE_EMAILS = 100;

const COUNTED = ["people", "tables", "rows", "files", "agents", "triggers", "workflows", "tools", "jobs", "messages"] as const satisfies Kind[];

/** Writes the whole archive, or nothing. */
async function load(context: Context, found: Reviewed, receiving: Receiving, signal: AbortSignal | undefined) {
  const { into, alone } = receiving;
  const { ownerId, workspaceId } = into;
  const { accepted, model, archive, ground, moves, takesPushKeys } = found;
  const now = context.now?.() ?? new Date();
  const repairs: Listed<Message> = { listed: [...accepted.repairs.listed], more: accepted.repairs.more };
  const at: Omit<Loading, "tx"> = {
    ...{ model, archive, ground, into, now, moves, takesPushKeys, secrets: context.secrets, gitFileUrls: !!context.gitFileUrls },
    ...{ keepsApps: alone && !moves, repair: (said) => add(repairs, said) },
  };
  // A person's two-factor is sealed again with this install's auth secret, as Better Auth reads it.
  const authKey = (await context.auth.$context).secretConfig;
  const seal = (data: string) => symmetricEncrypt({ key: authKey, data });
  const signIns: ImportDone["signInAgain"]["people"] = list();
  const accounts = async (authTx: Tx) => {
    if (!alone) return;
    for (const { person, providerId } of await writeAccounts(authTx, at, (value) => textIn(archive, value), seal))
      if (isIn(person)) add(signIns, { person: person.name, provider: providerId.charAt(0).toUpperCase() + providerId.slice(1) });
  };
  const links = new Map<string, string>();
  const sent: Parameters<typeof emailInvitation>[1][] = [];
  const stored = { count: 0 };
  // Better Auth's tables may be on a login of their own, whose rows commit before those that name them.
  const apart = context.authDb !== context.db;
  let made = false;
  try {
    const done = await holding(() =>
      context.db.transaction(async (tx) => {
        await importsFiles(tx);
        await storeFiles(context, found, ownerId, stored);
        await lockHold(tx, workspaceId);
        await stillSo(context, tx, receiving);
        // It waited for whoever was writing there (`lockHold`): nothing it waits for from here on is given up on.
        await tx.execute(sql`select set_config('lock_timeout', '0', true)`);
        const had = await emptied(context, tx, into, model.workspace);
        if (!apart) await accounts(tx);
        else if (alone) {
          made = true;
          await context.authDb.transaction(accounts);
        }
        await writeMembers(tx, at);
        if (takesPushKeys) {
          for (const id of await takePushKeys(tx, at)) at.repair(turnOnAgain({ id }).say);
        }
        await new Writer({ ...at, tx }).write();
        // Said by their number alone: what they asked stays where they were made (`archive/tables.ts`).
        if (model.pageRequestsLeft > 0) at.repair(say("import.repair.pageRequests", { count: model.pageRequestsLeft }));
        // Its invitations nobody accepted, and everyone whose account doesn't come with it.
        // One each, by address: a member as they were, and an invitation a page made to anyone else stays no owner's handoff (`vouched`).
        const invited = new Map<string, { email: string; role: (typeof schema.WORKSPACE_ROLES)[number]; fromPage: boolean }>();
        for (const person of ground.people.values()) if (person.is === "absent" && isIn(person)) invited.set(person.email, { ...person, fromPage: false });
        await each(model.invitations, (i) => {
          const member = invited.get(i.email);
          // A member was here before any page asked: theirs stays a handoff.
          invited.set(i.email, member ?? { email: i.email, role: i.role, fromPage: !!i.fromPage });
        });
        for (const { email, role, fromPage } of invited.values()) {
          const workspaces = [{ workspaceId, role }];
          const { token, expiresAt } = await inviteIn(tx, into, { email, workspaces, fromPage });
          links.set(email, new URL(`/invitation#${token}`, receiving.address).href);
          sent.push({ email, token, expiresAt, workspaces });
        }
        // Whose periods are the file's too, or its own.
        if (alone) await keepSettings(tx, at);
        else await followJobs(tx, workspaceId);
        const counts = Object.fromEntries(COUNTED.map((kind) => [kind, accepted.counts[kind] ?? 0]));
        const by = { workspaceId, ownerId, actor: { type: "user" as const, userId: ownerId } };
        await recordAudit(tx, {
          ...{ ...by, action: "workspace.imported", resource: { type: "workspace", id: workspaceId } },
          details: { purpose: model.purpose, ...counts },
        });
        await tellImported(tx, into, { by: ownerId, at: now });
        // What waited goes on, as after any release (`Engine.redrainReleased`).
        await tx.update(schema.workspaces).set({ releasedAt: now }).where(eq(schema.workspaces.id, workspaceId));
        // Whoever asked is gone: nothing commits.
        signal?.throwIfAborted();
        return had;
      }),
    );
    // What the workspace had before, once nothing can bring it back.
    for (const id of done.runnerIds) context.hub.disconnect(id);
    await Promise.allSettled([...done.files, ...done.parts.map(({ id }) => ({ ownerId: IMPORTS, id }))].map((f) => context.files.delete(f.ownerId, f.id)));
  } catch (err) {
    // A closed request ends the reading, but not what takes back the files and accounts it made.
    found.readOn();
    await removeFiles(context, found, ownerId, stored).catch((left: unknown) => logError("files of a failed import not removed", left));
    if (made) await removeAccounts(context.authDb, at).catch((left: unknown) => logError("accounts of a failed import not removed", left));
    // Taken by the organization's other workspaces since the review.
    if (errorCode(err) === "P0D02") throw new SayError("import.noFiles");
    throw err;
  }
  // Once they are made, on the move's own allowance, which the sender leaves to its caller: one not sent is said, and its link handed over.
  const emailed = new Set<string>();
  for (const invitation of sent.slice(0, MAX_MOVE_EMAILS)) if ((await emailInvitation(context, invitation, "move")) === "sent") emailed.add(invitation.email);
  return { repairs, links, emailed, signIns };
}

/** The organization's own settings, on an install that holds nothing else. */
async function keepSettings(tx: Tx, { model, into }: Omit<Loading, "tx">): Promise<void> {
  await each(model.organizations, async ({ id: _id, ...settings }) => {
    await tx.update(schema.organizations).set(settings).where(eq(schema.organizations.id, into.organizationId));
  });
}

/** The runners as loaded. One is known here by its token's hash, which only its own machine has the token of. */
async function runnersOf(context: Context, { accepted, moves }: Reviewed, { into }: Receiving): Promise<ImportDone["runners"]> {
  const { runners: r } = schema;
  const rows = await context.db
    .select({ id: r.id, name: r.name, tokenHash: r.tokenHash })
    .from(r)
    .where(and(eq(r.workspaceId, into.workspaceId), isNull(r.revokedAt)))
    .orderBy(asc(r.id))
    .limit(MAX_LISTED);
  const listed = rows.map(({ id, name, tokenHash }) => {
    const again = tokenHash === null;
    const reconnects = !again && !moves;
    return { id, name, reconnects, again, command: reconnects ? null : runnerCommand(context, again ? "pair" : "move") };
  });
  return { listed, more: accepted.runners.more };
}

async function finished(
  context: Context,
  found: Reviewed,
  receiving: Receiving,
  { repairs, links, emailed, signIns }: Awaited<ReturnType<typeof load>>,
): Promise<ImportDone> {
  const { accepted, ground } = found;
  const people: ImportDone["people"] = list();
  const nothing = { conversations: 0, memories: 0, pages: 0 };
  const said = new Set<string>();
  for (const person of ground.people.values()) {
    const { name, email, is } = person;
    const held = ground.heldFor(person);
    if (is === "owner") continue;
    if (is === "absent") {
      const link = links.get(email);
      if (link && isIn(person)) said.add(email);
      if (link && isIn(person)) add(people, { name, email, is: "invited", link, emailed: emailed.has(email), held: held ?? nothing });
      else if (held) add(people, { name, email, is: "left", held });
    } else if (isIn(person)) add(people, { name, email, is: "complete" });
  }
  // Whoever was invited there already, and hadn't come.
  for (const [email, link] of links) if (!said.has(email)) add(people, { name: email, email, is: "invited", link, emailed: emailed.has(email), held: nothing });
  const tokens: ImportDone["tokens"] = list();
  await each(found.model.people, ({ name: person, role, tokens: names }) => {
    if (role) for (const name of names) add(tokens, { person, name });
  });
  const subscriptions: ImportDone["signInAgain"]["subscriptions"] = list();
  await each(found.model.enrollments, ({ personId, harness }) => void add(subscriptions, { person: ground.people.get(personId)?.name ?? "", harness }));
  const { counts, signInAgain, turnNotificationsOn, stopOldSide } = accepted;
  return {
    ...{
      ok: true,
      workspaceId: receiving.into.workspaceId,
      counts,
      repairs,
      people,
      tokens,
      signInAgain: { ...signInAgain, people: signIns, subscriptions },
      turnNotificationsOn,
      stopOldSide,
    },
    runners: await runnersOf(context, found, receiving),
  };
}

/**
 * Loads the file into the workspace, whole or not at all, or says why it is refused: it is reviewed again first, as what the install
 * holds may have changed. Asked by the organization's owner alone, confirmed again. Ended by whoever asked being gone, until it commits.
 */
export const importRun = orgOwnerProcedure.input(Opening).handler(({ context, input, signal }) =>
  reading<ImportDone | Refused>(context, input, signal, (into, asked) =>
    counted(
      "run",
      () =>
        inSpan(traces, "workspace.import", { "dispand.workspace.id": into.workspaceId }, errorKind, async () => {
          const [, , , receiving] = asked;
          const done = await withReviewed(asked, async (found) => finished(context, found, receiving, await load(context, found, receiving, signal)));
          if (!done.ok) return done;
          context.engine.questionChanged(into.workspaceId);
          emitLog("workspace", "info", "workspace imported", { "dispand.workspace.id": into.workspaceId });
          return done;
        }),
      (done) => (done.ok ? "ok" : "refused"),
    ),
  ),
);
