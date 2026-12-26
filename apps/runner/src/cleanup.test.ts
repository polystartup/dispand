import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessEvent, SessionStart } from "@dispand/runner-protocol";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Connection } from "./connection.ts";
import { sendDiskReport } from "./disk.ts";
import type { Sandbox } from "./sandbox/worker.ts";
import { Sessions, type SessionsOptions } from "./sessions.ts";

/** Set, stops a removal partway, as a runner killed there: the path's first file goes, and the removal never ends. */
let killAt: string | undefined;
/** Runs before each removal of a path. */
let beforeRm: ((path: string) => Promise<void>) | undefined;
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const rm: typeof fs.rm = async (path, options) => {
    await beforeRm?.(String(path));
    if (path !== killAt) return fs.rm(path, options);
    await fs.rm(join(path, "src", "a.txt"));
    return new Promise(() => {});
  };
  return { ...fs, rm };
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-06-15T12:00:00Z");
/** When the state files of a `machine` were last written. */
const WRITTEN = new Date(NOW - DAY);

const made: string[] = [];
/** Every line the runner logged. */
let logged: string[] = [];
beforeEach(() => {
  logged = [];
  for (const level of ["log", "error"] as const) vi.spyOn(console, level).mockImplementation((...args) => void logged.push(args.join(" ")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  killAt = undefined;
  beforeRm = undefined;
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

const start = (sessionId: string, runKey: string, resumeCliSessionId?: string): SessionStart => ({
  sessionId,
  harness: "claude-code",
  cwd: { mode: "per-run", runKey },
  systemPrompt: "",
  prompt: "hi",
  expectedOutputs: [],
  interactive: false,
  permissionMode: "default",
  skills: [],
  mcpServers: [],
  ...(resumeCliSessionId === undefined ? {} : { resumeCliSessionId }),
});

/** A runner's root and state, holding run folders last used some days ago (`undefined`: with no record of it). */
async function machine(keepRunsDays: number | undefined, runs: Record<string, number | undefined> = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "cleanup-")));
  made.push(base);
  const root = join(base, "root");
  const state = join(base, "state");
  await mkdir(join(state, "usage"), { recursive: true });
  await mkdir(join(root, "runs"), { recursive: true });
  const ages = Object.entries(runs);
  for (const [key] of ages) {
    await mkdir(join(root, "runs", key, "src"), { recursive: true });
    await writeFile(join(root, "runs", key, "src", "a.txt"), "x".repeat(700_000));
    await mkdir(join(root, "cli", key, "claude-projects"), { recursive: true });
    await writeFile(join(root, "cli", key, "claude-projects", "t.jsonl"), "x".repeat(300_000));
    await writeFile(join(state, "usage", `cli-${key}.json`), "{}");
  }
  await writeFile(join(state, "sessions.json"), JSON.stringify(Object.fromEntries(ages.map(([key]) => [`cli-${key}`, key]))));
  const used = ages.flatMap(([key, days]) => (days === undefined ? [] : [[key, NOW - days * DAY]]));
  await writeFile(join(state, "last-use.json"), JSON.stringify({ runs: Object.fromEntries(used) }));
  // As the runner last wrote them, before the tests' clock.
  for (const name of ["sessions.json", "last-use.json", ...ages.map(([key]) => join("usage", `cli-${key}.json`))])
    await utimes(join(state, name), WRITTEN, WRITTEN);
  const events: [string, HarnessEvent][] = [];
  /** Ends each live session's turn. */
  const release: (() => void)[] = [];
  const fake = ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    async function* script(): AsyncGenerator<SDKMessage> {
      for await (const _ of prompt) break;
      yield { type: "system", subtype: "init", session_id: options!.resume ?? "cli-new" } as SDKMessage;
      await new Promise<void>((done) => release.push(done));
      yield { type: "result", subtype: "success", result: "ok", session_id: "cli-new" } as SDKMessage;
    }
    return Object.assign(script(), { interrupt: async () => undefined, setMcpServers: async () => ({ added: [], removed: [], errors: {} }) });
  };
  const runner = (extra: Partial<SessionsOptions> = {}) =>
    new Sessions(
      { server: "https://dispand.test", roots: [root], allowBypass: false, ...(keepRunsDays === undefined ? {} : { keepRunsDays }) },
      (sessionId, event) => events.push([sessionId, event]),
      { claude: { query: fake as unknown as typeof query }, resumeMap: join(state, "sessions.json"), claudeVersion: "2.1.311", ...extra },
    );
  const kept = () => JSON.parse(readFileSync(join(state, "last-use.json"), "utf8")) as { runs: Record<string, number>; open?: string[]; newest?: number };
  return {
    base,
    root,
    state,
    events,
    release,
    runner,
    /** A runner past the sweep at its start, which removes nothing. */
    swept: async (now = NOW) => {
      const sessions = runner();
      await sessions.cleanUpRuns(now);
      return sessions;
    },
    left: async () => (await readdir(join(root, "runs"))).sort(),
    lastUse: () => kept().runs,
    /** The run keys marked in use, or with no known date. */
    open: () => kept().open,
    /** The newest time on record. */
    newest: () => kept().newest,
  };
}

