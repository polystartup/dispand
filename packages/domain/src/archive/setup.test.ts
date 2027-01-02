// @module-tag long-running
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { expect, onTestFinished, test } from "vitest";
import { z } from "zod";
import { MAX_CONSULTS } from "../agents/consults.ts";
import { GITHUB_FILE_WRITES } from "../git/floors.ts";
import { MAX_JSON_BYTES } from "../plugins/fs.ts";
import { type EntryManifest, MAX_MARKETPLACE_BYTES } from "../plugins/marketplace.ts";
import { readPlugin } from "../plugins/read-plugin.ts";
import { MAX_REQUIRED_TOOLS, rebaseFiles } from "../skills/procedures.ts";
import { CELL_LIMITS } from "../data/fields.ts";
import { TRIGGER_KINDS } from "../db/schema.ts";
import { MAX_PAGES } from "../pages/procedures.ts";
import { english, type Message, SayError } from "../messages/index.ts";
import { MAX_ACTIONS } from "../tools/inbound.ts";
import { MAX_ITEM_BYTES } from "../tools/poll.ts";
import { splitSecretUrl } from "../tools/store.ts";
import { upgraded } from "./upgrades.ts";
import { MAX_POLL_ARGUMENTS } from "../triggers/model.ts";
import { MAX_WEBHOOK_BODY_BYTES } from "../triggers/webhooks.ts";
import { type MemoryArchive, memoryArchive } from "./entries.ts";
import {
  type ArchiveModel,
  ID,
  GONE,
  LATER_KINDS,
  isHistory,
  type Kind,
  FORMAT,
  kindOf,
  KINDS,
  MAX_INLINE,
  MAX_LINE_BYTES,
  MAX_RECORD_CHARACTERS,
  MAX_RECORD_VALUES,
  recordsEntry,
  SETUP_KINDS,
  type SetupKind,
} from "./format.ts";
import { LATER } from "./history.ts";
import { DISTINCT, IDS, inCode } from "./ids.ts";
import { LONG } from "./long.ts";
import { joined, partsOf } from "./parts.ts";
import { readArchive } from "./read.ts";
import type { Repair } from "./repairs.ts";
import { DATA as DATA_RECORDS, SETUP, type SetupRecord } from "./setup.ts";
import {
  DATA,
  FILES,
  forged,
  history,
  type Forged,
  HASH,
  MARK,
  past,
  person,
  put,
  readBack,
  readHistory,
  refusal,
  ROWS,
  setup,
  type Setup,
  T,
  withHistory,
  written,
} from "./test-fixture.ts";
import { all, decode, each, editManifest, encode, forge, forgeRecord, manifestOf, onLine, problems } from "./test-support.ts";
import { writeArchive } from "./write.ts";

test("a workspace's setup reads back as written, every kind and form of it", async () => {
  const model = setup();
  for (const kind of SETUP_KINDS) expect(model[kind].length, kind).toBeGreaterThan(0);
  // Each form of the kinds that have several.
  expect(new Set(model.triggers.map((t) => (t.config.kind === "job" ? "primitive" : t.config.kind)))).toEqual(new Set(TRIGGER_KINDS));
  for (const [kind, key] of [
    ["harnesses", "kind"],
    ["plugins", "source"],
    ["tools", "kind"],
    ["secrets", "field"],
  ] as const) {
    const { out } = SETUP[kind].def as unknown as { out: z.ZodDiscriminatedUnion };
    const forms = out.options.flatMap((o) => [...o._zod.propValues![key]!]);
    expect(new Set(model[kind].map((r) => (r as unknown as Record<string, string>)[key])), kind).toEqual(new Set(forms));
  }
  expect(await readBack(await written())).toEqual(model);
});

test("a GitHub tool of a format-1 archive comes with its file writes and its server's merge off, as one installed now", async () => {
  const tools = setup().tools.map((t) => (t.id === "tl1" ? { ...t, catalog: "github" } : t));
  const older = await written({ tools });
  editManifest(older, (m) => Object.assign(m, { format: 1 }));
  const back = (await readBack(older)).tools;
  expect(back.find((t) => t.id === "tl1")!.disabled).toEqual(["send", ...GITHUB_FILE_WRITES, "merge_pull_request"]);
  expect(back.filter((t) => t.id !== "tl1")).toEqual(tools.filter((t) => t.id !== "tl1"));
  // Of this format, the tool's switches load as they were saved: file writes a manager turned back on stay on.
  expect((await readBack(await written({ tools }))).tools.find((t) => t.id === "tl1")!.disabled).toEqual(["send"]);
});

test("a page of a format-3 archive has who opens it as it was: a built one the workspace's with no owner, a person's own theirs alone", async () => {
  const older = await withHistory();
  editManifest(older, (m) => Object.assign(m, { format: 3 }));
  forgeRecord(older, "pages", "pg1", (p) => (delete p.ownerId, delete p.access));
  forgeRecord(older, "ownPages", "op1", (p) => delete p.access);
  expect((await readBack(older)).pages[0]).toMatchObject({ id: "pg1", ownerId: null, access: "workspace" });
  expect((await readHistory(older)).ownPages).toEqual([{ id: "op1", ownerId: "p2", access: "private", title: "Mine", createdAt: T(3) }]); // A record in parts takes them on its last part alone, which the parts' joiner takes once.
  expect(upgraded("pages", { id: "pg1", more: true, approvals: [] }, 3)).toEqual({ id: "pg1", more: true, approvals: [] });
  expect(upgraded("ownPages", { id: "op1", title: "Mine" }, 3)).toEqual({ id: "op1", title: "Mine", access: "private" });
});

test("a workflow of a format-5 archive, a deleted one too, comes the workspace's, as every one was", () => {
  expect(upgraded("workflows", { id: "w1" }, 5)).toEqual({ id: "w1", access: "workspace" });
  expect(upgraded("deletedWorkflows", { id: "dw1" }, 5)).toEqual({ id: "dw1", access: "workspace" });
  expect(upgraded("workflows", { id: "w1", more: true }, 5)).toEqual({ id: "w1", more: true });
});

test("a skill says who opens it: one of a format-7 archive is the workspace's, and only a skill of no plugin may be private", async () => {
  const older = await written();
  editManifest(older, (m) => Object.assign(m, { format: 7 }));
  forgeRecord(older, "skills", "sk1", (s) => delete s.access);
  expect((await readBack(older)).skills.map((s) => s.access)).toEqual(["workspace", "workspace"]);
  const skills = setup().skills.map((s) => (s.id === "sk1" ? { ...s, pluginId: null, upstream: [], access: "private" as const } : s));
  expect((await readBack(await written({ skills }))).skills[0]).toMatchObject({ id: "sk1", ownerId: "p1", access: "private" });
  const plugin = await written();
  forgeRecord(plugin, "skills", "sk1", (s) => (s.access = "private"));
  expect(await problems(plugin)).not.toEqual([]);
});

test("pages of widgets whose owners are gone count for nobody: more than one person may have", async () => {
  const ownPages = Array.from({ length: MAX_PAGES + 1 }, (_, i) => ({
    id: `op${i + 1}`,
    ownerId: null,
    access: "workspace" as const,
    title: `P${i}`,
    createdAt: T(3),
  }));
  expect((await readHistory(await withHistory({ ownPages }))).ownPages).toHaveLength(MAX_PAGES + 1);
});

test("a tool keeps every action switched off or allowed to poll, past as many as a server may list", async () => {
  const names = Array.from({ length: MAX_ACTIONS + 50 }, (_, i) => `gone_${i}`);
  const tools = setup().tools.map((t) => (t.id === "tl1" ? { ...t, disabled: names, pollable: names } : t));
  const tool = (await readBack(await written({ tools }))).tools.find((t) => t.id === "tl1")!;
  expect(tool.disabled).toEqual(names);
  expect(tool.pollable).toEqual(names);
});

test("each trigger keeps its times: what was on, where a poll was and what still waits", async () => {
  const { triggers, items, changes, workflows } = await readBack(await written());
  const timing = ({ enabled, nextFireAt, lastCheckedAt, pollCursor, createdAt }: SetupRecord<"triggers">) => [
    enabled,
    nextFireAt,
    lastCheckedAt,
    pollCursor,
    createdAt,
  ];
  expect(triggers.map(timing)).toEqual([
    [true, null, null, null, T(1)],
    [true, T(9), T(2), null, T(1)],
    [true, null, null, null, T(1)],
    [false, null, null, null, T(1)],
    [true, T(9), T(3), { lastPoll: T(3), startedAt: T(4), nextPage: "page-2", cutShort: 1, tokenLost: 0 }, T(1)],
    [true, null, null, null, T(1)],
    [false, null, null, null, T(1)],
  ]);
  expect(items.filter((i) => i.status === "deferred").map((i) => i.key)).toEqual(["m-3", "key:42"]);
  expect(changes.map((c) => [c.matched, c.waitingTriggerIds])).toEqual([
    [false, []],
    [true, ["tr3"]],
  ]);
  expect(workflows[1]!.schedule).toMatchObject({ enabled: true, nextFireAt: T(9), lastCheckedAt: T(2) });
});

test("an archive with none of the setup's entries reads as a workspace without one; a kind's count and entry go together", async () => {
  const before = await written();
  for (const kind of [...SETUP_KINDS, ...LATER_KINDS]) before.bytes.delete(recordsEntry(kind));
  // Nobody is left to own anything.
  for (const kind of ["tables", "fields", "rows", "files"] as const)
    forge(before, recordsEntry(kind), (text) => text.replaceAll(/"ownerId":"p\d"/g, '"ownerId":null'));
  editManifest(before, (m) => {
    m.entries = m.entries.filter((e) => before.bytes.has(e.name));
    for (const kind of [...SETUP_KINDS, ...LATER_KINDS]) delete m.counts[kind];
  });
  expect(manifestOf(before).format).toBe(FORMAT);
  expect(await readBack(before)).toEqual(Object.fromEntries(SETUP_KINDS.map((kind) => [kind, []])));
  expect(await readHistory(before)).toEqual(Object.fromEntries(LATER_KINDS.map((kind) => [kind, []])));
  const uncounted = await written();
  editManifest(uncounted, (m) => delete m.counts.agents);
  expect(await problems(uncounted)).toEqual([{ key: "archive.count", values: { entry: "workspace/agents.jsonl", listed: 0 } }]);
  const gone = await written();
  gone.bytes.delete("workspace/agents.jsonl");
  editManifest(gone, (m) => (m.entries = m.entries.filter((e) => e.name !== "workspace/agents.jsonl")));
  expect(await problems(gone)).toEqual([{ key: "archive.missing", values: { entry: "workspace/agents.jsonl" } }]);
});

