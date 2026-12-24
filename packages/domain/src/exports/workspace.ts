import type { FileStore } from "../data/file-store.ts";
import type { Db } from "../db/client.ts";
import { inSnapshot } from "../db/client.ts";
import { refuse } from "../archive/format.ts";
import type { Model } from "../archive/write.ts";
import type { SecretBox } from "../secrets.ts";
import { historyOf, numberHistory } from "./history.ts";
import { installOf, numberInstall } from "./install.ts";
import { Names } from "./names.ts";
import type { Source } from "./scope.ts";
import { numberSetup, setupOf } from "./setup.ts";

/** Where a workspace is read from. `authDb`: Better Auth's tables, `db` itself or another login. */
export type Exported = { db: Db; authDb: Db; files: FileStore; secrets: SecretBox; workspaceId: string; organizationId: string; address: string };

/** Gives `work` the workspace as the archive's writer takes it, all of it as it is at one moment, for as long as `work` lasts. */
export function withWorkspace<T>(from: Exported, work: (model: Model, names: Names) => Promise<T>): Promise<T> {
  const { db, authDb, address, ...at } = from;
  return inSnapshot(db, (tx) => {
    const read = async (source: Source) => {
      const { model, names } = await modelOf(source, address);
      return work(model, names);
    };
    return authDb === db ? read({ ...at, tx, authTx: tx }) : inSnapshot(authDb, (authTx) => read({ ...at, tx, authTx }));
  });
}

async function modelOf(at: Source, address: string): Promise<{ model: Model; names: Names }> {
  const names = new Names();
  // Everything is numbered before anything names it.
  const held = await numberSetup(at, names);
  await numberHistory(at, names);
  const installed = await numberInstall(at, names);
  await checkStored(at, held.attachments);
  const model: Model = { ...historyOf(at, held, names), ...installOf(at, installed, names), ...(await setupOf(at, held, names)), address };
  return { model, names };
}

/** Refuses a file the store has lost, by its name, before anything is written: its bytes are read last. */
async function checkStored(at: Source, files: { ownerId: string; id: string; name: string }[]): Promise<void> {
  const left = [...files];
  const check = async () => {
    for (let file = left.pop(); file; file = left.pop()) {
      const body = await at.files.stream(file.ownerId, file.id);
      if (!body) refuse("export.fileLost", { file: file.name });
      await body.cancel();
    }
  };
  await Promise.all(Array.from({ length: 16 }, check));
}