type Machine = Awaited<ReturnType<typeof machine>>;
/** As on a full disk: these files of the state can't be written, until `free`. */
const block = (m: Machine, names: string[]) => Promise.all(names.map((n) => mkdir(join(m.state, n))));
const free = (m: Machine, names: string[]) => Promise.all(names.map((n) => rm(join(m.state, n), { recursive: true })));
const LAST_USE = ["last-use.json.tmp"];
const BOTH = [...LAST_USE, "sessions.json.tmp"];

test("a run folder unused for longer than keepRunsDays goes, with its transcripts and records; one used since stays whole", async () => {
  const m = await machine(90, { "old-1": 91, "old-2": 400, recent: 89 });
  const sessions = m.runner();
  await sessions.cleanUpRuns(NOW);
  // The sweep at the runner's start removes nothing.
  expect(await m.left()).toEqual(["old-1", "old-2", "recent"]);
  expect(logged).toEqual([]);
  await sessions.cleanUpRuns(NOW);
  expect(await m.left()).toEqual(["recent"]);
  expect(await readdir(join(m.root, "cli"))).toEqual(["recent"]);
  expect(await readdir(join(m.state, "usage"))).toEqual(["cli-recent.json"]);
  expect(JSON.parse(await readFile(join(m.state, "sessions.json"), "utf8"))).toEqual({ "cli-recent": "recent" });
  expect(m.lastUse()).toEqual({ recent: NOW - 89 * DAY });
  expect(logged).toEqual(["Cleanup: removed 2 run folders unused for 90 days (2.0 MB)."]);
});

test("the period is the config's; one folder and one day are said so", async () => {
  const m = await machine(1, { old: 2, today: 0 });
  await (await m.swept()).cleanUpRuns(NOW);
  expect(await m.left()).toEqual(["today"]);
  expect(logged).toEqual(["Cleanup: removed 1 run folder unused for 1 day (1.0 MB)."]);
});

test("a folder with no last use on record is given now, whatever its files' dates, and lives a whole period from there", async () => {
  const m = await machine(90, { before: undefined });
  await m.runner().cleanUpRuns(NOW);
  expect(m.lastUse()).toEqual({ before: NOW });
  expect(((await stat(join(m.state, "last-use.json"))).mode & 0o777).toString(8)).toBe("600");
  // Kept across a restart of the runner.
  const sessions = await m.swept(NOW + 90 * DAY);
  await sessions.cleanUpRuns(NOW + 90 * DAY);
  expect(await m.left()).toEqual(["before"]);
  expect(logged).toEqual([]);
  await sessions.cleanUpRuns(NOW + 90 * DAY + 1);
  expect(await m.left()).toEqual([]);
});

test("records the runner can't read count as none: nothing is removed", async () => {
  const m = await machine(90, { old: 400 });
  for (const text of ["{", "[]", '{"runs":{"old":"1970-01-01"}}']) {
    await writeFile(join(m.state, "last-use.json"), text);
    await utimes(join(m.state, "last-use.json"), WRITTEN, WRITTEN);
    await (await m.swept()).cleanUpRuns(NOW);
    expect(m.lastUse()).toEqual({ old: NOW });
  }
  expect(await m.left()).toEqual(["old"]);
});

test("a resume map the runner can't read removes nothing, says why, and stays as it was", async () => {
  const m = await machine(90, { old: 400 });
  for (const text of ["{", "[]", '{"cli-old":1}']) {
    await writeFile(join(m.state, "sessions.json"), text);
    await (await m.swept()).cleanUpRuns(NOW);
    expect(await m.left()).toEqual(["old"]);
    expect(readFileSync(join(m.state, "sessions.json"), "utf8")).toBe(text);
    expect(logged.at(-1)).toBe("Cleanup: this sweep failed, trying again at the next one: sessions.json can't be read, so no run folder is removed");
  }
});

test("a live session's folder stays however long it runs: marked in use from its start, dated at its end", async () => {
  const m = await machine(90, { run_a: 400 });
  const sessions = await m.swept();
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a", "cli-run_a") });
  await vi.waitFor(() => expect(m.release).toHaveLength(1), { timeout: 20_000 });
  // The date before stays beside the mark.
  expect([m.lastUse(), m.open()]).toEqual([{ run_a: NOW - 400 * DAY }, ["run_a"]]);
  const later = Date.now() + 200 * DAY;
  await sessions.cleanUpRuns(later);
  expect(await m.left()).toEqual(["run_a"]);
  expect(m.open()).toEqual(["run_a"]);
  vi.spyOn(Date, "now").mockReturnValue(later + DAY);
  m.release[0]!();
  await vi.waitFor(() => expect(sessions.ids()).toEqual([]), { timeout: 20_000 });
  expect([m.lastUse(), m.open()]).toEqual([{ run_a: later + DAY }, []]);
});

