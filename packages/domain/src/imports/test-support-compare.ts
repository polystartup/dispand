import { createHash } from "node:crypto";
import { type MemoryArchive, memoryArchive } from "../archive/entries.ts";
import { GONE, isObject, type Kind, KINDS, kindOf } from "../archive/format.ts";
import { readModel } from "../archive/test-fixture.ts";
import { all } from "../archive/test-support.ts";
import { writeArchive } from "../archive/write.ts";
import { withWorkspace } from "../exports/workspace.ts";
import type { Owner } from "./test-support.ts";

/** JSON as what it says: the database keeps no order of its keys. */
function parsed(text: string): unknown {
  try {
    return { json: JSON.parse(text) as unknown };
  } catch {
    return { text: ` ${text}` };
  }
}
type Item = { id: string } & Record<string, unknown>;
export type Contents = Partial<Record<Kind, Item[]>>;
/** A page asks only who was here as it loaded: its ask of someone who wasn't isn't given back (workspace-archive.md, given back). Its teams are. */
export function unasked(contents: Contents) {
  for (const page of contents.pages ?? [])
    for (const a of (page.approvals ?? []) as { powers: { askApproval?: { to?: string[] } } }[]) delete a.powers.askApproval?.to;
}

/** Everything an archive holds, but the bytes of its files, which their records have the digest of. */
export async function contentsOf(archive: MemoryArchive): Promise<Contents> {
  const model = await readModel(archive);
  const found: Contents = {};
  for (const kind of KINDS)
    if (kind === "files") {
      found.files = [];
      for (const { bytes, ...file } of await all(model.files)) {
        const digest = createHash("sha256")
          .update(Buffer.concat(await all(bytes)))
          .digest("hex");
        found.files.push({ ...file, digest });
      }
    } else if (kind !== "texts") found[kind] = (await all(model[kind] as AsyncIterable<Item>)).map((item) => structuredClone(item));
  return found;
}

/**
 * Each kind's records as texts that say the same of the same thing, whatever its id is and wherever it comes in the file: an id is replaced by
 * what it names, again and again, until every thing says all it leads to. Lists of ids have no order.
 */
