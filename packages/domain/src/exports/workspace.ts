import { sql } from "drizzle-orm";
import type { FileStore } from "../data/file-store.ts";
import type { Db } from "../db/client.ts";
import { inSnapshot } from "../db/client.ts";
import { isSharedBySeveral } from "../db/scope.ts";
import { refuse } from "../archive/format.ts";
import type { Model } from "../archive/write.ts";
import type { SecretBox } from "../secrets.ts";
import { historyOf, numberHistory } from "./history.ts";
import { installOf, numberInstall } from "./install.ts";
import { Names } from "./names.ts";
import type { Source } from "./scope.ts";
import { attachmentsOf, numberSetup, setupOf } from "./setup.ts";

/** Where a workspace is read from. `authDb`: Better Auth's tables, `db` itself or another login. */
export type Exported = { db: Db; authDb: Db; files: FileStore; secrets: SecretBox; workspaceId: string; organizationId: string; address: string };

/** Gives `work` the workspace as the archive's writer takes it, all of it as it is at one moment, for as long as `work` lasts. */
export function withWorkspace<T>(from: Exported, work: (model: Model, names: Names) => Promise<T>): Promise<T> {
  const { db, authDb, address, ...at } = from;
  const givesPushKeys = !isSharedBySeveral(db);
  return db.transaction(
    async (tx) => {
      // Its numbers' table is made while it may write; from then on it writes to that one alone.
      const names = await Names.in(tx);
      await tx.execute(sql`set transaction read only`);
      const read = async (source: Source) => work(await modelOf(source, names, address), names);
      const source = { ...at, tx, givesPushKeys };
      return authDb === db ? read({ ...source, authTx: tx }) : inSnapshot(authDb, (authTx) => read({ ...source, authTx }));
    },
    { isolationLevel: "repeatable read" },
  );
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
