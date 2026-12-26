import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import { getTableName, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { onTestFinished } from "vitest";
import type { MemoryArchive } from "../archive/entries.ts";
import { sealArchive } from "../archive/envelope.ts";
import { all } from "../archive/test-support.ts";
import * as db from "../db/schema.ts";
import { localFiles } from "../data/file-store.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";
import type { ImportReview } from "./review.ts";
import { MAX_PART_BYTES } from "./staged.ts";

export const PASSPHRASE = "a passphrase of the owner's";
export type Owner = Awaited<ReturnType<typeof setUp>>;

export async function folder(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `${name}-`));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
/** The requests of someone signed in, naming an organization and its workspace. */
export const naming = (headers: Headers, { organizationId, workspaceId }: { organizationId: string; workspaceId: string }) =>
  new Headers({ cookie: headers.get("cookie")!, [ORGANIZATION_HEADER]: organizationId, [WORKSPACE_HEADER]: workspaceId });

/** An install with an empty workspace, for its owner. `filesDir`: where its store is. */
export async function setUp() {
  const owner = await ownerContext();
  const filesDir = await folder("import-files");
  return { ...owner, headers: naming(owner.headers, owner), exportsDir: await folder("import-spool"), files: localFiles(filesDir), filesDir };
}

/** An archive held in memory as one encrypted file. */
export async function sealed(archive: MemoryArchive, lock: Parameters<typeof sealArchive>[0] = { passphrase: PASSPHRASE }): Promise<Buffer> {
  const dir = await folder("import-seal");
  return Buffer.concat(
    await all(
      sealArchive(lock, dir, async (out) => {
        for (const [name, bytes] of archive.bytes) await out.add(name, bytes);
      }),
    ),
  );
}
export const confirmed = (at: Owner) => call(router.organization.confirm, { password: "correct horse battery" }, { context: at });
export const send = (at: Owner, offset: number, bytes: Uint8Array) =>
  call(router.organization.importPart, { workspaceId: at.workspaceId, offset, part: new File([new Uint8Array(bytes)], "part") }, { context: at });
export async function upload(at: Owner, bytes: Uint8Array) {
  for (let offset = 0; offset < bytes.length; offset += MAX_PART_BYTES) await send(at, offset, bytes.subarray(offset, offset + MAX_PART_BYTES));
}
export async function review(at: Owner, passphrase = PASSPHRASE): Promise<ImportReview> {
  const [answer] = await all(await call(router.organization.importReview, { workspaceId: at.workspaceId, passphrase }, { context: at }));
  return answer!;
}
export async function run(at: Owner, passphrase = PASSPHRASE) {
  const [answer] = await all(await call(router.organization.importRun, { workspaceId: at.workspaceId, passphrase }, { context: at }));
  return answer!;
}
export function accepted<T extends { ok: boolean }>(found: T): Extract<T, { ok: true }> {
  if (!found.ok) throw new Error(JSON.stringify(found));
  return found as Extract<T, { ok: true }>;
}

/** Every row of the database but the session's own, as one text for each table. */
export async function everything(at: Pick<Owner, "db">): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const table of Object.values(db)) {
    if (!is(table, PgTable) || ["session", "verification"].includes(getTableName(table))) continue;
    const { rows } = (await at.db.execute(sql`select coalesce(md5(string_agg(t::text, '|' order by t::text)), '') as held from ${table} t`)) as unknown as {
      rows: { held: string }[];
    };
    found[getTableName(table)] = rows[0]!.held;
  }
  return found;
}