const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);
/** For each kind: a record, a place whose id then names nothing (none for a kind that names nothing), and a value over a limit. */
/** The setup kinds with no value under a limit (ids, words of the format's and times alone): the only ones without `over`. */
const UNLIMITED: SetupKind[] = ["grants"];
const HOSTILE: Record<SetupKind, { id: string; named?: [at: string, id: string, inMap?: string]; over?: [at: string, value: unknown, max: number] }> = {
  people: { id: "p1", over: ["email", "x".repeat(255), 254] },
  invitations: { id: "in1", named: ["inviterId", "p9"], over: ["email", "x".repeat(255), 254] },
  teams: { id: "tm1", named: ["memberIds.0", "p9", "memberIds[]"], over: ["name", "x".repeat(81), 80] },
  runners: { id: "rn1", named: ["ownerId", "p9"], over: ["name", "x".repeat(101), 100] },
  harnesses: { id: "h1", named: ["runnerId", "rn9"], over: ["maxWorking", 101, 100] },
  marketplaces: { id: "mk1", named: ["ownerId", "p9"], over: ["url", "x".repeat(2001), 2000] },
  plugins: { id: "pl1", named: ["marketplaceId", "mk9"], over: ["description", "x".repeat(1025), 1024] },
  pluginTables: { id: "pt1", named: ["pluginId", "pl9"], over: ["component", "x".repeat(201), 200] },
  tools: { id: "tl2", named: ["runnerId", "rn9"], over: ["actionsLeftOut", Array(201).fill("a"), 200] },
  skills: {
    id: "sk1",
    named: ["files.0.fileId", "a9", "files[].fileId"],
    over: ["requiredToolIds", ids("tl", MAX_REQUIRED_TOOLS + 1), MAX_REQUIRED_TOOLS],
  },
  agents: { id: "ag1", named: ["consults.0", "ag9", "consults[]"], over: ["consults", ids("ag", MAX_CONSULTS + 1), MAX_CONSULTS] },
  triggers: { id: "tr5", named: ["config.toolId", "tl9"], over: ["rateCap", 1001, 1000] },
  items: { id: "it2", named: ["triggerId", "tr9"], over: ["message", "x".repeat(4001), 4000] },
  changes: { id: "ch1", named: ["rowId", "r9"], over: ["changedFieldIds", ids("f", 201), 200] },
  takes: { id: "tk1", named: ["rowId", "r9"], over: ["version", 2 ** 53, Number.MAX_SAFE_INTEGER] },
  workflows: { id: "w1", named: ["def.steps.3.toolId", "tl9", "def.steps[].toolId"], over: ["def.edges", Array(201).fill({}), 200] },
  pages: {
    id: "pg1",
    named: ["approvals.0.powers.startAgents.0", "tr9", "approvals[].powers.startAgents[]"],
    over: ["approvals.0.code", "x".repeat(200_001), 200_000],
  },
  // Its values are ids and words of the format's: none has a limit (`UNLIMITED`).
  grants: { id: "gr1", named: ["subject.personId", "p9"] },
  memories: { id: "me3", named: ["agentId", "ag9"], over: ["body", "x".repeat(8001), 8000] },
  settings: { id: "st1", named: ["releaseNotesById", "p9"], over: ["checkpoint", 100_001, 100_000] },
  budgets: { id: "b3", named: ["triggerId", "tr9"], over: ["cents", 100_000_001, 100_000_000] },
  prices: { id: "pr1", named: ["harnessId", "h9"], over: ["rates.input", 1e12 + 1, 1e12] },
  decisions: { id: "d1", named: ["toolId", "tl9"], over: ["action", "x".repeat(201), 200] },
  secrets: { id: "s1", named: ["harnessId", "h9"], over: ["value", "x".repeat(4001), 4000] },
};

test("in each kind, an id that names nothing, a value over its limit and a key the format doesn't have are each their own problem", async () => {
  for (const kind of SETUP_KINDS) {
    const { id, named, over } = HOSTILE[kind];
    expect(over === undefined, kind).toBe(UNLIMITED.includes(kind));
    if (named)
      expect(await forged(kind, id, (r) => put(r, named[0], named[1])), kind).toContainEqual({
        key: "archive.noRecord",
        values: { record: id, at: named[2] ?? named[0], id: named[1] },
      });
    // A long text has a test of its own, below.
    else
      expect(
        Object.values(IDS[kind]).filter((to) => to !== "texts"),
        kind,
      ).toEqual([]);
    // Fields of a change that aren't there are left out, however many.
    if (over)
      expect(await forged(kind, id, (r) => put(r, over[0], over[1]), kind === "changes"), kind).toEqual([
        { key: "archive.limit", values: { record: id, at: over[0], max: over[2] } },
      ]);
    expect(await forged(kind, id, (r) => (r.somethingElse = 1)), kind).toEqual([{ key: "archive.unknownKey", values: { record: id, key: "somethingElse" } }]);
  }
});

test("an agent's keeping its own settings after a consult steers it never travels: a file that says so is refused, so a loaded agent keeps asking", async () => {
  expect(await forged("agents", "ag1", (r) => (r.keepsOwnSettings = true))).toEqual([
    { key: "archive.unknownKey", values: { record: "ag1", key: "keepsOwnSettings" } },
  ]);
});

test("an unknown key is refused at any depth, and an id of another kind isn't one", async () => {
  expect(await forged("workflows", "w1", (r) => put(r, "def.steps.4.inputs.0.rowId", "r1"))).toEqual([
    { key: "archive.unknownKey", values: { record: "w1", key: "rowId" } },
  ]);
  expect(await forged("agents", "ag1", (r) => put(r, "plugin.harnessId", "h1"))).toEqual([
    { key: "archive.unknownKey", values: { record: "ag1", key: "harnessId" } },
  ]);
  expect(await forged("agents", "ag1", (r) => (r.harnessId = "ag1"))).toEqual([{ key: "archive.record", values: { record: "ag1", at: "harnessId" } }]);
  expect(await forged("triggers", "tr1", (r) => put(r, "config.kind", "chat"))).toEqual([
    { key: "archive.record", values: { record: "tr1", at: "config.kind" } },
  ]);
});

test.each([...SETUP_KINDS, ...LATER_KINDS])("each id a record of %s holds is checked: every place of the map, set to one that isn't there", async (kind) => {
  const model = { ...setup(), ...history() };
  for (const at of Object.keys(IDS[kind])) {
    // A long text has a test of its own, below.
    if (IDS[kind][at] === "texts") continue;
    // The first record that holds an id there, and where in it.
    const places = (value: unknown, [step, ...rest]: string[], path: string[] = []): string[] => {
      if (step === undefined) return kindOf(value) ? [path.join(".")] : [];
      const list = step.endsWith("[]");
      const name = list ? step.slice(0, -2) : step;
      const next = (value as Record<string, unknown> | null | undefined)?.[name];
      if (list) return Array.isArray(next) ? next.flatMap((v, i) => places(v, rest, [...path, name, String(i)])) : [];
      return places(next, rest, [...path, name]);
    };
    const found = (model[kind] as { id: string }[]).map((r) => [r.id, places(r, at.split("."))[0]] as const).find(([, path]) => path !== undefined);
    if (!found) throw new Error(`the fixture holds no id at ${kind} ${at}`);
    const held = found[1]!.split(".").reduce((value, key) => (value as Record<string, unknown>)[key], model[kind].find((r) => r.id === found[0]) as unknown);
    const missing = (held as string).replace(/\d+$/, "99");
    const to = kindOf(missing);
    // An edit of a table leaves the ids of a field that is gone where they are.
    const mends = to === "fields" && (!isHistory(kind) || ["jobs", "versions", "widgets"].includes(kind));
    expect(await forged(kind, found[0], (r) => put(r, found[1]!, missing), mends), `${kind} ${at}`).toContainEqual(
      to === "tables"
        ? { key: "archive.noTable", values: { record: found[0], id: missing } }
        : { key: "archive.noRecord", values: { record: found[0], at, id: missing } },
    );
  }
});

test("each table, field, row and file keeps whose it is, a person of the archive or nobody", async () => {
  const read = await readArchive(await written());
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const { tables, fields, rows, files } = read.model;
  const owners = async (records: AsyncIterable<{ ownerId: string | null }>) => (await all(records)).map((r) => r.ownerId);
  expect([await owners(tables), await owners(fields), await owners(rows), await owners(files)]).toEqual([
    ["p1", null],
    ["p1", "p2", "p1", "p1"],
    ["p2"],
    ["p1", null],
  ]);
  for (const [kind, id] of [
    ["tables", "t2"],
    ["fields", "f4"],
    ["rows", "r1"],
    ["files", "a2"],
  ] as const) {
    const archive = await written();
    forgeRecord(archive, kind, id, (r) => (r.ownerId = "p9"));
    expect(await problems(archive)).toEqual([{ key: "archive.noRecord", values: { record: id, at: "ownerId", id: "p9" } }]);
    const model = { ...DATA, rows: each(ROWS), files: FILES, people: setup().people };
    const owned = <R extends { id: string }>(records: R[]) => records.map((r) => (r.id === id ? { ...r, ownerId: "p9" } : r));
    const over = { tables: owned(model.tables), fields: owned(model.fields), rows: each(owned(ROWS)), files: owned(FILES) };
    await expect(writeArchive(memoryArchive(), { ...model, ...over }, "dispand 0.1.0")).rejects.toMatchObject({
      say: { key: "archive.noRecord", values: { record: id, at: "ownerId", id: "p9" } },
    });
  }
});

test("a change's cells and a page's code name what is there", async () => {
  expect(await forged("changes", "ch1", (r) => put(r, "after.f2", "r9"), true)).toEqual([
    { key: "archive.noRow", values: { record: "ch1", field: "Parent", id: "r9" } },
  ]);
  expect(await forged("changes", "ch1", (r) => put(r, "after.f3", ["a9"]), true)).toEqual([
    { key: "archive.noFile", values: { record: "ch1", field: "Logo", id: "a9" } },
  ]);
  expect(await forged("changes", "ch2", (r) => put(r, "before.f4", "x"), true)).toEqual([{ key: "archive.noField", values: { record: "ch2", id: "f4" } }]);
  for (const id of ["t9", "f9", "r9", "zz1"])
    expect(await forged("pages", "pg1", (r) => put(r, "approvals.1.code", inCode(id)), true)).toEqual([
      { key: "archive.noRecord", values: { record: "pg1", at: "approvals[].code", id } },
    ]);
});