test("a folder two sessions use is dated once the last one ends", async () => {
  const m = await machine(90, { run_a: 1 });
  const sessions = m.runner();
  for (const id of ["ses_1", "ses_2"]) await sessions.handle({ type: "session.start", start: start(id, "run_a", "cli-run_a") });
  await vi.waitFor(() => expect(m.release).toHaveLength(2), { timeout: 20_000 });
  m.release[0]!();
  await vi.waitFor(() => expect(sessions.ids()).toHaveLength(1), { timeout: 20_000 });
  expect(m.open()).toEqual(["run_a"]);
  m.release[1]!();
  await vi.waitFor(() => expect(sessions.ids()).toEqual([]), { timeout: 20_000 });
  expect(m.open()).toEqual([]);
});

test("a start that fails dates its folder: no mark is left", async () => {
  const m = await machine(90, { run_a: 91 });
  const sessions = await m.swept();
  const before = Date.now();
  // A new session never starts in a folder that is there.
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  expect(m.events).toEqual([["ses_1", expect.objectContaining({ type: "error" })]]);
  expect(m.lastUse().run_a).toBeGreaterThanOrEqual(before);
  expect(m.open()).toEqual([]);
});

test("a use ended with the clock behind has no date until a sweep whose clock is right", async () => {
  const ahead = Date.now() + 10 * DAY;
  const m = await machine(90, { run_a: undefined });
  await writeFile(join(m.state, "last-use.json"), JSON.stringify({ runs: { run_a: ahead } }));
  const sessions = await m.swept();
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a", "cli-run_a") });
  await vi.waitFor(() => expect(m.release).toHaveLength(1), { timeout: 20_000 });
  m.release[0]!();
  await vi.waitFor(() => expect(sessions.ids()).toEqual([]), { timeout: 20_000 });
  await sessions.cleanUpRuns(ahead - DAY);
  expect([m.lastUse(), m.open()]).toEqual([{ run_a: ahead }, ["run_a"]]);
  await sessions.cleanUpRuns(ahead + 100 * DAY);
  expect([m.lastUse(), m.open()]).toEqual([{ run_a: ahead + 100 * DAY }, []]);
  expect(await m.left()).toEqual(["run_a"]);
});

test("a clock set back while a session runs, even to after every date on record, dates nothing", async () => {
  const m = await machine(90, { run_a: 80 });
  const sessions = await m.swept();
  const clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a", "cli-run_a") });
  await vi.waitFor(() => expect(m.release).toHaveLength(1), { timeout: 20_000 });
  clock.mockReturnValue(NOW - 50 * DAY);
  m.release[0]!();
  await vi.waitFor(() => expect(sessions.ids()).toEqual([]), { timeout: 20_000 });
  expect(m.open()).toEqual(["run_a"]);
  // Across a restart too.
  await (await m.swept(NOW + 45 * DAY)).cleanUpRuns(NOW + 45 * DAY);
  expect(await m.left()).toEqual(["run_a"]);
});

test("a folder first seen while the clock is behind has no date until it is right", async () => {
  const m = await machine(90, { recent: 0, unseen: undefined });
  await m.runner().cleanUpRuns(NOW - 200 * DAY);
  expect([m.lastUse(), m.open()]).toEqual([{ recent: NOW }, ["unseen"]]);
  await (await m.swept()).cleanUpRuns(NOW);
  expect([m.lastUse(), m.open()]).toEqual([{ recent: NOW, unseen: NOW }, []]);
  expect(await m.left()).toEqual(["recent", "unseen"]);
});

test("a sweep that can't save the last uses removes nothing", async () => {
  const m = await machine(90, { old: 91 });
  const sessions = await m.swept();
  await block(m, LAST_USE);
  await sessions.cleanUpRuns(NOW);
  expect(await m.left()).toEqual(["old"]);
  await free(m, LAST_USE);
  await sessions.cleanUpRuns(NOW);
  expect(await m.left()).toEqual([]);
});

test("a resume refused as its use can't be saved keeps its folder while the runner runs, then dates it", async () => {
  const m = await machine(90, { run_a: 91 });
  const sessions = await m.swept();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  await block(m, LAST_USE);
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a", "cli-run_a") });
  await free(m, LAST_USE);
  await sessions.cleanUpRuns(NOW);
  expect(await m.left()).toEqual(["run_a"]);
  expect([m.lastUse(), m.open()]).toEqual([{ run_a: NOW }, []]);
});

test("a resume of a removed folder, or of one being removed, says it can't resume", async () => {
  const m = await machine(90, { run_a: 91 });
  const sessions = await m.swept();
  const sweep = sessions.cleanUpRuns(NOW);
  // As soon as its removal has begun, and once it is over.
  await vi.waitFor(() => expect(existsSync(join(m.root, "runs", "run_a", "src", "a.txt"))).toBe(false), { timeout: 20_000, interval: 0 });
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a", "cli-run_a") });
  await sweep;
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_a", "cli-run_a") });
  expect(m.events.map(([id, e]) => [id, e.type === "error" && e.kind])).toEqual([
    ["ses_1", "cannot-resume"],
    ["ses_2", "cannot-resume"],
  ]);
  expect(await m.left()).toEqual([]);
});