export function said(contents: Contents, rounds = 6): Partial<Record<Kind, string[]>> {
  const items = Object.entries(contents).flatMap(([kind, list]) => list.map((item) => ({ kind: kind as Kind, item })));
  let names = new Map(items.map(({ kind, item }) => [item.id, kind as string]));
  const id = (text: string) => (GONE.test(text) ? "gone" : kindOf(text) ? names.get(text) : undefined);
  const say = (value: unknown): unknown => {
    if (typeof value === "string" && /^[{[]/.test(value) && !value.startsWith("{{")) return say(parsed(value));
    if (typeof value === "string") return id(value) ?? value.replaceAll(/\{\{dispand:(\w+)\}\}/g, (mark, of: string) => `{{${names.get(of) ?? mark}}}`);
    if (Array.isArray(value)) {
      const list = value.map(say);
      return value.length > 0 && value.every((v) => typeof v === "string" && id(v)) ? list.toSorted() : list;
    }
    if (!isObject(value)) return value;
    return Object.fromEntries(
      Object.entries(value)
        .map(([key, v]) => [id(key) ?? key, say(v)] as const)
        .toSorted(([a], [b]) => (a < b ? -1 : 1)),
    );
  };
  const texts = () => items.map(({ kind, item }) => ({ kind, id: item.id, text: JSON.stringify({ ...(say(item) as object), id: "" }) }));
  for (let round = 0; round < rounds; round++)
    names = new Map(texts().map(({ kind, id: of, text }) => [of, `${kind}:${createHash("sha256").update(text).digest("hex").slice(0, 12)}`]));
  const found: Partial<Record<Kind, string[]>> = {};
  for (const { kind, text } of texts()) (found[kind] ??= []).push(text);
  for (const list of Object.values(found)) list.sort();
  return found;
}

/** The address of the fixture's install. */
export const ADDRESS = "https://dispand.example.com";

/** The workspace's own export. */
export async function exported(at: Owner) {
  const archive = memoryArchive();
  const { db, authDb, files, secrets, auth, workspaceId, organizationId, ownerId } = at;
  await withWorkspace({ db, authDb, files, secrets, auth, workspaceId, organizationId, ownerId, address: ADDRESS }, (model) =>
    writeArchive(archive, { ...model, purpose: "backup" }, "test"),
  );
  return archive;
}

/** Whether an exported question is an open notice of an import. */
const toldOf = (q: Record<string, unknown>) => q.status === "pending" && (q.payload as { notice?: string }).notice === "imported";
/** What an import changes by design, taken out of both sides. */
function alike(contents: Contents): Contents {
  const of = <K extends Kind>(kind: K) => (contents[kind] ?? []) as Record<string, unknown>[];
  const owner = of("people").find((p) => p.organizationRole === "owner")!;
  // Whoever loads it keeps their own profile and their own sign-in.
  Object.assign(owner, {
    name: "",
    email: "",
    description: "",
    emailVerified: true,
    image: null,
    language: null,
    lastHere: true,
    createdAt: "",
    updatedAt: "",
  });
  contents.accounts = contents.accounts?.filter((a) => a.personId !== owner.id);
  // An access token never travels: each is named to make again, and none is there after a load.
  for (const p of of("people")) p.tokens = [];
  // A file enrolls no subscription: each waits for its person to enroll it again here.
  for (const e of of("enrollments")) Object.assign(e, { enrolledAs: "", signInNeeded: true });
  for (const i of of("invitations")) i.expiresAt = "";
  // A call whose outcome nobody knew is declined by nobody as it loads (`imports/write.ts`).
  for (const e of of("toolEffects"))
    if (e.state === "uncertain" || (e.state === "declined" && e.settledBy === "nobody"))
      Object.assign(e, { state: "declined", settledBy: "nobody", settledAt: "" });
  // The first node of a trigger's Job has the id its trigger has in the database: said by what it names.
  const nodes = new Map<unknown, unknown>();
  for (const { def, triggerId } of of("jobs") as { def: { trigger: { field: { id: unknown } }; edges: { from: unknown }[] } | null; triggerId: unknown }[]) {
    if (!def || !triggerId) continue;
    nodes.set(def.trigger.field.id, triggerId);
    for (const e of def.edges) if (e.from === def.trigger.field.id) e.from = triggerId;
    def.trigger.field.id = triggerId;
  }
  for (const s of of("steps")) s.nodeId = nodes.get(s.nodeId) ?? s.nodeId;
  // Each install has its own platform skill.
  for (const s of of("skills")) if (s.builtIn) s.description = "";
  for (const a of of("audit") as { action: string | { earlier: string }; details: object }[])
    if (typeof a.action !== "string") Object.assign(a, { details: { ...a.details, action: a.action.earlier }, action: "audit.earlier" });
  contents.audit = contents.audit?.filter((a) => !["workspace.imported", "workspace.invited"].includes(a.action as string));
  // An access token issued in a browser's session died with it; a refresh token outlives it.
  contents.accessTokens = contents.accessTokens?.filter((t) => !t.inSession && t.connectionId !== null);
  for (const t of of("refreshTokens")) t.inSession = false;
  // Its members are told of each import, by a notice that hangs on the workspace's spending of no period.
  contents.questions = contents.questions?.filter((q) => !toldOf(q));
  contents.spending = contents.spending?.filter((s) => s.scope !== "workspace" || s.period !== null);
  return contents;
}

/** Every thing of one side the other hasn't, by its kind. `also`: takes out of both sides what else differs by design. */
export async function differences(first: MemoryArchive, second: MemoryArchive, also: (contents: Contents) => void = () => {}) {
  const [before, after] = await Promise.all(
    [first, second].map(async (archive) => {
      const contents = alike(await contentsOf(archive));
      also(contents);
      return said(contents);
    }),
  );
  // A file of a skill and of its plugin is one in the archive, and one of each in the database.
  for (const side of [before!, after!]) side.files = [...new Set(side.files)];
  const found: Partial<Record<Kind, { lost: string[]; made: string[] }>> = {};
  for (const kind of Object.keys({ ...before, ...after }) as Kind[]) {
    const [x, y] = [before![kind] ?? [], after![kind] ?? []];
    if (x.join("\n") !== y.join("\n")) found[kind] = { lost: x.filter((t) => !y.includes(t)), made: y.filter((t) => !x.includes(t)) };
  }
  return found;
}