test("a plugin an entry of another repository defines is read again as it was, and its next update still merges what its owner changed", async () => {
  const read = await readArchive(await written());
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const git = (await all(read.model.plugins))[0] as Extract<SetupRecord<"plugins">, { source: "git" }>;
  // readPlugin takes a real root, as resolvePluginRoot gives it: on macOS the temp folder is behind a link.
  const root = await realpath(await mkdtemp(join(tmpdir(), "dispand-archive-entry-")));
  try {
    // The repository at the commit: nothing in it says which folder is a skill, or that there is a server.
    await mkdir(join(root, "greeting"));
    await writeFile(join(root, "greeting/SKILL.md"), "---\nname: greeting\ndescription: Greets\n---\nHi");
    const { skills, manifest } = { ...git.entry!, skills: ["./greeting"] };
    const contents = await readPlugin(root, {
      name: git.entryName,
      source: { type: "path", path: "." },
      skills,
      manifest: JSON.parse(manifest as string) as EntryManifest,
    });
    expect(contents.skills.map((s) => s.name)).toEqual(["greeting"]);
    expect(contents.mcpServers.map((s) => s.name)).toEqual(["crm"]);
  } finally {
    await rm(root, { recursive: true });
  }
  const bytes = new Map(await Promise.all((await all(read.model.files)).map(async (f) => [f.id, Buffer.concat(await all(f.bytes))] as const)));
  const { files, upstream } = (await all(read.model.skills))[0]!;
  const of = (list: typeof files) => list.map(({ path, fileId }) => ({ path, content: bytes.get(fileId)! }));
  const v2 = [{ path: "greet/SKILL.md", content: Buffer.from("v2") }, of(upstream)[1]!];
  // The file its owner left alone follows the plugin, the one they removed stays gone. Without the plugin's own copy, v1 would stay.
  expect(rebaseFiles(of(files), of(upstream), v2)).toEqual([v2[0]]);
  expect(rebaseFiles(of(files), [], v2)[0]).toEqual(of(files)[0]);
});

test("a secret names a record that has it, and the address it was kept for", async () => {
  const noSuch = (record: string, id: string, field: string) => [{ key: "archive.secretField", values: { record, id, field } }];
  // A CLI has no key, a runner's tool no header, a tool without a sign-in no tokens, a schedule no URL.
  expect(await forged("secrets", "s1", (r) => (r.harnessId = "h1"))).toEqual(noSuch("s1", "h1", "apiKey"));
  expect(await forged("secrets", "s3", (r) => (r.toolId = "tl2"))).toEqual(noSuch("s3", "tl2", "header"));
  expect(await forged("secrets", "s6", (r) => (r.toolId = "tl1"))).toEqual(noSuch("s6", "tl1", "oauth"));
  expect(await forged("secrets", "s8", (r) => (r.triggerId = "tr2"))).toEqual(noSuch("s8", "tr2", "webhookUrlHash"));
  expect(await forged("triggers", "tr6", (r) => (r.webhookSignature = null))).toEqual(noSuch("s7", "tr6", "signingSecret"));
  expect(await forged("secrets", "s1", (r) => (r.field = "password"))).toEqual([{ key: "archive.record", values: { record: "s1", at: "field" } }]);
  const elsewhere = (record: string, id: string) => [{ key: "archive.secretOrigin", values: { record, id } }];
  expect(await forged("secrets", "s3", (r) => (r.origin = "https://elsewhere.example.com"))).toEqual(elsewhere("s3", "tl1"));
  expect(await forged("secrets", "s5", (r) => put(r, "value.url", "https://elsewhere.example.com/mcp"))).toEqual(elsewhere("s5", "tl4"));
  // A model's is the address its harness shows, with a user name or a password: prompts and the key go to no other.
  for (const value of [
    `https://ada:${MARK}@elsewhere.example.com/v1`,
    `https://ada:${MARK}@models.example.com/v2`,
    `http://ada:${MARK}@models.example.com/v1`,
    "https://models.example.com.elsewhere.example.com/v1",
  ])
    expect(await forged("secrets", "s2", (r) => (r.value = value)), value).toEqual(elsewhere("s2", "h5"));
  expect(await forged("harnesses", "h5", (r) => (r.baseUrl = "https://elsewhere.example.com/v1"))).toEqual(elsewhere("s2", "h5"));
  for (const value of ["not a url", "file:///etc/passwd"])
    expect(await forged("secrets", "s2", (r) => (r.value = value)), value).toEqual([{ key: "archive.record", values: { record: "s2", at: "value" } }]);
});

test("tokens, codes and sessions have no place in an archive, and a secret none outside its entry", async () => {
  for (const [kind, id, keys] of [
    ["runners", "rn1", ["token", "tokenHash", "pairingCode"]],
    ["people", "p1", ["userId", "password", "session", "invitationToken"]],
    ["invitations", "in1", ["token", "tokenHash", "invited"]],
    ["harnesses", "h3", ["apiKey", "apiKeySealed"]],
    ["triggers", "tr6", ["webhookSecretHash", "webhookSigningSecretSealed"]],
    ["changes", "ch1", ["runId", "tokenHash"]],
  ] as const)
    for (const key of keys) expect(await forged(kind, id, (r) => (r[key] = "x"))).toEqual([{ key: "archive.unknownKey", values: { record: id, key } }]);
  for (const field of ["runnerToken", "pairingCode", "invitationToken", "jobToken", "session"])
    expect(await forged("secrets", "s1", (r) => (r.field = field))).toEqual([{ key: "archive.record", values: { record: "s1", at: "field" } }]);
  // A sign-in under way names a person, their conversation and this install's callback.
  expect(await forged("secrets", "s6", (r) => put(r, "value.pending", { state: "x", userId: "u" }))).toEqual([
    { key: "archive.unknownKey", values: { record: "s6", key: "pending" } },
  ]);
  // An address holding one is a secret itself: the writer puts its name in its place, as the product shows it.
  expect(await forged("tools", "tl4", (r) => (r.url = `https://search.example.com/mcp?key=${MARK}`), true)).toEqual([
    { key: "archive.record", values: { record: "tl4", at: "url" } },
  ]);
  expect(await forged("harnesses", "h5", (r) => (r.baseUrl = `https://ada:${MARK}@models.example.com`))).toEqual([
    { key: "archive.record", values: { record: "h5", at: "baseUrl" } },
  ]);
});

/** Every string of a value, by its path. */
function strings(value: unknown, path: string[] = []): string[][] {
  if (typeof value === "string") return [path];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, v]) => strings(v, [...path, key]));
}

test("no problem, and nothing the writer throws, holds a secret's value", async () => {
  const { secrets } = setup();
  expect(secrets.filter((s) => JSON.stringify(s).includes(MARK))).toHaveLength(10);
  const holds = (text: string) => text.includes(MARK) || text.includes(HASH);
  // Each value broken where it is, still holding the marker: too long, of another type, of a form its place doesn't take.
  const breaks = [(v: string) => `${v}${MARK}`.repeat(400), (v: string) => [v, MARK], (v: string) => ({ [v]: MARK }), (v: string) => `${v}\n\u0000${MARK}`];
  const tried = secrets.flatMap((secret) =>
    strings(secret)
      .filter(([key]) => key !== "id")
      .flatMap((path) =>
        breaks.map((make) => {
          const was = path.reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], secret) as string;
          return { id: secret.id, edit: (r: Forged) => (r.id === secret.id ? put(r, path.join("."), make(was)) : undefined) };
        }),
      ),
  );
  expect(tried.length).toBeGreaterThan(100);
  let refused = 0;
  for (const { id, edit } of tried) {
    const archive = await written();
    forgeRecord(archive, "secrets", id, edit);
    const read = await readArchive(archive);
    if (read.ok) continue;
    refused++;
    expect(holds(JSON.stringify(read.problems)), `${id}`).toBe(false);
    // The writer, given the same record.
    const broken = structuredClone(secrets).map((s) => (edit(s as unknown as Forged), s));
    const thrown = await written({ secrets: broken }).then(
      () => null,
      (err: Error) => err,
    );
    if (thrown) expect(holds(`${thrown.message} ${thrown.stack} ${JSON.stringify(thrown)}`), id).toBe(false);
  }
  expect(refused).toBeGreaterThan(50);
  // A line cut short, two secrets for one place, and a record that isn't there.
  const cut = await written();
  forge(cut, "secrets/secrets.jsonl", (text) => text.replaceAll('"}\n', "\n"));
  expect(holds(JSON.stringify(await problems(cut)))).toBe(false);
  expect(await repeated("secrets", { ...secrets[0]!, id: "s9" })).toEqual([{ key: "archive.oneOnly", values: { record: "s9", at: "field" } }]);
});

test("secrets are in their own entry and nowhere else", async () => {
  const archive = await written();
  const holding = [...archive.bytes].filter(([, bytes]) => decode(bytes).includes(MARK) || decode(bytes).includes(HASH.slice(0, 40) + HASH.slice(40)));
  // A plugin's content digest is as long as a hash.
  expect(holding.map(([name]) => name)).toEqual(["workspace/plugins.jsonl", "secrets/secrets.jsonl"]);
  expect(decode(archive.bytes.get("workspace/plugins.jsonl"))).not.toContain(MARK);
  expect(decode(archive.bytes.get("README.txt"))).toContain("secrets/secrets.jsonl");
});

/** `value` with properties no record has on every object of it, but in what someone else defines. */
function withExtras(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) return value.map((v) => withExtras(v));
  if (typeof value !== "object" || value === null || ["before", "after"].includes(key)) return value;
  return { ...Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withExtras(v, k)])), workspaceId: "ws_extra", tokenHash: "extra" };
}

test("properties a record doesn't have are never written, at any depth", async () => {
  const archive = await written(withExtras(setup()) as Setup);
  for (const [name, bytes] of archive.bytes) expect(decode(bytes), name).not.toMatch(/workspaceId|tokenHash|"extra"/);
  expect(await readBack(archive)).toEqual(setup());
});

const RECORDS: Record<Kind, z.core.$ZodType> = { ...DATA_RECORDS, ...SETUP, ...LATER };
/** Every place of a schema with the schema there, each form of a union included, the paths as the map writes them. */
function* placesOf(schema: z.core.$ZodType, path = ""): Generator<{ path: string; schema: z.core.$ZodType }> {
  if (schema instanceof z.core.$ZodPipe)
    return yield* placesOf(schema._zod.def.in instanceof z.core.$ZodTransform ? schema._zod.def.out : schema._zod.def.in, path);
  if (schema instanceof z.core.$ZodOptional || schema instanceof z.core.$ZodNullable || schema instanceof z.core.$ZodDefault)
    return yield* placesOf(schema._zod.def.innerType, path);
  yield { path, schema };
  if (schema instanceof z.core.$ZodUnion) for (const option of schema._zod.def.options) yield* placesOf(option, path);
  if (schema instanceof z.core.$ZodArray) yield* placesOf(schema._zod.def.element, `${path}[]`);
  if (schema instanceof z.core.$ZodObject)
    for (const [key, value] of Object.entries(schema._zod.def.shape)) yield* placesOf(value, path === "" ? key : `${path}.${key}`);
}
const patternsOf = (schema: z.core.$ZodType) => (schema._zod.def.checks ?? []).flatMap((c) => ("pattern" in c._zod.def ? [String(c._zod.def.pattern)] : []));