const BEING_REMOVED = { type: "error", message: "this run's folder is being removed: try again" };

test("a new session on a run key being removed, its folder already gone, is refused; tried again after, it keeps its folder", async () => {
  const m = await machine(90, { run_a: 91 });
  const folder = join(m.root, "runs", "run_a");
  await rm(folder, { recursive: true });
  const sessions = await m.swept();
  beforeRm = async (path) => {
    if (path === folder) await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  };
  await sessions.cleanUpRuns(NOW);
  expect(m.events).toEqual([["ses_1", BEING_REMOVED]]);
  expect(sessions.ids()).toEqual([]);
  // Refused before its mark: the key's record went with the rest.
  expect([m.lastUse(), m.open()]).toEqual([{}, []]);
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_a") });
  await sessions.cleanUpRuns(NOW);
  expect(sessions.ids()).toEqual(["ses_2"]);
  expect(await m.left()).toEqual(["run_a"]);
});

test("a new session in a worker, between the removals of its key's folder and transcripts, is refused; tried again after, its transcripts stay", async () => {
  const m = await machine(90, { run_a: 91 });
  const transcripts = join(m.root, "cli", "run_a");
  const worker = async (_workspace: string, cliHome: string) => {
    await mkdir(join(cliHome, "claude-projects"), { recursive: true });
    await writeFile(join(cliHome, "claude-projects", "new.jsonl"), "new");
    return { launch: undefined, claudeConfigDir: "/x", codexHome: "/y", remove: async () => {}, outOfMemory: async () => undefined };
  };
  const sessions = m.runner({ sandbox: { runtime: "runsc", worker } as unknown as Sandbox });
  await sessions.cleanUpRuns(NOW);
  beforeRm = async (path) => {
    if (path === transcripts) await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  };
  await sessions.cleanUpRuns(NOW);
  expect(m.events).toEqual([["ses_1", BEING_REMOVED]]);
  expect(existsSync(transcripts)).toBe(false);
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_a") });
  await sessions.cleanUpRuns(NOW);
  expect(sessions.ids()).toEqual(["ses_2"]);
  expect(existsSync(join(transcripts, "claude-projects", "new.jsonl"))).toBe(true);
});

test("a run folder whose files couldn't be removed goes at the next sweep", async () => {
  const m = await machine(90, { run_a: 91 });
  const sessions = await m.swept();
  let tries = 0;
  beforeRm = async (path) => {
    if (path.includes("run_a") && !tries++) throw new Error("EBUSY");
  };
  await sessions.cleanUpRuns(NOW);
  expect(await m.left()).toEqual(["run_a"]);
  await sessions.cleanUpRuns(NOW);
  expect(await m.left()).toEqual([]);
});

test("a runner stopped partway through a removal can't resume in what is left; its next sweep removes the rest", async () => {
  const m = await machine(90, { run_a: 91 });
  killAt = join(m.root, "runs", "run_a");
  void (await m.swept()).cleanUpRuns(NOW);
  await vi.waitFor(() => expect(existsSync(join(m.root, "runs", "run_a", "src", "a.txt"))).toBe(false), { timeout: 20_000 });
  expect(await m.left()).toEqual(["run_a"]);
  killAt = undefined;
  // Started again on what the stopped one left.
  const restarted = await m.swept();
  await restarted.handle({ type: "session.start", start: start("ses_1", "run_a", "cli-run_a") });
  expect(m.events).toEqual([["ses_1", expect.objectContaining({ type: "error", kind: "cannot-resume" })]]);
  await restarted.cleanUpRuns(NOW);
  expect(await m.left()).toEqual([]);
});

test("a session whose use can't be saved is refused, and no folder goes meanwhile, across a restart", async () => {
  const m = await machine(90, { run_a: 91 });
  await block(m, LAST_USE);
  const sessions = m.runner();
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a", "cli-run_a") });
  await sessions.handle({ type: "session.start", start: start("ses_2", "run_b") });
  // Not `cannot-resume`: the conversation is still here, and resumes once the disk has room.
  const refused = {
    type: "error",
    message:
      "can't start: this runner can't save when its run folders were last used (its log says why). Free some space, then try again before you restart the runner.",
  };
  expect(m.events).toEqual([
    ["ses_1", refused],
    ["ses_2", refused],
  ]);
  expect(sessions.ids()).toEqual([]);
  await free(m, LAST_USE);
  await m.runner().cleanUpRuns(NOW);
  expect(await m.left()).toEqual(["run_a"]);
  expect(existsSync(join(m.root, "runs", "run_a", "src", "a.txt"))).toBe(true);
});

