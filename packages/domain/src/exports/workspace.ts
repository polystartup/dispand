import type { FileStore } from "../data/file-store.ts";
import { eq } from "drizzle-orm";
import { type Db, hasOneConnection, inSnapshot, type Tx } from "../db/client.ts";
import { workspaces } from "../db/schema.ts";
import { isSharedBySeveral } from "../db/scope.ts";
import { refuse } from "../archive/format.ts";
import type { Model } from "../archive/write.ts";
import type { Auth } from "../auth.ts";
import type { SecretBox } from "../secrets.ts";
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

/** Gives `work` the workspace as the archive's writer takes it, all of it as it is at one moment, for as long as `work` lasts. */
export function withWorkspace<T>(from: Exported, work: (model: Model, names: Names, source: Source) => Promise<T>): Promise<T> {
  const { db, authDb, address, files, secrets, auth, workspaceId, organizationId, ownerId } = from;
  const givesPushKeys = !isSharedBySeveral(db);
  return underHold(from, (begun) =>
    inSnapshot(db, async (tx) => {
      await begun(tx);
      const names = new Names();
      const read = async (source: Source) => work(await modelOf(source, names, address), names, source);
      const authKey = (await auth.$context).secretConfig;
      const source = { files, secrets, authKey, workspaceId, organizationId, ownerId, tx, givesPushKeys };
      return authDb === db ? read({ ...source, authTx: tx }) : inSnapshot(authDb, (authTx) => read({ ...source, authTx }));
    }),
  );
}

/**
 * Runs `read`, whose transaction calls `begun` first: that takes its snapshot. To move, the workspace's row stays locked until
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
  const held = await numberSetup(at, names);
  await numberHistory(at, names);
  const installed = await numberInstall(at, names);
  await checkStored(at);
  const { leftOut, ...setup } = await setupOf(at, held, names);
  return { ...historyOf(at, held, names), ...installOf(at, installed, names), ...setup, leftOut: [...leftOut, ...installed.leftOut], address };
}

/** Refuses a file the store has lost, by its name, before anything is written: its bytes are read last. */
async function checkStored(at: Source): Promise<void> {
  for await (const page of attachmentsOf(at)) {
    const left = [...page];
    const check = async () => {
      for (let file = left.pop(); file; file = left.pop()) {
        const body = await at.files.stream(file.ownerId, file.id);
        if (!body) refuse("export.fileLost", { file: file.name });
        await body.cancel();
      }
    };
    await Promise.all(Array.from({ length: 16 }, check));
  }
}
