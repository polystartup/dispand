import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachmentPath, type HarnessEvent, type SessionStart } from "@dispand/runner-protocol";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import type { Sandbox, Worker } from "./sandbox/worker.ts";
import { GRANT_ENDED, PERSONAL_NEEDS_GVISOR, RUNNER_REVOKED, Sessions, type SessionsOptions } from "./sessions.ts";
import { GrantChecks } from "./subscriptions/relay.ts";

// A personal start's refusals and its grant's end before launch, on a stand-in sandbox. Its worker,
// relay and teardown on real gVisor: `test/sandbox/relay.test.ts`.
const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const credential = { read: async () => ({ authorization: "Bearer x" }), renew: async () => undefined };

async function setup(o: { runtime?: string; personal?: boolean; worker?: () => Promise<void>; planLimits?: SessionsOptions["planLimits"] } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "grants-")));
  made.push(base);
  const events: [string, HarnessEvent][] = [];
  const launched = vi.fn();
  const removed = vi.fn(async () => undefined);
  const sandbox = {
    runtime: o.runtime ?? "runsc",
    worker: async (_ws: string, _cli: string, _ro: string[], opts: { relay?: unknown }) => {
      expect(opts.relay).toBeTypeOf("function");
      await o.worker?.();
      return {
        claudeConfigDir: "/c",
        codexHome: "/x",
        relayUrl: "http://relay",
        launch: launched,
        probe: launched,
        command: launched,
        remove: removed,
      } as unknown as Worker;
    },
  } as unknown as Sandbox;
  // Dispand answers each check of the grant with a fresh deadline.
  const asked = vi.fn((msg: { askId: string }) => {
    checks.checked({ type: "grant.checked", askId: msg.askId, ttlMs: GRANT.ttlMs });
    return true;
  });
  const checks: GrantChecks = new GrantChecks(asked);
  const personal: SessionsOptions["personal"] = {
    checks,
    credential: (_h, id) => (id === "enrollment-1" ? credential : undefined),
  };
  const sessions = new Sessions({ server: "https://dispand.test", roots: [join(base, "root")], allowBypass: false }, (id, e) => events.push([id, e]), {
    sandbox,
    skills: { server: "https://dispand.test", token: "rt_1", stateDir: join(base, "state") },
    codex: { codexPath: "codex", env: {}, version: "0.169.0" },
    claudeVersion: "2.1.326",
    resumeMap: join(base, "sessions.json"),
    ...(o.personal === false ? {} : { personal }),
    ...(o.planLimits ? { planLimits: o.planLimits } : {}),
  });
  return { sessions, events, launched, removed, asked };
}

const start = (grant: SessionStart["grant"], harness: SessionStart["harness"] = "codex"): SessionStart => ({
  sessionId: "s1",
  harness,
  cwd: { mode: "per-run", runKey: "r1" },
  systemPrompt: "",
  prompt: "hi",
  expectedOutputs: [],
  interactive: true,
  permissionMode: "default",
  skills: [],
  mcpServers: [],
  ...(harness === "codex" ? { model: "m" } : {}),
  ...(grant ? { grant } : {}),
});
const GRANT = { id: "grant-1", enrollmentId: "enrollment-1", ttlMs: 60_000 };
const errors = (events: [string, HarnessEvent][]) => events.flatMap(([, e]) => (e.type === "error" ? [e.message] : []));