test("a session's end whose use can't be saved ends all the same, and its folder outlives the next sweeps", async () => {
  const m = await machine(90);
  const sessions = m.runner();
  await sessions.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await vi.waitFor(() => expect(m.release).toHaveLength(1), { timeout: 20_000 });
  await block(m, LAST_USE);
  m.release[0]!();
  await vi.waitFor(() => expect(sessions.ids()).toEqual([]), { timeout: 20_000 });
  expect(m.events.at(-1)).toEqual(["ses_1", expect.objectContaining({ type: "result" })]);
  expect(logged).toContainEqual(expect.stringMatching(/ended: succeeded$/));
  await free(m, LAST_USE);
  // The mark its start saved is still there, and is what a runner started again reads.
  expect(m.open()).toEqual(["run_a"]);
  const later = Date.now() + 100 * DAY;
  await (await m.swept(later)).cleanUpRuns(later);
  expect(await m.left()).toEqual(["run_a"]);
  expect(m.lastUse()).toEqual({ run_a: later });
});

test("a link in runs/ is removed once unused, never what it points to; a link inside a run folder likewise", async () => {
  const m = await machine(90, { old: 91 });
  const outside = join(m.base, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "keep.txt"), "mine");
  await symlink(outside, join(m.root, "runs", "linked"));
  await symlink(outside, join(m.root, "runs", "old", "inner"));
  // First seen now.
  const sessions = await m.swept();
  await sessions.cleanUpRuns(NOW);
  expect(await m.left()).toEqual(["linked"]);
  await sessions.cleanUpRuns(NOW + 91 * DAY);
  expect(await m.left()).toEqual([]);
  expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("mine");
});

test.each(["runs", "cli"])("a %s folder that is itself a link is never swept", async (name) => {
  const m = await machine(90, { old: 400 });
  const outside = join(m.base, "outside");
  await mkdir(join(outside, "old"), { recursive: true });
  await writeFile(join(outside, "old", "keep.txt"), "mine");
  await rm(join(m.root, name), { recursive: true });
  await symlink(outside, join(m.root, name));
  await (await m.swept()).cleanUpRuns(NOW);
  expect(existsSync(join(outside, "old", "keep.txt"))).toBe(true);
  expect(existsSync(join(m.root, name === "runs" ? "cli" : "runs", "old"))).toBe(true);
  const failed = expect.stringMatching(/^Cleanup: this sweep failed/);
  expect(logged).toEqual([failed, failed]);
  expect(logged.join()).not.toContain(m.base);
});

test("a root replaced by a link after the runner started is never swept, nor where it leads", async () => {
  const m = await machine(90, { old: 400 });
  const sessions = await m.swept();
  const outside = join(m.base, "outside");
  for (const dir of ["runs", "cli"]) await mkdir(join(outside, dir, "old"), { recursive: true });
  await writeFile(join(outside, "runs", "old", "keep.txt"), "mine");
  await rename(m.root, join(m.base, "moved"));
  await symlink(outside, m.root);
  await sessions.cleanUpRuns(NOW);
  expect(existsSync(join(outside, "runs", "old", "keep.txt"))).toBe(true);
  expect(existsSync(join(m.base, "moved", "runs", "old"))).toBe(true);
  expect(logged.at(-1)).toMatch(/^Cleanup: this sweep failed/);
  expect(logged.join()).not.toContain(m.base);
});

test("a file in runs/, a name that is no run key, and a record naming a path are left alone", async () => {
  const m = await machine(90);
  await writeFile(join(m.root, "runs", "notes"), "mine");
  await mkdir(join(m.root, "runs", "my folder"));
  await mkdir(join(m.root, "other"));
  const old = NOW - 400 * DAY;
  await writeFile(join(m.state, "last-use.json"), JSON.stringify({ runs: { notes: old, "my folder": old, "../other": old, ".": old, "..": old } }));
  await (await m.swept()).cleanUpRuns(NOW);
  expect(await m.left()).toEqual(["my folder", "notes"]);
  expect(existsSync(join(m.root, "other"))).toBe(true);
  expect(logged).toEqual([]);
});

test.each([undefined, 0])("off (keepRunsDays %s), nothing is removed: what would go is counted and said once a day at most, across restarts", async (keep) => {
  const m = await machine(keep, { "old-1": 91, "old-2": 400, recent: 1 });
  const said =
    "Cleanup is off: 2 run folders (2.0 MB) were last used more than 90 days ago. Set keepRunsDays in config.json to remove them (0 keeps everything).";
  await m.runner().cleanUpRuns(NOW);
  await m.runner().cleanUpRuns(NOW + 60_000);
  expect(logged).toEqual([said]);
  await m.runner().cleanUpRuns(NOW + DAY);
  expect(logged).toEqual([said, said]);
  expect(await m.left()).toEqual(["old-1", "old-2", "recent"]);
  expect(await readdir(join(m.root, "cli"))).toHaveLength(3);
  expect(await readdir(join(m.state, "usage"))).toHaveLength(3);
});