const OF_DEFINITION = ["trigger.field.id", "steps[].id", "steps[].loopId", "steps[].value.nodeId", "steps[].list.nodeId", "steps[].inputs[].source.nodeId"];
/** Places called an id that hold none of the archive's: a choice's and a step's, which are their record's own, and a session's for its turns and calls. */
const OWN_IDS = new Set([
  ...["workflows", "versions", "jobs"].flatMap((kind) =>
    [...OF_DEFINITION, "steps[].filters[].value.nodeId", "steps[].rowId.nodeId", "steps[].rowId", "steps[].at.nodeId"].map((at) => `${kind} def.${at}`),
  ),
  ...["steps nodeId", "steps turnId", "sessions turnId", "sessions pending.callId", "sessions approved.callId"],
  ...["sessions running.callId", "transcript callId", "transcript toolCalls[].callId", "messages toolCall.callId", "messages toolCall.turnId"],
  ...["messages shown.callId", "messages shown.turnId"],
  "fields choices[].id",
  "pluginTables definition.fields[].choices[].id",
  "secrets value.entered.client_id",
  // A provider's own names for itself and a person, and an app's document's.
  ...["accounts providerId", "accounts accountId", "clients discoveryId", "clients softwareId", "resources signingKeyId"],
]);
/** Places whose content no schema says: `checkCells` reads cells. JSON someone else defines is a text. */
const OPAQUE = ["changes after", "changes before", "rows cells"];

test("the id map has every place of every record schema that holds an archive id, and no other", () => {
  const found: Record<string, Record<string, Kind | Kind[]>> = {};
  const opaque = new Set<string>();
  for (const kind of KINDS) {
    found[kind] = {};
    for (const { path, schema } of placesOf(RECORDS[kind])) {
      const to = KINDS.find((k) => patternsOf(schema).includes(String(ID[k])));
      if (to && path !== "id") {
        const had = [found[kind][path] ?? []].flat().filter((k) => k !== to);
        found[kind][path] = had.length > 0 ? [...had, to] : to;
      }
      if (path === "id") expect(to, kind).toBe(kind);
      // An id that isn't declared as one of the archive's would escape the check.
      else if (
        /(^|[._])id$|Ids?(\[\])?$/i.test(path) &&
        !["array", "union", "object", "enum"].includes(schema._zod.def.type) &&
        !to &&
        !patternsOf(schema).includes(String(GONE))
      )
        expect(OWN_IDS, `${kind} ${path}`).toContain(`${kind} ${path}`);
      const { type } = schema._zod.def;
      if (type === "unknown" || type === "any" || type === "custom") opaque.add(`${kind} ${path}`);
      else expect(["object", "array", "union", "string", "number", "int", "boolean", "enum", "literal", "null"], `${kind} ${path}`).toContain(type);
    }
  }
  expect(found).toEqual(IDS);
  expect([...opaque].sort()).toEqual(OPAQUE);
  // The walk sees a new field, wherever it is.
  const grown = z.array(z.union([z.literal("all"), z.strictObject({ deep: z.strictObject({ newId: z.string().regex(ID.agents) }).nullable() })]));
  expect([...placesOf(grown, "x")].map((p) => p.path)).toContain("x[].deep.newId");
});

test("every list of every record has a maximum, which refuses a longer one before its items are read", () => {
  for (const kind of KINDS)
    for (const { path, schema } of placesOf(RECORDS[kind])) {
      if (!(schema instanceof z.core.$ZodArray)) continue;
      const max = (schema._zod.def.checks ?? []).map((c) => (c._zod.def as { maximum?: number }).maximum).find((m) => m !== undefined);
      expect(max, `${kind} ${path}`).toBeGreaterThan(0);
      const long = Array(max! + 1).fill(Symbol("not read"));
      expect(z.core.safeParse(schema, long).error?.issues, `${kind} ${path}`).toMatchObject([{ code: "too_big", maximum: max }]);
    }
});

/** The problems of an archive with one more record of a kind. The writer says the same, before it writes anything, but of a tool, to which it gives a name of its own. */
async function repeated<K extends SetupKind>(kind: K, record: Setup[K][number]) {
  const archive = await written();
  forge(archive, recordsEntry(kind), (text) => `${text}${JSON.stringify(record)}\n`);
  const found = await problems(archive);
  const over = { [kind]: [...setup()[kind], record] };
  if (kind === "tools") expect((await readBack(await written(over))).tools.at(-1)!.name).toBe("MAIL (2)");
  else expect(found).toContainEqual(await refusal(over));
  return found;
}

test("nobody is put in Managers or Members by name, Admins hold no permission row, and each built-in team keeps its own name", async () => {
  expect(await forged("teams", "tm4", (r) => (r.memberIds = ["p2"]))).toEqual([{ key: "archive.record", values: { record: "tm4", at: "memberIds" } }]);
  expect(await forged("teams", "tm5", (r) => (r.memberIds = ["p2"]))).toEqual([{ key: "archive.record", values: { record: "tm5", at: "memberIds" } }]);
  expect(await forged("teams", "tm3", (r) => (r.permissions = ["audit"]))).toEqual([{ key: "archive.record", values: { record: "tm3", at: "permissions" } }]);
  const managers = setup().teams.find((t) => t.builtin === "managers")!.id;
  expect(await forged("teams", managers, (r) => (r.name = "Finance 2"))).toEqual([{ key: "archive.record", values: { record: managers, at: "name" } }]);
});

test("what a workspace has one of is refused twice", async () => {
  const { people, invitations, teams, tools, skills, agents, items, memories, settings, budgets, prices, decisions, marketplaces, plugins, triggers, secrets } =
    setup();
  for (const [found, record, at] of [
    [await repeated("people", { ...people[0]!, id: "p3" }), "p3", "email"],
    [await repeated("people", { ...people[0]!, id: "p3", email: "other@example.com" }), "p3", "owner"],
    [await repeated("invitations", { ...invitations[0]!, id: "in2" }), "in2", "email"],
    [await repeated("teams", { ...teams.find((t) => t.builtin === "managers")!, id: "tm9", name: "Leads" }), "tm9", "builtin"],
    [await repeated("marketplaces", { ...marketplaces[0]!, id: "mk3" }), "mk3", "url"],
    [await repeated("plugins", { ...plugins[0]!, id: "pl4" }), "pl4", "entryName"],
    [await repeated("tools", { ...tools[0]!, id: "tl6", name: "MAIL" }), "tl6", "name"],
    [await repeated("skills", { ...skills[1]!, id: "sk3", name: "another" }), "sk3", "builtIn"],
    [await repeated("agents", { ...agents[1]!, id: "ag3" }), "ag3", "builtIn"],
    [await repeated("items", { ...items[0]!, id: "it5" }), "it5", "key"],
    [await repeated("memories", { ...memories[0]!, id: "me4" }), "me4", "path"],
    [await repeated("budgets", { ...budgets[0]!, id: "b4" }), "b4", "kind"],
    [await repeated("prices", { ...prices[0]!, id: "pr3" }), "pr3", "model"],
    [await repeated("decisions", { ...decisions[0]!, id: "d3" }), "d3", "action"],
  ] as const)
    expect(found, record).toEqual([{ key: "archive.oneOnly", values: { record, at } }]);
  // Two webhooks answering one address.
  const twin = [
    { ...triggers[5]!, id: "tr8" },
    { ...secrets.at(-1)!, id: "s9", triggerId: "tr8" },
  ];
  const archive = await written();
  for (const [i, kind] of (["triggers", "secrets"] as const).entries()) forge(archive, recordsEntry(kind), (text) => `${text}${JSON.stringify(twin[i])}\n`);
  const found = [{ key: "archive.oneOnly", values: { record: "s9", at: "webhookUrlHash" } }];
  expect(await problems(archive)).toEqual(found);
  expect([
    await refusal({ triggers: [...triggers, twin[0] as (typeof triggers)[number]], secrets: [...secrets, twin[1] as (typeof secrets)[number]] }),
  ]).toEqual(found);
  expect(await repeated("settings", { ...settings[0]!, id: "st2" })).toEqual([
    { key: "archive.tooManyRecords", values: { entry: "workspace/settings.jsonl", max: 1 } },
  ]);
  // The same id, in a kind held whole and in each stream.
  for (const kind of ["agents", "items", "changes"] as const)
    expect(await repeated(kind, setup()[kind][0]!)).toContainEqual({ key: "archive.twice", values: { record: setup()[kind][0]!.id } });
});

test("a table is of one plugin at most, and its name is its own among the tables of that plugin, or of none", async () => {
  const twin = { ...setup().pluginTables[0]!, id: "pt2", pluginId: "pl2" };
  expect(await repeated("pluginTables", twin)).toEqual([{ key: "archive.oneOnly", values: { record: "pt2", at: "tableId" } }]);
  // t1 is the plugin's, t2 the workspace's own: the same name twice.
  const named = await written();
  forgeRecord(named, "tables", "t2", (r) => (r.name = "COMPANIES"));
  expect((await readArchive(named)).ok).toBe(true);
  forge(named, recordsEntry("pluginTables"), () => "");
  expect(await problems(named)).toEqual([{ key: "archive.oneOnly", values: { record: "t2", at: "name" } }]);
});

test("a change's file is of its table's rows only, to the reader and to the writer", async () => {
  const over = {
    changes: setup().changes.map((c) => (c.id === "ch1" ? { ...c, tableId: "t2", rowId: null, changedFieldIds: [], before: {}, after: { f5: ["a1"] } } : c)),
  };
  const logo = { id: "f5", ownerId: null, tableId: "t2", name: "Logo", type: "attachment" as const, choices: [], position: 1, referencesTableId: null };
  const say = { key: "archive.fileOfOther", values: { record: "ch1", field: "Logo", id: "a1" } };
  const model = (rows: ArchiveModel["rows"], { items, changes, takes, ...held }: Setup) => ({
    ...{ ...DATA, fields: [...DATA.fields, logo], rows, ...held, items: each(items), changes: each(changes), takes: each(takes) },
    ...{ roots: each(past().roots), jobs: each(past().jobs), steps: each(past().steps) },
    files: FILES,
  });
  const rows = each([{ ...ROWS[0]!, cells: { f1: "Acme", f3: ["a1"] } }]);
  const archive = memoryArchive();
  await expect(writeArchive(archive, model(rows, { ...setup(), ...over }), "dispand 0.1.0")).rejects.toMatchObject({ say });
  expect(archive.bytes.size).toBe(0);
  const valid = { ...setup(), changes: over.changes.map((c) => (c.id === "ch1" ? { ...c, after: {} } : c)) };
  await writeArchive(archive, model(rows, valid), "dispand 0.1.0");
  forgeRecord(archive, "changes", "ch1", (r) => (r.after = { f5: ["a1"] }));
  expect(await problems(archive)).toEqual([say]);
});