test.each([
  ["no personal mode", { personal: false }, start(GRANT), PERSONAL_NEEDS_GVISOR],
  ["runc", { runtime: "runc" }, start(GRANT), PERSONAL_NEEDS_GVISOR],
  ["Claude Code under runc", { runtime: "runc" }, start(GRANT, "claude-code"), PERSONAL_NEEDS_GVISOR],
  ["Claude Code, no personal mode", { personal: false }, start(GRANT, "claude-code"), PERSONAL_NEEDS_GVISOR],
  [
    "Claude Code, an enrollment this runner doesn't hold",
    {},
    start({ ...GRANT, enrollmentId: "enrollment-2" }, "claude-code"),
    "this runner holds no such enrollment: enroll the subscription again",
  ],
  [
    "an enrollment this runner doesn't hold",
    {},
    start({ ...GRANT, enrollmentId: "enrollment-2" }),
    "this runner holds no such enrollment: enroll the subscription again",
  ],
])("a grant is refused with %s, before any worker", async (_name, options, s, message) => {
  const { sessions, events, launched } = await setup(options);
  await sessions.handle({ type: "session.start", start: s });
  expect(errors(events)).toEqual([message]);
  expect(launched).not.toHaveBeenCalled();
});

test("a personal start whose files are fetched past its grant's first deadline still launches: its relay renews the grant meanwhile", async () => {
  // The relay's clocks and ticker only: the run folder and the file's write are real.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date", "performance"] });
  onTestFinished(() => void vi.useRealTimers());
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const fetched = vi.fn(async () => {
    await held;
    return new Response("PNGDATA");
  });
  vi.stubGlobal("fetch", fetched);
  onTestFinished(() => void vi.unstubAllGlobals());
  const { sessions, events, launched, asked } = await setup();
  // Its CLI can't run here: launched, it fails at once.
  launched.mockImplementation(() => {
    throw new Error("no CLI here");
  });
  const path = attachmentPath("att_1", "a.png");
  const started = sessions.handle({ type: "session.start", start: { ...start(GRANT), prompt: `Look at ${path}`, files: [{ attachmentId: "att_1", path }] } });
  await vi.waitFor(() => expect(fetched).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(2 * GRANT.ttlMs);
  release();
  await started;
  expect(errors(events)).not.toContain(GRANT_ENDED);
  expect(launched).toHaveBeenCalled();
  expect(asked).toHaveBeenCalled();
});

test("a personal start stopped while it fetches its files never makes its worker or launches, fetches no other, and is said ended", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const fetched = vi.fn(async () => {
    await held;
    return new Response("PNGDATA");
  });
  vi.stubGlobal("fetch", fetched);
  onTestFinished(() => void vi.unstubAllGlobals());
  const made = vi.fn(async () => undefined);
  const { sessions, events, launched, removed } = await setup({ worker: made });
  const files = ["att_1", "att_2"].map((id) => ({ attachmentId: id, path: attachmentPath(id, "a.png") }));
  const begun = start(GRANT);
  const started = sessions.handle({ type: "session.start", start: { ...begun, prompt: "Look", files } });
  await vi.waitFor(() => expect(fetched).toHaveBeenCalled());
  const stopped = sessions.handle({ type: "session.stop", sessionId: begun.sessionId });
  release();
  await started;
  await stopped;
  expect(fetched).toHaveBeenCalledTimes(1);
  // Stopped before its worker was made: none is, so none is removed.
  expect(made).not.toHaveBeenCalled();
  expect(removed).not.toHaveBeenCalled();
  expect(launched).not.toHaveBeenCalled();
  expect(events.map(([, e]) => e.type)).toContain("session-ended");
  expect(errors(events)).toEqual([]);
});

test("a grant that ends before its relay is reserved never launches", async () => {
  const { sessions, events, launched } = await setup();
  const started = sessions.handle({ type: "session.start", start: start(GRANT) });
  sessions.endGrant("grant-1");
  await started;
  expect(errors(events)).toEqual([GRANT_ENDED]);
  expect(launched).not.toHaveBeenCalled();
});

test("a grant that ends while its worker is set up never launches, and an ended grant never starts again", async () => {
  let release!: () => void;
  const ready = new Promise<void>((r) => (release = r));
  const held: { sessions?: Sessions } = {};
  const setupDone = await setup({
    worker: async () => {
      held.sessions!.endGrant("grant-1");
      await ready;
    },
  });
  const sessions = (held.sessions = setupDone.sessions);
  const started = sessions.handle({ type: "session.start", start: start(GRANT) });
  release();
  await started;
  expect(errors(setupDone.events)).toEqual([GRANT_ENDED]);
  expect(setupDone.launched).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(setupDone.removed).toHaveBeenCalled());
  await sessions.handle({ type: "session.start", start: { ...start(GRANT), sessionId: "s2" } });
  expect(errors(setupDone.events)).toEqual([GRANT_ENDED, GRANT_ENDED]);
});