test("off with nothing old enough, it says nothing", async () => {
  const m = await machine(undefined, { recent: 89 });
  await m.runner().cleanUpRuns(NOW);
  expect(logged).toEqual([]);
});

test("a folder that can't be removed is counted, never named, and the others still go; it is tried again", async () => {
  const m = await machine(90, { bad: 91, good: 91 });
  // Its usage record can't be removed as a file.
  await rm(join(m.state, "usage", "cli-bad.json"));
  await mkdir(join(m.state, "usage", "cli-bad.json"));
  const sessions = await m.swept();
  await sessions.cleanUpRuns(NOW);
  expect(existsSync(join(m.root, "runs", "good"))).toBe(false);
  expect(m.lastUse()).toEqual({ bad: NOW - 91 * DAY });
  expect(logged).toEqual([
    "Cleanup: removed 1 run folder unused for 90 days (1.0 MB).",
    "Cleanup: couldn't remove everything of 1 run folder, trying again at the next sweep.",
  ]);
  await rm(join(m.state, "usage", "cli-bad.json"), { recursive: true });
  await sessions.cleanUpRuns(NOW);
  expect(m.lastUse()).toEqual({});
  expect(JSON.parse(await readFile(join(m.state, "sessions.json"), "utf8"))).toEqual({});
});

test("refused resume, disk has room again, restart: folder kept", async () => {
  const m = await machine(90, { run_a: 91 });
  await block(m, BOTH);
  await m.runner().handle({ type: "session.start", start: start("ses_1", "run_a", "cli-run_a") });
  expect(m.events[0]![1]).toMatchObject({ message: expect.stringContaining("can't save") });
  await free(m, BOTH);
  await m.runner().cleanUpRuns(NOW);
  expect(await m.left()).toEqual(["run_a"]);
});
test("only last-use.json can't be saved, restart: folder kept", async () => {
  const m = await machine(90, { run_a: 91 });
  await block(m, LAST_USE);
  await m.runner().handle({ type: "session.start", start: start("ses_1", "run_a", "cli-run_a") });
  expect(m.events[0]![1]).toMatchObject({ message: expect.stringContaining("can't save") });
  await m.runner().cleanUpRuns(NOW);
  expect(await m.left()).toEqual(["run_a"]);
});
test.each([1, 90])("a live session's sweeps and end can't be saved, then restart: folder kept (keep %s)", async (keep) => {
  const m = await machine(keep);
  const s = m.runner();
  const t0 = Date.now();
  await s.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await vi.waitFor(() => expect(m.release).toHaveLength(1), { timeout: 20_000 });
  await block(m, LAST_USE);
  const clock = vi.spyOn(Date, "now").mockReturnValue(t0 + keep * DAY);
  await s.cleanUpRuns();
  m.release[0]!();
  await vi.waitFor(() => expect(s.ids()).toEqual([]), { timeout: 20_000 });
  expect(m.events.at(-1)![1].type).toBe("result");
  await free(m, LAST_USE);
  clock.mockReturnValue(t0 + keep * DAY + 60_000); // one minute after it ended
  await (await m.swept(Date.now())).cleanUpRuns();
  expect(await m.left()).toEqual(["run_a"]);
});
test("runner killed during a live session, back a minute later (keep 1): folder kept", async () => {
  const m = await machine(1);
  const s = m.runner();
  const t0 = Date.now();
  await s.handle({ type: "session.start", start: start("ses_1", "run_a") });
  await vi.waitFor(() => expect(m.release).toHaveLength(1), { timeout: 20_000 });
  const back = t0 + DAY + 60_000;
  await (await m.swept(back)).cleanUpRuns(back);
  expect(await m.left()).toEqual(["run_a"]);
});
test("first sweep with the clock behind and nothing on record, then corrected: folder kept", async () => {
  const m = await machine(90, { run_a: undefined });
  await (await m.swept(NOW - 200 * DAY)).cleanUpRuns(NOW - 200 * DAY);
  expect([m.lastUse(), m.open()]).toEqual([{}, ["run_a"]]);
  await (await m.swept()).cleanUpRuns(NOW);
  expect(m.lastUse()).toEqual({ run_a: NOW });
  expect(await m.left()).toEqual(["run_a"]);
});
test("nothing on record and the clock behind a session's usage record, the newest of the state: folder kept once corrected", async () => {
  const m = await machine(5, { run_a: undefined });
  await rm(join(m.state, "last-use.json"));
  const [old, used] = [new Date(NOW - 11 * DAY), new Date(NOW - 60 * 60 * 1000)];
  await utimes(join(m.state, "sessions.json"), old, old);
  await utimes(join(m.state, "usage", "cli-run_a.json"), used, used);
  const sessions = await m.swept(NOW - 10 * DAY);
  expect(m.open()).toEqual(["run_a"]);
  await sessions.cleanUpRuns(NOW + DAY);
  expect(await m.left()).toEqual(["run_a"]);
});
test("used while the clock is behind, corrected after: kept 11 days after that use", async () => {
  const m = await machine(90, { run_a: 80 });
  const s = await m.swept();
  const clock = vi.spyOn(Date, "now").mockReturnValue(NOW - 100 * DAY);
  await s.handle({ type: "session.start", start: start("ses_1", "run_a", "cli-run_a") });
  await vi.waitFor(() => expect(m.release).toHaveLength(1), { timeout: 20_000 });
  m.release[0]!();
  await vi.waitFor(() => expect(s.ids()).toEqual([]), { timeout: 20_000 });
  clock.mockReturnValue(NOW + 11 * DAY);
  await s.cleanUpRuns();
  expect(await m.left()).toEqual(["run_a"]);
});