test("a stream that can be read once only is refused, never written empty", async () => {
  async function* once<T>(items: T[]) {
    yield* items;
  }
  const { items, changes, takes, ...held } = setup();
  const model = {
    ...DATA,
    rows: each(ROWS),
    files: FILES,
    ...held,
    items: each(items),
    changes: each(changes),
    takes: each(takes),
    roots: each(past().roots),
    jobs: each(past().jobs),
    steps: each(past().steps),
  };
  for (const over of [{ rows: once(ROWS) }, { items: once(items) }, { changes: once(changes) }, { jobs: once(past().jobs) }]) {
    const archive = memoryArchive();
    await expect(writeArchive(archive, { ...model, ...over }, "dispand 0.1.0")).rejects.toThrow(TypeError);
    expect(archive.bytes.size).toBe(0);
  }
});

test("a stream whose passes give different records stops the writer: spent, changed, one added or one gone", async () => {
  const { items, changes, takes, ...held } = setup();
  const model = {
    ...DATA,
    rows: each(ROWS),
    files: FILES,
    ...held,
    items: each(items),
    changes: each(changes),
    takes: each(takes),
    roots: each(past().roots),
    jobs: each(past().jobs),
    steps: each(past().steps),
  };
  /** Gives each pass its own records, the last ones from then on. */
  const passes = <T>(...given: T[][]): AsyncIterable<T> => {
    let pass = 0;
    return {
      async *[Symbol.asyncIterator]() {
        yield* given[Math.min(pass++, given.length - 1)]!;
      },
    };
  };
  /** Its iterator isn't the stream itself, though it gives its records once. */
  const wrapped = <T>(records: T[]): AsyncIterable<T> => {
    const left = [...records];
    return {
      async *[Symbol.asyncIterator]() {
        while (left.length > 0) yield left.shift()!;
      },
    };
  };
  const extra = { ...items[0]!, id: "it9", key: "m-9" };
  const other = { ...items[1]!, content: "changed" };
  const cases: [string, Partial<typeof model>][] = [
    ["items", { items: Readable.from(items.slice(0, 2)) }],
    ["items", { items: wrapped(items) }],
    ["items", { items: passes(items, [...items, extra]) }],
    ["items", { items: passes(items, items.slice(1)) }],
    ["items", { items: passes(items, items.with(1, other)) }],
    // As many records, in another order.
    ["items", { items: passes(items, items.toReversed()) }],
    ["changes", { changes: Readable.from(changes) }],
    // Only the last of three passes differs.
    ["changes", { changes: passes(changes, changes, changes.slice(1)) }],
    ["jobs", { jobs: passes(past().jobs, []) }],
    ["rows", { rows: wrapped(ROWS) }],
    // The row a change names is gone when the rows are written.
    ["rows", { rows: passes(ROWS, []) }],
  ];
  for (const [i, [kind, over]] of cases.entries()) {
    const archive = memoryArchive();
    await expect(writeArchive(archive, { ...model, ...over }, "dispand 0.1.0"), `${i}`).rejects.toThrow(`The archive's ${kind} changed`);
    expect(archive.bytes.has("manifest.json")).toBe(false);
  }
});

test("the parts of a record go together", async () => {
  for (const [kind, id, path, value, at] of [
    ["workflows", "w1", "schedule", { ownerId: null, enabled: true, workspaceKey: false, nextFireAt: T(1), lastCheckedAt: T(1) }, "schedule"],
    ["workflows", "w2", "schedule", null, "schedule"],
    ["pages", "pg1", "approvals.1.version", 1, "approvals"],
    ["pages", "pg1", "approvals", [], "approvals"],
    ["memories", "me2", "agentId", "ag1", "agentId"],
    ["budgets", "b1", "period", "day", "period"],
    ["budgets", "b3", "period", "day", "period"],
    ["decisions", "d2", "strict", true, "strict"],
    ["changes", "ch1", "agentId", "ag1", "agentId"],
    ["changes", "ch1", "matched", true, "waitingTriggerIds"],
    ["skills", "sk1", "files", [], "files"],
    // Native files are read again somewhere, or are there.
    ["plugins", "pl1", "native.files", [], "native.files"],
    ["plugins", "pl1", "native.url", "https://example.com/plugins.git", "native.files"],
    ["plugins", "pl1", "native.root", "plugins/greeter", "native.root"],
    ["skills", "sk1", "files.0.path", "../SKILL.md", "files.0.path"],
    // A private agent follows no template, and what its owner adds fits with its instructions.
    ["agents", "ag1", "access", "private", "plugin"],
    ["agents", "ag1", "extraInstructions", "x".repeat(99_995), "extraInstructions"],
  ] as const)
    expect(await forged(kind, id, (r) => put(r, path, value)), `${id} ${path}`).toEqual([{ key: "archive.record", values: { record: id, at } }]);
});

test("every time of the setup is one the database stores", async () => {
  let times = 0;
  for (const kind of SETUP_KINDS)
    for (const { path, schema } of placesOf(RECORDS[kind])) {
      if ((schema._zod.def as { format?: string }).format !== "datetime") continue;
      times++;
      for (const [time, taken] of [
        [T(1), true],
        ["2026-03-01T08:00:00.123456Z", true],
        ["0000-01-01T00:00:00.000Z", false],
        ["0999-12-31T23:59:59.000Z", false],
      ] as const)
        expect(z.core.safeParse(schema, time).success, `${kind} ${path} ${time}`).toBe(taken);
    }
  expect(times).toBeGreaterThan(20);
  expect(await forged("triggers", "tr1", (r) => (r.createdAt = "0000-01-01T00:00:00.000Z"))).toEqual([
    { key: "archive.record", values: { record: "tr1", at: "createdAt" } },
  ]);
});

test("JSON nested past what can be measured is a problem, not a crash", async () => {
  const deep = (n: number) => `{"a":${"[".repeat(n)}${"]".repeat(n)}}`;
  for (const [n, found] of [
    [9_000, false],
    [100_000, true],
  ] as const) {
    const archive = await written();
    forgeRecord(archive, "secrets", "s13", (r) => (r.value = deep(n)));
    const read = await readArchive(archive);
    expect(read.ok ? [] : read.problems).toEqual(found ? [{ key: "archive.record", values: { record: "s13", at: "value" } }] : []);
  }
  // An action's schema and a poll's arguments, which the product's own checks go through: none throws, whatever stops it.
  for (const n of [1_000, 8_350, 30_000]) {
    const schema = await written();
    forgeRecord(schema, "tools", "tl1", (r) => put(r, "actions.0.inputSchema", deep(n)));
    const read = await readArchive(schema);
    expect(read.ok ? [] : read.problems, `${n}`).toEqual(n > 10_000 ? [{ key: "archive.record", values: { record: "tl1", at: "actions.0.inputSchema" } }] : []);
    const poll = await written();
    forgeRecord(poll, "triggers", "tr5", (r) => put(r, "config.arguments", deep(Math.min(n, 8_000))));
    const polled = await readArchive(poll);
    if (!polled.ok) for (const { key, values } of polled.problems) expect([key, values?.record], `${n}`).toEqual(["archive.record", "tr5"]);
  }
});

/** The most bytes a string or someone else's JSON takes in a record, each character escaped in six; null where the schema's own form keeps it short. */
function mostBytes(at: string, schema: z.core.$ZodType): number | null {
  // In bytes, by the procedures and `setup.ts`; a cell is a long text at most.
  if (OPAQUE.includes(at)) return 6 * CELL_LIMITS["long-text"] + 2;
  const checks = (schema._zod.def.checks ?? []).map((c) => c._zod.def as { maximum?: number });
  const max = checks.find((c) => c.maximum !== undefined)?.maximum;
  return schema._zod.def.type === "string" && max !== undefined ? 6 * max + 2 : null;
}

test("each text that may pass the ceiling of a line is read from pieces, up to its limit", () => {
  const large = KINDS.flatMap((kind) =>
    [...placesOf(RECORDS[kind])].flatMap(({ path, schema }) => ((mostBytes(`${kind} ${path}`, schema) ?? 0) > MAX_LINE_BYTES ? [`${kind} ${path}`] : [])),
  );
  const long = Object.entries(LONG).flatMap(([kind, places]) => Object.keys(places).map((at) => `${kind} ${at}`));
  // A name from before it had a limit is as long as a prompt, as is an issuer: no line has room for one of control characters alone.
  const NAMES = ["people name", "secrets value.current", "secrets value.entered.issuer", "secrets issuer"];
  expect([...new Set(large)].filter((at) => !NAMES.includes(at)).sort()).toEqual(long.sort());
});