test("a permission update while a grant's start waits for its run's previous worker narrows that start", async () => {
  const { sessions } = await setup();
  // The run's previous worker, retiring: its teardown isn't confirmed yet.
  let gone!: () => void;
  (sessions as unknown as { grantRuns: Map<string, Promise<unknown>> }).grantRuns.set("r1", new Promise<void>((r) => (gone = r)));
  const s = { ...start(GRANT), mcpServers: [{ type: "runner" as const, name: "notes", tool: "notes", unasked: ["note"] }] };
  const started = sessions.handle({ type: "session.start", start: s });
  await vi.waitFor(() => expect((sessions as unknown as { starting: Map<string, unknown> }).starting.has("s1")).toBe(true));
  await sessions.handle({ type: "session.permissions", sessionId: "s1", servers: [] });
  expect(s.mcpServers).toEqual([]);
  // Its grant ends before the wait is over: it never launches (the stand-in sandbox runs nothing).
  sessions.endGrant("grant-1");
  gone();
  await started;
});

test("a session whose next start was taken while its former worker goes isn't said ended by that one: it is still here", async () => {
  const { sessions, events, removed } = await setup();
  let gone!: () => void;
  removed.mockImplementationOnce(() => new Promise<undefined>((r) => (gone = () => r(undefined))));
  const query = vi.fn(({ options }: { options: { abortController: AbortController } }) =>
    Object.assign(
      (async function* () {
        yield { type: "system", subtype: "init", session_id: "cli-1" };
        await new Promise((r) => options.abortController.signal.addEventListener("abort", r));
      })(),
      { interrupt: vi.fn(), setMcpServers: vi.fn(async () => ({ added: [], removed: [], errors: {} })) },
    ),
  );
  (sessions as unknown as { options: SessionsOptions }).options.claude = { query } as never;
  await sessions.receive({ type: "session.start", n: 1, start: start(GRANT, "claude-code") });
  await vi.waitFor(() => expect(events.some(([, e]) => e.type === "cli-session")).toBe(true));
  sessions.endGrant("grant-1");
  await vi.waitFor(() => expect(gone).toBeTypeOf("function"));
  const next = sessions.receive({ type: "session.start", n: 2, start: { ...start({ ...GRANT, id: "grant-2" }, "claude-code"), resumeCliSessionId: "cli-1" } });
  gone();
  await next;
  await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2));
  expect(events.filter(([, e]) => e.type === "session-ended")).toEqual([]);
  expect(sessions.listed()).toEqual([{ id: "s1", received: 2 }]);
  await sessions.receive({ type: "session.stop", sessionId: "s1" });
  await vi.waitFor(() => expect(events.at(-1)).toEqual(["s1", { type: "session-ended" }]));
});

test("a revocation while a grant's start waits for its run's previous worker cancels that start: it never launches", async () => {
  const { sessions, events, launched } = await setup();
  let gone!: () => void;
  (sessions as unknown as { grantRuns: Map<string, Promise<unknown>> }).grantRuns.set("r1", new Promise<void>((r) => (gone = r)));
  const started = sessions.handle({ type: "session.start", start: start(GRANT) });
  await vi.waitFor(() => expect((sessions as unknown as { starting: Map<string, unknown> }).starting.has("s1")).toBe(true));
  sessions.disconnected(true);
  gone();
  await started;
  expect(errors(events)).toEqual([RUNNER_REVOKED]);
  expect(launched).not.toHaveBeenCalled();
});

