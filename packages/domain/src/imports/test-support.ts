import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import { getTableName, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { onTestFinished } from "vitest";
import { PLUGIN_MANIFESTS } from "@dispand/runner-protocol";
import { contentDigest } from "@dispand/runner-protocol/digest";
import type { MemoryArchive } from "../archive/entries.ts";
import { sealArchive } from "../archive/envelope.ts";
import { BYTES, FILES, history, type History, setup, type Setup, withHistory } from "../archive/test-fixture.ts";
import { all, each } from "../archive/test-support.ts";
import * as db from "../db/schema.ts";
import { localFiles } from "../data/file-store.ts";
import { readEntry } from "../plugins/marketplace-procedures.ts";
import { fixtureRepo, skillMd } from "../plugins/test-support.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, secondWorkspace } from "../runners/test-support.ts";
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

/**
 * The fixture as a workspace has it: its plugin in a repository, and each file either a skill's or one a person sent.
 * `more`: other files of the plugin, by their path in it.
 */
export async function fixture(change: (given: Setup & History) => void = () => {}, more: Record<string, string> = {}) {
  const repo = fixtureRepo({
    "plugins/greeter/.claude-plugin/plugin.json": JSON.stringify({ name: "greeter", version: "1.2.0" }),
    "plugins/greeter/skills/greet/SKILL.md": skillMd("greet"),
    ...Object.fromEntries(Object.entries(more).map(([path, content]) => [`plugins/greeter/${path}`, content])),
  });
  onTestFinished(repo.remove);
  const given = { ...setup(), ...history() };
  const [greeter, site] = given.plugins;
  if (greeter?.source !== "git" || site?.source !== "site") throw new Error("the fixture's plugins changed");
  const root = "plugins/greeter";
  // Its templates as the repository gives them (none): a load reads them there again.
  Object.assign(greeter, { url: repo.url, sha: repo.sha, root, templates: [] });
  const source = { type: "git" as const, url: repo.url, path: root };
  const { nativeFiles } = await readEntry({ url: repo.url, kind: "marketplace" }, { name: "greeter", source }, true, repo.sha);
  greeter.native = {
    sha: repo.sha,
    digest: contentDigest(nativeFiles!),
    scanDigest: greeter.contentDigest,
    url: repo.url,
    root,
    files: [],
    manifests: PLUGIN_MANIFESTS,
  };
  site.files = given.skills[0]!.upstream;
  const sent = { ...FILES[0]!, id: "a4", bytes: each([BYTES]) };
  given.changes[0]!.after.f3 = ["a4"];
  for (const { shown } of given.messages) if (shown?.kind === "record") for (const f of shown.fields) if (f.type === "attachment") f.fileIds = ["a4"];
  // Someone in the workspace, whose sign-in, limits and settings an export has.
  Object.assign(given.people[1]!, { role: "member", organizationRole: "member", archived: null });
  // Whose Job made it says which agent did.
  given.changes[1]!.agentId = "ag1";
  // And who signs in with a password of their own.
  given.accounts.push({ ...given.accounts[0]!, id: "ac3", personId: "p2" });
  change(given);
  const photo = { id: "a3", ownerId: "p2", jobId: "j1", name: "photo.png", mediaType: "image/png" as const, size: 13 };
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 1]);
  const files = [{ ...FILES[0]!, ownerId: null }, FILES[1]!, { ...photo, bytes: each([png]) }, sent];
  return withHistory({ ...given, files } as never);
}

export const load = async (at: Owner, archive: MemoryArchive) => {
  await confirmed(at);
  await upload(at, await sealed(archive));
  return accepted(await run({ ...at, gitFileUrls: true } as Owner));
};

export const PRIVATE = "only-bob-may-read-this";
/** What Bob keeps to himself, marked: a chat, with a Job it consulted, a memory and a page. */
export function marked(given: Setup & History) {
  for (const m of given.messages) if (m.jobId === "j1" || m.jobId === "j3") m.text = `${PRIVATE} ${typeof m.text === "string" ? m.text : ""}`;
  given.privateMemories[0]!.body = PRIVATE;
  given.revisions = given.revisions.map((r) => (r.memoryId === "pm1" ? { ...r, body: PRIVATE } : r));
  given.ownPages[0]!.title = PRIVATE;
}
/** An install whose organization has another workspace. */
export async function withOthers(): Promise<Owner> {
  const at = await setUp();
  await secondWorkspace(at);
  return at;
}