const KEEP = 3;
const KEYS = ["a", "b", "c"];
/** A sequence's random numbers, the same for a same seed (mulberry32). */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const MOVES = [
  ...["resume", "resume", "new", "end", "end", "sweep", "sweep", "sweep", "resume-in-sweep", "new-in-removal", "new-in-removal"],
  ...["kill", "block", "free", "free", "tick", "tick", "tick", "behind", "right", "right", "ahead"],
];
const tick = () => new Promise((done) => setImmediate(done));

/**
 * Runs one random sequence of what happens to a runner, on a simulated clock, and returns each folder (or its transcripts)
 * removed while live, within KEEP days of a use, or after a refused start this runner still remembers. Its limits stay out
 * (docs/security/sessions.md): a restart after a refused start, a clock wrong but later than every time on record, two processes on one config.
 */
async function sequence(seed: number, stats: Record<string, number>): Promise<string[]> {
  const count = (what: string) => (stats[what] = (stats[what] ?? 0) + 1);
  const r = random(seed);
  const pick = <T>(from: T[]) => from[Math.floor(r() * from.length)]!;
  const m = await machine(KEEP, { a: undefined, b: undefined, c: undefined });
  await rm(join(m.state, "last-use.json"));
  /** The right time, and how far the machine's clock is from it. */
  let real = Date.now() + DAY;
  let off = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => real + off);
  /** Each folder there, with its last use. */
  const used = new Map(KEYS.map((key) => [key, real]));
  let live: { id: string; key: string; end: () => void }[] = [];
  let refused = new Map<string, number>();
  let ids = 0;
  const blocked = new Set<string>();
  const broken: string[] = [];
  const log: string[] = [];
  const recorded = () => {
    try {
      return m.newest() ?? 0;
    } catch {
      return 0;
    }
  };
  // Behind only while behind every time on record.
  const correct = () => {
    if (off < 0 && real + off >= recorded()) off = 0;
  };
  const check = () => {
    for (const [key, at] of used) {
      if (["runs", "cli"].every((dir) => existsSync(join(m.root, dir, key)))) continue;
      count("removed");
      const isLive = live.some((l) => l.key === key);
      if (isLive || real - Math.max(at, refused.get(key) ?? 0) <= KEEP * DAY)
        broken.push(
          `seed ${seed}: ${key} removed, live ${isLive}, refused ${refused.has(key)}, used ${((real - at) / DAY).toFixed(2)} days ago: ${log.join(" ")}`,
        );
      used.delete(key);
    }
  };
  const begin = async (key: string, resume?: string) => {
    const id = `ses_${ids++}`;
    const n = m.release.length;
    await sessions.handle({ type: "session.start", start: start(id, key, resume) });
    if (!sessions.ids().includes(id)) {
      const why = JSON.stringify(m.events.at(-1));
      if (why.includes("being removed")) count("refused, being removed");
      if (!why.includes("can't save")) return;
      count("refused, not saved");
      refused.set(key, real);
      return;
    }
    // Its CLI's transcripts, as its worker keeps them.
    await mkdir(join(m.root, "cli", key), { recursive: true });
    refused.delete(key);
    used.set(key, real);
    while (m.release.length === n && sessions.ids().includes(id)) await tick();
    // A new one ended at once, as its CLI session couldn't be recorded: the folder it made went with it, no conversation in it.
    if (m.release.length === n) return void used.delete(key);
    count(resume ? "resumed" : "new");
    live.push({ id, key, end: m.release[n]! });
  };
  /** A sweep, with what happens meanwhile. Not with the clock ahead: a wrong clock that passes for right. */
  const sweep = async (meanwhile = async () => {}) => {
    if (off > 0) return;
    const swept = sessions.cleanUpRuns();
    await meanwhile();
    await swept;
    check();
    correct();
  };

  let sessions = m.runner();
  if (r() < 0.5) {
    // Its first start: the clock behind, nothing on record, and only `usage/` tells of the last uses.
    count("first start behind");
    const [old, recent] = [new Date(real - 30 * DAY), new Date(real - DAY / 24)];
    await utimes(join(m.state, "sessions.json"), old, old);
    for (const key of KEYS) await utimes(join(m.state, "usage", `cli-${key}.json`), recent, recent);
    off = -(KEEP + 1 + r() * 20) * DAY;
    log.push(`first-start${(off / DAY).toFixed(1)}`);
    sessions = m.runner();
    await sweep();
    off = 0;
  }
  for (let i = 0; i < 60; i++) {
    const move = pick(MOVES);
    const key = pick(KEYS);
    log.push(`${move}:${key}`);
    if (move === "tick") {
      real += r() * 2 * DAY;
      for (const l of live) used.set(l.key, real);
      correct();
    } else if (move === "resume" && used.has(key)) await begin(key, `cli-${key}`);
    else if (move === "new") await begin(key);
    else if (move === "end" && live.length > 0) {
      const [l] = live.splice(Math.floor(r() * live.length), 1);
      used.set(l!.key, real);
      l!.end();
      while (sessions.ids().includes(l!.id)) await tick();
    } else if (move === "sweep") await sweep();
    else if (move === "resume-in-sweep" && used.has(key)) {
      await sweep(async () => {
        for (let turns = Math.floor(r() * 25); turns > 0; turns--) await tick();
        await begin(key, `cli-${key}`);
      });
    } else if (move === "new-in-removal") {
      // On the first key this sweep removes, before its folder goes or between it and its transcripts.
      const dir = pick(["runs", "cli"]);
      beforeRm = async (path) => {
        const removed = KEYS.find((k) => path === join(m.root, dir, k));
        if (!removed) return;
        beforeRm = undefined;
        await begin(removed);
      };
      await sweep();
      beforeRm = undefined;
    } else if (move === "kill") {
      for (const l of live) used.set(l.key, real);
      live = [];
      refused = new Map();
      correct();
      sessions = m.runner();
    } else if (move === "block") {
      const name = pick(BOTH);
      if (!blocked.has(name)) await block(m, [name]);
      blocked.add(name);
    } else if (move === "free") {
      await free(m, [...blocked]);
      blocked.clear();
    } else if (move === "behind" && recorded() > 0) off = Math.min(0, recorded() - real - (0.01 + r() * 20) * DAY);
    else if (move === "ahead") off = r() * 5 * DAY;
    else if (move === "right") off = 0;
    log[log.length - 1] += `@${((real / DAY) % 1000).toFixed(1)}${off ? `${off > 0 ? "+" : ""}${(off / DAY).toFixed(1)}` : ""}`;
  }
  clock.mockRestore();
  await rm(m.base, { recursive: true, force: true });
  return broken;
}

