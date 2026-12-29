import type { FileStore } from "../data/file-store.ts";
import { and, countDistinct, eq, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type Db, hasOneConnection, inSnapshot, type Tx } from "../db/client.ts";
import { pageRequests, questions, runs, user, workspaces } from "../db/schema.ts";
import { isSharedBySeveral } from "../db/scope.ts";
import { refuse } from "../archive/format.ts";
import type { Model } from "../archive/write.ts";
import type { Auth } from "../auth.ts";
import type { SecretBox } from "../secrets.ts";
import { numberHeld, numberWaiting, withHeld } from "./held.ts";
import { historyOf, numberHistory } from "./history.ts";
import { installOf, numberInstall } from "./install.ts";
import { Names } from "./names.ts";
import type { Source } from "./scope.ts";
import { attachmentsOf, numberSetup, setupOf } from "./setup.ts";

/** Where a workspace is read from. `authDb`: Better Auth's tables, `db` itself or another login. `heldAt`: the hold it is read under, to move it. */
export type Exported = {
  db: Db;
  authDb: Db;
  files: FileStore;
  secrets: SecretBox;
  /** Better Auth's, whose secret seals each person's two-factor. */
  auth: Pick<Auth, "$context">;
  workspaceId: string;
  organizationId: string;
  /** The organization's owner who exports it. */
  ownerId: string;
  address: string;
  heldAt?: Date;
};

export const released = () => new Error("The workspace was released since it was held to be exported");

/** Says, for the rest of `tx` alone, that it is the export of `workspaceId`: every transaction an export reads the workspace in, and no other, says so first. */
const exporting = (tx: Tx, workspaceId: string) => tx.execute(sql`select set_config('dispand.export', ${workspaceId}, true)`);

/** Gives `work` the workspace as the archive's writer takes it, all of it as it is at one moment, for as long as `work` lasts. */
export function withWorkspace<T>(from: Exported, work: (model: Model, names: Names, source: Source) => Promise<T>): Promise<T> {
  const { db, authDb, address, files, secrets, auth, workspaceId, organizationId, ownerId } = from;
  const shared = isSharedBySeveral(db);
  return underHold(from, (begun) =>
    inSnapshot(db, async (tx) => {
      await exporting(tx, workspaceId);
      await begun(tx);
      const names = new Names();
      const read = async (source: Source) => work(await modelOf(source, names, address), names, source);
      const authKey = (await auth.$context).secretConfig;
      const source = { files, secrets, authKey, workspaceId, organizationId, ownerId, tx, shared };
      return authDb === db
        ? read({ ...source, authTx: tx })
        : inSnapshot(authDb, async (authTx) => {
            await exporting(authTx, workspaceId);
            return read({ ...source, authTx });
          });
    }),
  );
}

/**
 * Runs `read`, whose transaction calls `begun` before it reads anything: its snapshot is taken by then. To move, the workspace's row stays locked until
 * then and the same hold must stand, so no release comes between the two; anything else stops before a row is read.
 */
async function underHold<T>({ db, workspaceId, heldAt }: Exported, read: (begun: (tx: Tx) => Promise<void>) => Promise<T>): Promise<T> {
  const rowOf = (tx: Tx) => tx.select({ heldAt: workspaces.heldAt }).from(workspaces).where(eq(workspaces.id, workspaceId));
  const stands = ([row]: { heldAt: Date | null }[]) => {
    if (heldAt && row?.heldAt?.getTime() !== heldAt.getTime()) throw released();
  };
  const begin = async (tx: Tx) => stands(await rowOf(tx));
  // With one connection, a transaction can't wait for another: the snapshot's own read of the hold says the same.
  if (!heldAt || hasOneConnection(db)) return read(begin);
  let reading: Promise<T> | undefined;
  // This transaction reads only the workspace's own row, to lock it: what the export reads, it reads in `read`'s.
  await db.transaction(async (tx) => {
    stands(await rowOf(tx).for("update"));
    await new Promise<void>((resolve, reject) => {
      reading = read(async (snapshot) => {
        await begin(snapshot);
        resolve();
      });
      reading.catch(reject);
    });
  });
  return reading!;
}

async function modelOf(at: Source, names: Names, address: string): Promise<Model> {
  // Everything is numbered before anything names it.
  const rows = await numberSetup(at, names);
  const waiting = await numberWaiting(at, names, rows.people);
  await numberHistory(at, names);
  const installed = await numberInstall(at, names);
  const held = waiting.length > 0 ? await numberHeld(at, names, waiting, installed.here) : undefined;
  await checkStored(at);
  const { leftOut, ...setup } = await setupOf(at, rows, names);
  const pageRequestsLeft = await openPageRequests(at);
  const model = {
    ...{ ...historyOf(at, rows, names), ...installOf(at, installed, names), ...setup },
    ...{ leftOut: [...leftOut, ...installed.leftOut], pageRequestsLeft, address },
  };
  return held ? withHeld(model, held, names) : model;
}

/** The page requests still waiting for their Approval: they stay on the install (`tables.ts`), the file says only how many. */
async function openPageRequests({ tx, workspaceId }: Source): Promise<number> {
  const [row] = await tx
    // A team's request is a question for each of its people: counted once.
    .select({ n: countDistinct(pageRequests.id) })
    .from(pageRequests)
    .innerJoin(questions, eq(questions.pageRequestId, pageRequests.id))
    .where(and(eq(pageRequests.workspaceId, workspaceId), eq(questions.status, "pending")));
  return row?.n ?? 0;
}

/**
 * Refuses a file the store has lost before anything is written: its bytes are read last. By its name, but one of someone's
 * private conversation, whose person alone is said: the check, a preview, asks no confirmation and writes no Audit row.
 */
async function checkStored(at: Source): Promise<void> {
  const conversation = alias(runs, "conversation");
  const privateTo = (jobId: string) =>
    at.tx
      .select({ person: user.name })
      .from(runs)
      .innerJoin(conversation, eq(conversation.id, runs.conversationId))
      .innerJoin(user, eq(user.id, conversation.ownerId))
      .where(and(eq(runs.id, jobId), isNull(conversation.sharedAt)));
  for await (const page of attachmentsOf(at)) {
    const left = [...page];
    const check = async () => {
      for (let file = left.pop(); file; file = left.pop()) {
        const body = await at.files.stream(file.ownerId, file.id);
        if (!body) {
          // In a table, it is the workspace's; else only its Job's until a row of it is written.
          const [mine] = file.tableId || !file.jobId ? [] : await privateTo(file.jobId);
          refuse(mine ? "export.fileLostPrivate" : "export.fileLost", mine ? { person: mine.person } : { file: file.name });
        }
        await body.cancel();
      }
    };
    await Promise.all(Array.from({ length: 16 }, check));
  }
}