test("a start revoked while it waits for its run's previous worker sets nothing up: no fetch, no run folder, no worker", async () => {
  const made = vi.fn(async () => undefined);
  const { sessions, events, launched } = await setup({ worker: made });
  const fetched = vi.fn(async () => []);
  const options = (sessions as unknown as { options: SessionsOptions }).options;
  options.skills = { ...options.skills!, fetch: fetched };
  let gone!: () => void;
  (sessions as unknown as { grantRuns: Map<string, Promise<unknown>> }).grantRuns.set("r1", new Promise<void>((r) => (gone = r)));
  const started = sessions.handle({ type: "session.start", start: { ...start(GRANT), skills: [{ packageId: "pkg_1", name: "hello-check" }] } });
  await vi.waitFor(() => expect((sessions as unknown as { starting: Map<string, unknown> }).starting.has("s1")).toBe(true));
  sessions.disconnected(true);
  gone();
  await started;
  expect(errors(events)).toEqual([RUNNER_REVOKED]);
  expect(fetched).not.toHaveBeenCalled();
  expect(made).not.toHaveBeenCalled();
  expect(launched).not.toHaveBeenCalled();
  const root = (sessions as unknown as { config: { roots: string[] } }).config.roots[0]!;
  expect(existsSync(join(root, "runs", "r1"))).toBe(false);
});

test("a personal session's plan limits go out under its enrollment, sparse per enrollment, never with the machine's login's", async () => {
  const sent: unknown[] = [];
  const { sessions } = await setup({ planLimits: (...args) => void sent.push(args) });
  type Report = { planLimits: (limits: { windows: { minutes: number; usedPercent: number }[]; reached: boolean } | null) => void };
  const reporter = (harness: "codex" | "claude-code", enrollmentId?: string) =>
    (sessions as unknown as { planLimits: (h: string, e?: string) => Report }).planLimits(harness, enrollmentId);
  const five = { minutes: 300, usedPercent: 40 };
  const week = { minutes: 10080, usedPercent: 10 };
  reporter("claude-code", "enr_a").planLimits({ windows: [five], reached: false });
  reporter("claude-code", "enr_a").planLimits({ windows: [week], reached: false });
  // Another enrollment, and the machine's own login, keep their own.
  reporter("claude-code", "enr_b").planLimits({ windows: [week], reached: true });
  reporter("claude-code").planLimits({ windows: [five], reached: false });
  // A personal session never clears anything.
  reporter("claude-code", "enr_a").planLimits(null);
  expect(sent).toEqual([
    ["claude-code", { windows: [five], reached: false }, "enr_a"],
    ["claude-code", { windows: [week, five], reached: false }, "enr_a"],
    ["claude-code", { windows: [week], reached: true }, "enr_b"],
    ["claude-code", { windows: [five], reached: false }],
  ]);
});

test("a plan report that couldn't go out isn't kept, so a later sparse one never sends its figure as new", async () => {
  const sent: unknown[] = [];
  let online = false;
  const { sessions } = await setup({ planLimits: (...args) => (online ? void sent.push(args) : false) });
  type Report = { planLimits: (limits: { windows: { minutes: number; usedPercent: number }[]; reached: boolean } | null) => void };
  const reporter = (harness: "codex" | "claude-code", enrollmentId?: string) =>
    (sessions as unknown as { planLimits: (h: string, e?: string) => Report }).planLimits(harness, enrollmentId);
  const five = { minutes: 300, usedPercent: 20 };
  const week = { minutes: 10080, usedPercent: 50 };
  reporter("codex", "enr_a").planLimits({ windows: [week], reached: false });
  reporter("codex").planLimits({ windows: [week], reached: false });
  online = true;
  reporter("codex", "enr_a").planLimits({ windows: [five], reached: false });
  reporter("codex").planLimits({ windows: [five], reached: false });
  expect(sent).toEqual([
    ["codex", { windows: [five], reached: false }, "enr_a"],
    ["codex", { windows: [five], reached: false }],
  ]);
});