test("no folder goes while live, within the period of a use, or after a refused start, whatever the order of events", async () => {
  // Locally, more sequences or others: SEEDS=2000 FROM=1000 pnpm --filter @dispand/runner exec vitest run src/cleanup.test.ts -t "order of events"
  const [seeds, from] = [Number(process.env.SEEDS ?? 40), Number(process.env.FROM ?? 0)];
  const stats: Record<string, number> = {};
  const broken: string[] = [];
  for (let seed = from; seed < from + seeds; seed++) broken.push(...(await sequence(seed, stats)));
  expect(broken).toEqual([]);
  // The fixed seeds reach everything the sequences are for.
  if (seeds >= 40)
    expect(Object.keys(stats).sort()).toEqual(["first start behind", "new", "refused, being removed", "refused, not saved", "removed", "resumed"]);
}, 600_000);

test("each sweep sums what the run folders left hold, without their transcripts, cleanup on or off; one that fails keeps the last sum", async () => {
  const on = await machine(90, { old: 91, recent: 1, today: 0 });
  const runner = on.runner();
  expect(runner.runsBytes).toBeNull();
  // The sweep at the runner's start removes nothing, and sums all the same.
  await runner.cleanUpRuns(NOW);
  expect(runner.runsBytes).toBe(2_100_000);
  await runner.cleanUpRuns(NOW);
  expect(runner.runsBytes).toBe(1_400_000);
  await rm(join(on.root, "runs"), { recursive: true });
  await symlink(on.state, join(on.root, "runs"));
  await runner.cleanUpRuns(NOW);
  expect(runner.runsBytes).toBe(1_400_000);
  const off = (await machine(undefined, { old: 91, recent: 1 })).runner();
  await off.cleanUpRuns(NOW);
  expect(off.runsBytes).toBe(1_400_000);
});

test("a runner that has just started reports its run folders as not measured, then what its first sweep sums", async () => {
  const m = await machine(90, { recent: 1 });
  const runner = m.runner();
  const said: unknown[] = [];
  const conn = { reply: (msg: unknown) => said.push(msg) } as unknown as Connection;
  const report = () => sendDiskReport({ server: "https://dispand.test", roots: [m.root], allowBypass: false, keepRunsDays: 90 }, runner, conn);
  await report();
  await runner.cleanUpRuns(NOW);
  await report();
  expect(said).toEqual([
    expect.objectContaining({ type: "runner.disk", runsBytes: null }),
    expect.objectContaining({ type: "runner.disk", runsBytes: 700_000 }),
  ]);
});