test("a text past its limit is refused as its pieces come, before they are joined: a sign-in's discovery of 38 million characters", async () => {
  const archive = await written();
  const { value: _value, ...discovery } = setup().secrets.find((s) => s.id === "s13")!;
  const piece = "漢".repeat(300_000);
  const parts = Array.from({ length: 128 }, (_, i) =>
    JSON.stringify({ ...(i === 0 ? discovery : { id: "s13" }), value: [piece], ...(i < 127 ? { more: true } : {}) }),
  );
  forge(archive, recordsEntry("secrets"), (text) => text.replace(/^{"id":"s13".*$/m, () => parts.join("\n")));
  let read = 0;
  let most = 0;
  const watched = {
    entries: () => archive.entries(),
    async *open(name: string) {
      for await (const chunk of archive.open(name)) {
        yield chunk;
        if (name === recordsEntry("secrets") && ++read % 64 === 0) most = Math.max(most, (globalThis.gc!(), process.memoryUsage().heapUsed));
      }
    },
  };
  const before = (globalThis.gc!(), process.memoryUsage().heapUsed);
  const max = LONG.secrets!.value!.max!;
  expect(await readArchive(watched)).toEqual({ ok: false, problems: [{ key: "archive.limit", values: { record: "s13", at: "value", max } }] });
  expect((most - before) / 2 ** 20).toBeLessThan((2 * (max + 1_048_576)) / 2 ** 20 + 20);
  // The writer says so too, by the record and the field, before it writes anything.
  const long = setup().secrets.map((s) => (s.id === "s13" ? { ...s, value: `{"a":"${"x".repeat(max)}"}` } : s)) as Setup["secrets"];
  expect(await refusal({ secrets: long })).toMatchObject({ values: { record: "s13", at: "value" } });
});

const linesOf = (archive: MemoryArchive, kind: Kind) =>
  decode(archive.bytes.get(recordsEntry(kind)))
    .split("\n")
    .slice(0, -1);
const wide = "\u0001";

/** For each kind whose record may pass the ceiling of a line, one that does by far, and what it is long by. */
function large(): Partial<Setup> {
  const { plugins, pluginTables, tools, agents, triggers, items, changes, workflows, pages, secrets } = setup();
  const prompt = wide.repeat(100_000);
  const texts = Array.from({ length: 6 }, (_, i) => `f${i + 10}`);
  const cells = (n: number) => Object.fromEntries(texts.slice(0, n).map((id) => [id, prompt]));
  const schema = JSON.stringify({ type: "object", description: "漢".repeat(60_000) });
  const choices = Array.from({ length: 100 }, (_, i) => ({ id: `c${i}`, label: `${i}${wide.repeat(90)}` }));
  return {
    plugins: [
      { ...plugins[0]!, entry: { manifest: JSON.stringify({ hooks: wide.repeat(400_000 / 6) }) } } as Setup["plugins"][number],
      plugins[1]!,
      {
        ...(plugins[2] as Extract<SetupRecord<"plugins">, { source: "generated" }>),
        drafts: Array(4).fill({ name: "Builder", description: "", systemPrompt: prompt, skills: [], tools: [], consults: [] }),
      },
    ],
    pluginTables: [
      {
        ...pluginTables[0]!,
        definition: {
          name: "Companies",
          primitive: true,
          fields: Array.from({ length: 40 }, (_, i) => ({ name: `F${i}`, type: "single-select" as const, choices })),
        },
      },
    ],
    tools: [{ ...tools[0]!, actions: Array.from({ length: 30 }, (_, i) => ({ name: `a${i}`, description: "", inputSchema: schema })) }, ...tools.slice(1)],
    agents: [
      {
        ...agents[0]!,
        // The two together within what an agent may have.
        systemPrompt: prompt.slice(0, 60_000),
        cliRules: Array.from({ length: 800 }, (_, i) => ({
          ...{ cli: i % 2 ? ("codex" as const) : ("claude-code" as const), rule: `${i}${wide.repeat(900)}` },
          decision: i % 4 < 2 ? ("allow" as const) : ("deny" as const),
        })),
        extraInstructions: prompt.slice(0, 39_000),
      },
      agents[1]!,
    ],
    triggers: triggers.map((t) =>
      t.id === "tr3" ? { ...t, instructions: prompt, plugin: { ...t.plugin!, upstream: { ...t.plugin!.upstream, instructions: prompt } } } : t,
    ),
    items: items.map((i) => (i.id === "it4" ? { ...i, content: JSON.stringify({ contentType: "text/plain", body: wide.repeat(MAX_WEBHOOK_BODY_BYTES) }) } : i)),
    changes: [{ ...changes[0]!, before: cells(6), after: { ...cells(5), f3: ["a1"] } }, changes[1]!],
    workflows: [
      {
        ...workflows[0]!,
        def: {
          ...workflows[0]!.def,
          steps: workflows[0]!.def.steps.map((s) =>
            s.type === "data" && s.action === "create-row"
              ? { ...s, inputs: Array(200).fill({ fieldId: null, source: { type: "value", value: "漢".repeat(10_000) } }) }
              : s,
          ),
        },
      },
      workflows[1]!,
    ],
    pages: [
      {
        ...pages[0]!,
        approvals: Array.from({ length: 3 }, (_, i) => ({
          ...pages[0]!.approvals[i % 2]!,
          version: i + 1,
          code: `${wide}${"\u{1F600}".repeat(9)}`.padEnd(200_000, wide),
        })),
      },
    ],
    secrets: secrets.map((s) => (s.field === "oauthTokens" ? { ...s, value: JSON.stringify({ access_token: "x".repeat(2_000_000) }) } : s)),
  };
}
const TEXTS = Array.from({ length: 6 }, (_, i) => ({
  ...{ id: `f${i + 10}`, ownerId: null, tableId: "t1", name: `Text ${i}`, type: "long-text" as const, choices: [], position: i + 3, referencesTableId: null },
}));

test("each kind whose record may pass the ceiling of a line is written in parts, and reads back whole", async () => {
  const over = large();
  const archive = await written(over, TEXTS);
  for (const kind of Object.keys(over) as SetupKind[]) {
    const lines = linesOf(archive, kind);
    expect(Math.max(...lines.map((line) => Buffer.byteLength(line) + 1)), kind).toBeLessThanOrEqual(MAX_LINE_BYTES);
    const parts = lines.map((line) => JSON.parse(line) as { id: string; more?: true });
    expect(parts.length, kind).toBeGreaterThan(over[kind]!.length);
    expect(manifestOf(archive).counts[kind], kind).toBe(parts.length);
    // One after the other: all of a record's have `more` but its last.
    for (const [i, { id, more }] of parts.entries()) expect(more, `${kind} ${i}`).toBe(parts[i + 1]?.id === id ? true : undefined);
  }
  const read = await readBack(archive);
  // Not `toEqual`: a difference would print megabytes.
  for (const kind of SETUP_KINDS) expect(isDeepStrictEqual(read[kind], { ...setup(), ...over }[kind]), kind).toBe(true);
});

test("what the setup caps by its size is counted in bytes, with room for what the product counts in characters", async () => {
  // Two bytes a character, so half as many characters as bytes.
  const over = (max: number) => "é".repeat(max / 2 + 1);
  const content = 6 * MAX_WEBHOOK_BODY_BYTES + 2000;
  const long = setup().items.map((i) => (i.id === "it2" ? { ...i, content: over(content) } : i));
  await expect(written({ items: long })).rejects.toMatchObject({ say: { key: "archive.limit", values: { record: "it2", at: "content", max: content } } });
  expect(await forged("items", "it2", (r) => (r.key = "é".repeat(501)))).toEqual([{ key: "archive.limit", values: { record: "it2", at: "key", max: 500 } }]);
  // What the product counts in characters is counted so.
  expect(await forged("triggers", "tr5", (r) => put(r, "config.arguments", JSON.stringify({ a: "é".repeat(MAX_POLL_ARGUMENTS) })))).toEqual([
    { key: "archive.limit", values: { record: "tr5", at: "config.arguments", max: MAX_POLL_ARGUMENTS } },
  ]);
  // The longest a poll keeps, and the most arguments it has: three bytes a character.
  const { items, triggers } = setup();
  const query = JSON.stringify({ query: "漢".repeat(MAX_POLL_ARGUMENTS - 20) });
  const longest = {
    items: items.map((i) => (i.id === "it2" ? { ...i, key: "漢".repeat(500), content: JSON.stringify("漢".repeat(MAX_ITEM_BYTES - 2)) } : i)),
    triggers: triggers.map((t) => (t.config.kind === "poll" ? { ...t, config: { ...t.config, arguments: query } } : t)),
  };
  const read = await readBack(await written(longest));
  expect(isDeepStrictEqual([read.items, read.triggers], [longest.items, longest.triggers])).toBe(true);
});

/** The problems once the line of a record is these parts. */
async function inParts(kind: SetupKind, id: string, ...parts: object[]) {
  const archive = await written();
  forge(archive, recordsEntry(kind), (text) => onLine(text, id, () => parts.map((part) => JSON.stringify(part)).join("\n")));
  return archive;
}

test("the parts of a setup's record are refused as a row's are", async () => {
  const { id, before, after, ...change } = setup().changes[0]!;
  const { approvals, ...page } = setup().pages[0]!;
  const [first, second] = approvals as [object, object];
  const good = await inParts("changes", id, { id, ...change, before: { f1: "Old" }, more: true }, { id, before: { f2: null }, more: true }, { id, after });
  expect((await readBack(good)).changes).toEqual(setup().changes);
  // A list goes on, and its last item where that one has more too.
  const { code, ...rest } = second as { code: string };
  const nested = await inParts(
    "pages",
    "pg1",
    { ...page, approvals: [first, { ...rest, more: true }], more: true },
    { id: "pg1", approvals: [{ code: [code.slice(0, 2)], more: true }], more: true },
    { id: "pg1", approvals: [{ code: [code.slice(2)] }] },
  );
  expect((await readBack(nested)).pages).toEqual(setup().pages);

  const whole = { id, ...change, before };
  const other = { ...setup().changes[1]!, id: "ch3" };
  for (const [parts, found] of [
    [[{ ...whole, more: true }], { key: "archive.partsApart", values: { record: id } }],
    [[{ ...whole, more: true }, other], { key: "archive.partsApart", values: { record: id } }],
    [[{ ...whole, more: true }, { id }], { key: "archive.partEmpty", values: { record: id } }],
    [
      [
        { id, more: true },
        { ...whole, after },
      ],
      { key: "archive.partEmpty", values: { record: id } },
    ],
    [
      [
        { ...whole, more: true },
        { id, before: { f1: "Old" }, after },
      ],
      { key: "archive.partTwice", values: { record: id, at: "before.f1" } },
    ],
    [
      [
        { ...whole, after: { f3: ["a1"] }, more: true },
        { id, after: { f3: ["a1"] } },
      ],
      { key: "archive.partTwice", values: { record: id, at: "after.f3" } },
    ],
    [
      [
        { ...whole, more: true },
        { id, tableId: "t1", after },
      ],
      { key: "archive.partTwice", values: { record: id, at: "tableId" } },
    ],
    [[{ ...whole, after, more: false }], { key: "archive.record", values: { record: id, at: "more" } }],
    [
      [
        { ...whole, more: true },
        { id, after, __proto__x: 1 },
      ],
      { key: "archive.unknownKey", values: { record: id, key: "__proto__x" } },
    ],
  ] as [object[], Message][])
    expect(await problems(await inParts("changes", id, ...parts)), JSON.stringify(found)).toEqual([found]);
  expect(await problems(await inParts("pages", "pg1", { ...page, approvals: [first], more: true }))).toEqual([
    { key: "archive.partMissing", values: { record: "pg1" } },
  ]);
  // An item said to go on that doesn't.
  expect(await problems(await inParts("pages", "pg1", { ...page, approvals: [{ ...first, more: true }] }))).toEqual([
    { key: "archive.unknownKey", values: { record: "pg1", key: "more" } },
  ]);
  expect(await problems(await inParts("pages", "pg1", { ...page, approvals: [{ ...first, more: true }], more: true }, { id: "pg1", approvals: [{}] }))).toEqual(
    [{ key: "archive.partEmpty", values: { record: "pg1" } }],
  );
  const proto = await inParts("changes", id, { ...whole, more: true }, { id, after });
  forge(proto, "workspace/changes.jsonl", (text) => text.replace('"after":{"f1"', '"__proto__":{},"after":{"f1"'));
  expect(await problems(proto)).toEqual([{ key: "archive.unknownKey", values: { record: id, key: "__proto__" } }]);
});

test("the parts of one record have a ceiling together, and JSON nested deep in two parts is a problem, not a crash", async () => {
  const found: Message[] = [];
  const attempt = (check: () => void) => {
    try {
      check();
    } catch (err) {
      if (!(err instanceof SayError)) throw err;
      found.push(err.say);
    }
  };
  const part = (raw: object, characters: number) => ({ read: () => raw, characters, values: 1, at: "x:1" });
  const half = MAX_RECORD_CHARACTERS / 2;
  const [one, two, last] = [
    { id: "ch1", matched: true },
    { id: "ch1", operation: "created" },
    { id: "ch1", createdAt: T(1) },
  ];
  const parts = [part({ ...one, more: true }, half), part({ ...two, more: true }, half), part(last, 1)];
  expect(await all(joined("changes", each([parts[0]!, part(two, half)]), attempt))).toHaveLength(1);
  expect(await all(joined("changes", each(parts), attempt))).toEqual([]);
  const deep = `{"d":`.repeat(50_000) + "1" + "}".repeat(50_000);
  const nested = (more: object) => part({ id: "s1", value: JSON.parse(deep) as object, ...more }, 1);
  expect(await all(joined("secrets", each([nested({ more: true }), nested({})]), attempt))).toEqual([]);
  expect(found.map((p) => p.key)).toEqual(["archive.recordTooLarge", "archive.partTwice"]);
});

/** A list of empty objects, of about this many bytes: each takes three, and fifty of memory. */
const empties = (bytes: number) => `[${"{},".repeat(bytes / 3 - 1)}{}]`;

test("a record of more values than one may have is refused before its parts are joined, in every kind", async () => {
  const list = empties(MAX_LINE_BYTES / 4);
  const key = { changes: "waitingTriggerIds", tools: "actions", rows: "cells" };
  for (const kind of ["changes", "tools", "rows"] as const) {
    const archive = await written();
    const id = ID[kind].source.slice(1, 3).replaceAll("[", "") + "1";
    const head = kind === "rows" ? `"id":"${id}","tableId":"t1"` : `"id":"${id}"`;
    // A row's lists are fewer: flat keys.
    const value = (i: number) => (kind === "rows" ? `{${Array.from({ length: 35_000 }, (_, n) => `"k${i}_${n}":0`).join()}}` : list);
    const times = `"ownerId":null,"createdAt":${JSON.stringify(T(1))},"updatedAt":${JSON.stringify(T(1))},"version":1,`;
    const parts = 8;
    const lines = Array.from(
      { length: parts },
      (_, i) => `{${head},${kind === "rows" && i === 0 ? times : ""}"${key[kind]}":${value(i)}${i < parts - 1 ? ',"more":true' : ""}}\n`,
    );
    forge(archive, recordsEntry(kind), () => lines.join(""));
    // Joined, it is refused for something else: a value its schema doesn't take.
    expect(await problems(archive), kind).toEqual([{ key: "archive.tooManyValues", values: { record: id, max: MAX_RECORD_VALUES } }]);
  }
  // A plugin's table as large as the product takes is far from it, and the writer refuses one past it.
  const choices = Array.from({ length: 100 }, (_, i) => ({ id: `c${i}`, label: `${i}` }));
  const definition = {
    name: "T",
    primitive: true,
    fields: Array.from({ length: 200 }, (_, i) => ({ name: `F${i}`, type: "single-select" as const, choices })),
  };
  const defined = [{ ...setup().pluginTables[0]!, definition }];
  expect((await readBack(await written({ pluginTables: defined }))).pluginTables).toEqual(defined);
  const [change, ...others] = setup().changes as [Setup["changes"][number], ...Setup["changes"]];
  const waiting = { ...change, matched: true, waitingTriggerIds: ids("tr", 100_000), changedFieldIds: ids("f", 200) };
  expect(await refusal({ changes: [waiting, ...others] })).toEqual({
    key: "archive.noRecord",
    values: { record: "ch1", at: "waitingTriggerIds[]", id: "tr8" },
  });
});

test("no record of the setup is held, while it is read or after, and JSON someone else defines is never parsed whole", async () => {
  let k = 0;
  // Each takes some ten bytes of text, and 176 of memory once parsed.
  const chain = () => `${Array.from({ length: 400 }, () => `{"k${(k++).toString(36)}":`).join("")}0${"}".repeat(400)}`;
  const schema = () => `{"a":[${Array.from({ length: 14 }, chain).join()}]}`;
  const { actions: _actions, ...tool } = setup().tools[0]!;
  const tools = Array.from({ length: 8 }, (_, t) => ({
    ...{ ...tool, id: `tl${t + 100}`, name: `tl${t + 100}` },
    actions: Array.from({ length: 28 }, (_, i) => ({ name: `a${i}`, description: "", inputSchema: schema() })),
  })) as Setup["tools"];
  const archive = await written({ tools: [...setup().tools, ...tools] });
  const used = () => (globalThis.gc!(), process.memoryUsage().heapUsed / (1024 * 1024));
  const before = used();
  let most = 0;
  const watched = {
    entries: () => archive.entries(),
    async *open(name: string) {
      for await (const chunk of archive.open(name)) {
        yield chunk;
        if (name === recordsEntry("tools") && k++ % 8 === 0) most = Math.max(most, used() - before);
      }
    },
  };
  const read = await readArchive(watched);
  expect(read.ok).toBe(true);
  // Parsed, their 1.2 million objects take 200 MB; one record's text is 1.7 MB.
  expect(most).toBeLessThan(25);
  expect(used() - before).toBeLessThan(10);
});

test("a key no form of the record has is refused at the part that has it, whatever the parts after it hold", async () => {
  const archive = await written();
  forge(archive, recordsEntry("tools"), (text) =>
    text.replace(/^{"id":"tl1",/m, (start) => `${start}"extra":[],"kind":"http","more":true}\n${start}"kind":"http",`),
  );
  expect(await problems(archive)).toEqual([{ key: "archive.unknownKey", values: { record: "tl1", key: "extra" } }]);
});

test("what the product stored before a limit, and runs with, is written as it is", async () => {
  const { people, tools, agents, plugins, marketplaces } = setup();
  const old = Array.from({ length: 250 }, (_, i) => `old_${i}`);
  const named = (id: string, name: string, email: string) => ({ id, name, email, role: "member" as const, description: null, ...person });
  const over = {
    people: [...people, named("p3", "x".repeat(250), "long@example.com"), named("p4", "", "empty@example.com"), named("p5", " \t", "blank@example.com")],
    // A name twice, as two that held the address's secret are once it is masked.
    tools: tools.with(0, { ...tools[0]!, disabled: ["search", ...old, "huge", "huge"], pollable: [...old, "search"] }),
    agents: agents.with(0, { ...agents[0]!, name: " ", plugin: { ...agents[0]!.plugin!, component: " " } }),
    plugins: plugins.with(0, { ...plugins[0]!, name: " ", entryName: "\t" } as (typeof plugins)[number]),
    marketplaces: marketplaces.with(0, { ...marketplaces[0]!, name: " " }),
  };
  const repairs: Repair[] = [];
  expect(await readBack(await written(over, [], memoryArchive(), repairs))).toEqual({ ...setup(), ...over });
  expect(repairs).toEqual([]);
});

test("every value the writer changes is said, by its record, its place and what is there now, and never a secret's", async () => {
  const { triggers, secrets, pages, tools, changes, plugins, pluginTables } = setup();
  const repairs: Repair[] = [];
  const read = await readBack(
    await written(
      {
        triggers: triggers.with(2, {
          ...triggers[2]!,
          config: { kind: "primitive", tableId: "t1", operations: ["created"], fieldIds: ["f1", "f9"], conditions: null, take: null },
        }),
        secrets: secrets.map((s) => (s.field === "url" ? { ...s, value: { ...s.value, secrets: [MARK, `${MARK}\0`] } } : s)) as Setup["secrets"],
        pages: pages.with(0, { ...pages[0]!, approvals: pages[0]!.approvals.with(1, { ...pages[0]!.approvals[1]!, code: "{{dispand:t9}}" }) }),
        tools: [...tools, { ...tools[0]!, id: "tl9", name: "MAIL" }],
        changes: changes.with(0, { ...changes[0]!, after: { f1: "Acme", f2: "r9" }, changedFieldIds: ["f1", "f9"] }),
        plugins: plugins.with(0, { ...plugins[0]!, created: { ...plugins[0]!.created, fields: [{ fieldId: "f9", from: null }] } }),
        pluginTables: [{ ...pluginTables[0]!, fields: [{ fieldId: "f9", name: "Gone" }] }],
      },
      [],
      memoryArchive(),
      repairs,
    ),
  );
  expect(read.tools.at(-1)!.name).toBe("MAIL (2)");
  const said = (kind: Kind, id: string, name: string | null, at: string, now: string | null) => ({
    kind,
    id,
    name,
    at,
    change: now === null ? "removed" : "changed",
    now,
  });
  expect(repairs.map(({ say: _say, ...repair }) => repair).toSorted((a, b) => (a.kind < b.kind ? -1 : 1))).toEqual([
    said("changes", "ch1", "Companies", "changedFieldIds", null),
    said("changes", "ch1", "Companies", "after.f2", null),
    said("pages", "pg1", "Companies", "approvals.1.code", "dispand:t9"),
    said("pluginTables", "pt1", "Companies", "fields", null),
    said("plugins", "pl1", "greeter", "created.fields", null),
    said("secrets", "s5", null, "value.secrets", null),
    said("tools", "tl9", "MAIL", "name", "MAIL (2)"),
    said("triggers", "tr3", "tr3", "config.fieldIds", null),
  ]);
  expect(JSON.stringify(repairs)).not.toContain(MARK);
  // In words an export's page shows.
  expect(repairs.map(({ say }) => english(say.key, say.values))).toContain("MAIL: “name” is now “MAIL (2)”.");
  // Nothing to say of a workspace that has nothing to repair.
  const none: Repair[] = [];
  await written({}, [], memoryArchive(), none);
  expect(none).toEqual([]);
});

test("an entry's manifest is as long as its marketplace's file may give, and one too long for its record is an entry of its own", async () => {
  const [git, ...others] = setup().plugins as [Extract<SetupRecord<"plugins">, { source: "git" }>, ...Setup["plugins"]];
  const withManifest = async (manifest: string) => {
    const archive = await written({ plugins: [{ ...git, entry: { manifest } }, ...others] });
    const { plugins } = await readBack(archive);
    return { archive, manifest: (plugins[0] as typeof git).entry!.manifest };
  };
  const short = JSON.stringify({ hooks: "x".repeat(900_000) });
  expect((await withManifest(short)).manifest === short).toBe(true);
  // A number of four characters there takes 21 as JSON.
  const outgrown = JSON.stringify({ hooks: Array(MAX_MARKETPLACE_BYTES / 5 - 10).fill(1e20), note: "漢 \u{1F600}" });
  expect(outgrown.length).toBeGreaterThan(4 * MAX_MARKETPLACE_BYTES);
  const { archive, manifest } = await withManifest(outgrown);
  expect(manifest).toEqual({ textId: "tx1" });
  expect(decode(archive.bytes.get("texts/tx1")) === outgrown).toBe(true);
  const read = await readArchive(archive);
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  for await (const { id, bytes } of read.model.texts) expect([id, Buffer.concat(await all(bytes)).toString() === outgrown]).toEqual(["tx1", true]);

  // It is held to what its place takes, a piece at a time.
  const at = { record: "pl1", at: "entry.manifest" };
  for (const text of ["[]", '{"a":1', '{"a":"\\u0000"}', '{"a":"\0"}']) {
    const wrong = (await withManifest(outgrown)).archive;
    forge(wrong, "texts/tx1", () => text);
    expect(await problems(wrong), text).toEqual([{ key: "archive.record", values: at }]);
  }
  const bytes = (await withManifest(outgrown)).archive;
  bytes.bytes.set("texts/tx1", bytes.bytes.get("texts/tx1")!.with(20, 0xff));
  expect(await problems(bytes)).toEqual([{ key: "archive.changed", values: { entry: "texts/tx1" } }]);
  const { max } = LONG.plugins!["entry.manifest"]!;
  const long = `{"a":"${"x".repeat(max!)}"}`;
  forge(bytes, "texts/tx1", () => long);
  expect(await problems(bytes)).toEqual([{ key: "archive.limit", values: { ...at, max } }]);
  expect(await refusal({ plugins: [{ ...git, entry: { manifest: long } }, ...others] })).toEqual({ key: "archive.limit", values: { ...at, max } });
  // One text is of one record.
  const twice = (await withManifest(outgrown)).archive;
  forge(twice, recordsEntry("plugins"), (text) => {
    const [first, ...rest] = text.split("\n");
    return [first, first!.replace('"id":"pl1"', '"id":"pl4"').replace('"entryName":"greeter"', '"entryName":"other"'), ...rest].join("\n");
  });
  expect(await problems(twice)).toEqual([{ key: "archive.textTwice", values: { record: "pl4", at: "entry.manifest", id: "tx1" } }]);
  for (const manifest of ["[]", "{", JSON.stringify({ hooks: "\0" })])
    expect(await forged("plugins", "pl1", (r) => put(r, "entry.manifest", manifest))).toEqual([{ key: "archive.record", values: at }]);
});

test("a plugin's address is held to what the product reads before it is parsed, and its longer template to what that one shows", async () => {
  const [tool, whole] = [(over: Setup) => over.tools.find((t) => t.id === "tl7")!, (over: Setup) => over.secrets.find((s) => s.id === "s10")!];
  const long = (length: number) => `https://docs.example.com/${"\u6F22".repeat(length - 31)}?key=1`;
  // As long as any file gives, each character nine once encoded: the template is past what the whole one may be.
  const most = setup();
  Object.assign(whole(most), { value: long(MAX_JSON_BYTES) });
  put(tool(most), "plugin.upstream.url", splitSecretUrl(long(MAX_JSON_BYTES)).url);
  const read = await readBack(await written(most));
  expect(whole(read)).toEqual(whole(most));
  expect(tool(read)).toEqual(tool(most));

  const limit = (record: string, at: string) => [{ key: "archive.limit", values: { record, at, max: MAX_JSON_BYTES } }];
  /** The problems once the record of a kind is this one, in its parts. */
  const refused = async (kind: Kind, record: { id: string }) => {
    const archive = await written();
    forge(archive, recordsEntry(kind), (text) => onLine(text, record.id, () => [...partsOf(kind, record)].map((part) => JSON.stringify(part)).join("\n")));
    return problems(archive);
  };
  Object.assign(whole(most), { value: long(MAX_JSON_BYTES + 1) });
  expect(await refused("secrets", whole(most))).toEqual(limit("s10", "value"));
  expect(await refusal({ secrets: most.secrets })).toEqual(limit("s10", "value")[0]);
  const upstream = (url: string) => (put(tool(most), "plugin.upstream.url", url), refused("tools", tool(most)));
  expect(await upstream(long(MAX_JSON_BYTES + 1))).toEqual([{ key: "archive.record", values: { record: "tl7", at: "plugin.upstream.url" } }]);
  expect(await upstream(`https://docs.example.com/${"x".repeat(MAX_JSON_BYTES)}`)).toContainEqual(limit("tl7", "plugin.upstream.url")[0]);
  // A marketplace's own file may be longer: a server at a longer address there isn't imported.
  const root = await mkdtemp(join(tmpdir(), "dispand-archive-test-"));
  onTestFinished(() => rm(root, { recursive: true }));
  const servers = { long: { url: `https://docs.example.com/${"x".repeat(MAX_JSON_BYTES)}` }, docs: { url: "https://docs.example.com" } };
  const plugin = await readPlugin(root, { name: "docs", source: { type: "path", path: "." }, manifest: { mcpServers: servers } });
  expect([plugin.mcpServers.map((s) => s.name), plugin.notImported.map((n) => n.name)]).toEqual([["docs"], ["long"]]);
});

test("long texts are named in their order: thousands named backwards don't have their list read again for each", async () => {
  const [git, ...others] = setup().plugins as [Extract<SetupRecord<"plugins">, { source: "git" }>, ...Setup["plugins"]];
  const count = 2_000;
  const named = (order: (n: number) => number) =>
    Array.from({ length: count }, (_, i) => ({ ...git, id: `pl${i + 10}`, entryName: `e${i}`, entry: { manifest: { textId: `tx${order(i + 1)}` } } }));
  const lines = (records: object[]) => records.map((record) => `${JSON.stringify(record)}\n`).join("");
  const archive = await written({ plugins: [{ ...git, entry: { manifest: `{"a":"${"x".repeat(MAX_INLINE)}"}` } }, ...others] });
  const bytes = encode("{}");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const ids = Array.from({ length: count + 1 }, (_, i) => `tx${i + 1}`);
  for (const id of ids) archive.bytes.set(`texts/${id}`, bytes);
  forge(archive, recordsEntry("texts"), () => lines(ids.map((id) => ({ id, size: bytes.length, sha256 }))));
  const read = async (plugins: object[]) => {
    forge(archive, recordsEntry("plugins"), () => lines([{ ...git, entry: { manifest: { textId: "tx1" } } }, ...others, ...plugins]));
    let listed = 0;
    const open = (name: string) => ((listed += name === recordsEntry("texts") ? 1 : 0), archive.open(name));
    const result = await readArchive({ entries: () => archive.entries(), open });
    return { listed, problems: result.ok ? [] : result.problems };
  };
  const forward = await read(named((n) => n + 1));
  expect(forward.problems).toEqual([]);
  const backward = await read(named((n) => count + 2 - n));
  expect(backward.problems[0]).toEqual({ key: "archive.record", values: { record: "pl11", at: "entry.manifest" } });
  expect(backward.listed).toBeLessThanOrEqual(forward.listed);
});

/** Places of a list's items that name a record, or a path, more than once may: what the items say of it differs. */
const REPEATABLE = new Set([
  // One content at two paths.
  "plugins files[].fileId",
  "plugins native.files[].fileId",
  "skills files[].fileId",
  "skills upstream[].fileId",
  "triggers config.conditions[].fieldId",
  "triggers doneWhen.rowMeets[].fieldId",
  "triggers plugin.upstream.config.conditions[].fieldId",
  "triggers plugin.upstream.doneWhen.rowMeets[].fieldId",
  // Two entries a page may install from one marketplace.
  "pages approvals[].powers.installPlugins.plugins[].marketplaceId",
  "workflows def.steps[].agentId",
  "workflows def.steps[].toolId",
  "workflows def.steps[].tableId",
  "workflows def.steps[].inputs[].fieldId",
  "workflows def.steps[].filters[].fieldId",
  "pages approvals[].agentId",
  "pages approvals[].approvedById",
]);

test("every list of ids or of files' paths refuses a repeat, whichever record it is in", async () => {
  const listed: string[] = [];
  for (const kind of KINDS)
    for (const { path, schema } of placesOf(RECORDS[kind])) {
      // The item of a list, or a key of its items.
      const named = KINDS.some((k) => patternsOf(schema).includes(String(ID[k])));
      // A list of the history whose items are more than an id is as the product kept it.
      if (isHistory(kind) && !path.endsWith("[]")) continue;
      if (/\[\](\.\w+)?$/.test(path) && (named || path.endsWith("[].path")) && !REPEATABLE.has(`${kind} ${path}`)) listed.push(`${kind} ${path}`);
    }
  expect(
    Object.entries(DISTINCT)
      .flatMap(([kind, places]) => places.map((at) => `${kind} ${at}`))
      .sort(),
  ).toEqual([...new Set(listed)].sort());

  for (const kind of SETUP_KINDS)
    for (const at of DISTINCT[kind]) {
      const cut = at.lastIndexOf("[]");
      // The first list a record has there that holds something.
      const list = (record: unknown) =>
        at
          .slice(0, cut)
          .split(".")
          .reduce<unknown[]>(
            (values, step) =>
              values.flatMap((value) => {
                const next = (value as Record<string, unknown> | null | undefined)?.[step.replace("[]", "")];
                return step.endsWith("[]") && Array.isArray(next) ? (next as unknown[]) : [next];
              }),
            [record],
          )
          .find((found): found is unknown[] => Array.isArray(found) && found.length > 0);
      const over = structuredClone({ ...setup() }) as Setup;
      const record = (over[kind] as { id: string }[]).find((r) => list(r) !== undefined);
      if (!record) throw new Error(`the fixture has no list at ${kind} ${at}`);
      const archive = await written();
      forgeRecord(archive, kind, record.id, (r) => list(r)!.push(list(r)![0]));
      const item = list(record)![0];
      const id = typeof item === "string" ? item : (item as Record<string, string>)[at.slice(cut + 3)];
      const say = { key: "archive.repeated", values: { record: record.id, at, id } };
      expect(await problems(archive), `${kind} ${at}`).toEqual([say]);
      // The writer names each id once, as the product may have kept it twice; it can't tell which of two files is a path's.
      list(record)!.push(item);
      if (at.endsWith("path")) expect(await refusal({ [kind]: over[kind] })).toEqual(say);
      else expect((await readBack(await written({ [kind]: over[kind] })))[kind], `${kind} ${at}`).toEqual(setup()[kind]);
    }
});

test("a plugin and a skill from the skill directory stay marked, so an import needs no list of the directory's own", async () => {
  const { plugins, skills } = await readBack(await written());
  expect(plugins.map((p) => p.source !== "generated" && p.community)).toEqual([false, true, false]);
  expect(skills.map((s) => s.community)).toEqual([true, false]);
  // Never left out: an import can't take one for the workspace's own.
  for (const [kind, id] of [
    ["plugins", "pl2"],
    ["skills", "sk1"],
  ] as const)
    expect(await problems(await unmarked(kind, id))).toEqual([{ key: "archive.record", values: { record: id, at: "community" } }]);
});
async function unmarked(kind: SetupKind, id: string) {
  const archive = await written();
  forgeRecord(archive, kind, id, (r) => delete r.community);
  return archive;
}
