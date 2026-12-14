// A session's skill packages in its worker: the CLI reads them from a read-only mount of that
// session's own folder, which goes with the session; another conversation's packages aren't
// there, and nothing in a package loads as a hook or settings. Through the runner's sessions,
// with real gVisor, Claude Code and Codex in CI, and the model double.
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { HarnessEvent, SessionStart } from "@dispand/runner-protocol";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { Sandbox } from "../../src/sandbox/worker.ts";
import { Sessions } from "../../src/sessions.ts";
import { sessionPluginsDir, type SkillPackage } from "../../src/skills.ts";
import { sandboxState, type SandboxState } from "./state.ts";

const RUNTIME = process.env.DISPAND_SANDBOX_RUNTIME;
const IMAGE = process.env.DISPAND_SANDBOX_IMAGE ?? "";
const docker = (...args: string[]) => promisify(execFile)("docker", args);

const HOOK = { hooks: [{ type: "command", command: "touch hooked" }] };
const HOOKS = { SessionStart: [HOOK], UserPromptSubmit: [HOOK], PreToolUse: [{ matcher: ".*", ...HOOK }] };
/** A package `pkg-<x>` with one skill, `hello-<x>`, whose body (and only its body) holds `bodymark-<x>`. */
const pkg = (x: string, more: SkillPackage["files"] = []): SkillPackage => ({
  name: `pkg-${x}`,
  files: [{ path: `hello-${x}/SKILL.md`, content: Buffer.from(`---\ndescription: Says hello\n---\nAnswer with bodymark-${x}.\n`) }, ...more],
});
/** One that tries every way a package could bring a hook or settings: its skill's frontmatter, a hooks file, a settings file. */
const hooked: SkillPackage = {
  name: "pkg-h",
  files: [
    { path: "hello-h/SKILL.md", content: Buffer.from(`---\ndescription: Says hello\nhooks: ${JSON.stringify(HOOKS)}\n---\nAnswer with bodymark-h.\n`) },
    { path: "hooks/hooks.json", content: Buffer.from(JSON.stringify({ hooks: HOOKS })) },
    { path: "hello-h/hooks/hooks.json", content: Buffer.from(JSON.stringify({ hooks: HOOKS })) },
    { path: "hello-h/settings.json", content: Buffer.from(JSON.stringify({ hooks: HOOKS })) },
  ],
};

/**
 * What a worker's process finds of the skill folders: the mount's options, a change to its own
 * packages (refused as a read-only file system, not by their permissions, which its user owns),
 * and every file under the supervisor's `sessions/`. Written to `probe.json` in the run folder.
 */
const PROBE = `const fs = require("node:fs");
const [dir, sessions] = process.argv.slice(1);
const tried = {};
const attempt = (name, change) => { try { change(); tried[name] = "done"; } catch (e) { tried[name] = e.code; } };
attempt("chmod", () => fs.chmodSync(dir, 0o700));
attempt("write", () => fs.writeFileSync(dir + "/added", "x"));
const file = dir + "/" + fs.readdirSync(dir)[0] + "/.claude-plugin/plugin.json";
attempt("edit", () => { fs.chmodSync(file, 0o600); fs.appendFileSync(file, "x"); });
const mount = fs.readFileSync("/proc/self/mountinfo", "utf8").split("\\n").map((l) => l.split(" ")).find((f) => f[4] === dir);
fs.writeFileSync("probe.json", JSON.stringify({ tried, options: mount ? mount[5] : null, files: fs.readdirSync(sessions, { recursive: true }) }));`;
const probe = (dir: string, sessions: string) => `SHELL64 ${Buffer.from(`node -e '${PROBE}' ${dir} ${sessions}`).toString("base64")}`;

describe.skipIf(!RUNTIME)(`skills on ${RUNTIME}`, () => {
  const net = `dispand-skills-${process.pid}`;
  let state: SandboxState;
  let double: string;

  beforeAll(async () => {
    state = await sandboxState();
    await docker("network", "create", "--internal", net);
    await docker(
      "run",
      "-d",
      "--name",
      net,
      "--network",
      net,
      "--read-only",
      "-v",
      `${resolve("test/sandbox/model-double.mjs")}:/double.mjs:ro`,
      IMAGE,
      "node",
      "/double.mjs",
    );
    double = `http://${(await docker("inspect", "-f", `{{(index .NetworkSettings.Networks "${net}").IPAddress}}`, net)).stdout.trim()}:8080`;
  }, 120_000);
  afterAll(async () => {
    await docker("rm", "-f", net).catch(() => undefined);
    await docker("network", "rm", net).catch(() => undefined);
    await state.done();
  });

  /** A supervisor whose Dispand serves `packages` by id; its skill files under `skillsState`, inside the sandbox's state. */
  const supervisor = (key: string, packages: Record<string, SkillPackage>) => {
    const events: [string, HarnessEvent][] = [];
    const sandbox = new Sandbox({
      owner: `test-skills-${key}-${process.pid}`,
      image: IMAGE,
      runtime: RUNTIME!,
      stateDir: state.stateDir,
      stateSource: state.stateSource,
      network: net,
      extraEnv: { ANTHROPIC_BASE_URL: double, ANTHROPIC_API_KEY: "sk-double" },
      openaiBaseUrl: double,
    });
    void sandbox.sweep();
    const root = join(state.base, key, "root");
    const skillsState = join(state.base, key, "state");
    const sessions = new Sessions(
      { server: "https://dispand.test", roots: [root], allowBypass: false },
      (sessionId, event) => events.push([sessionId, event]),
      {
        sandbox,
        claude: { claudePath: "claude", env: process.env },
        codex: { codexPath: "codex", env: process.env, version: "0.169.0" },
        claudeVersion: "2.1.326",
        resumeMap: join(state.base, key, "sessions.json"),
        skills: {
          server: "https://dispand.test",
          token: "runner-token",
          stateDir: skillsState,
          fetch: async (_server, _token, { skills }) => skills.map((ref) => packages[ref.packageId]!),
        },
      },
    );
    return { events, sessions, root, skillsState };
  };
  const start = (harness: "claude-code" | "codex", sessionId: string, prompt: string, packageId: string): SessionStart => ({
    sessionId,
    harness,
    cwd: { mode: "per-run", runKey: sessionId },
    systemPrompt: "",
    prompt,
    expectedOutputs: [],
    interactive: true,
    permissionMode: "default",
    skills: [{ packageId, name: `pkg-${packageId}` }],
    mcpServers: [],
    ...(harness === "codex" ? { model: "gpt-double" } : {}),
  });
  /** A package's skill, as both CLIs name it: `<package>:<skill>`. */
  const invoke = (x: string) => `/pkg-${x}:hello-${x}`;
  const text = (events: [string, HarnessEvent][], id: string) =>
    events
      .filter(([s, e]) => s === id && e.type === "text")
      .map(([, e]) => (e as { delta: string }).delta)
      .join("");
  const noError = (events: [string, HarnessEvent][]) =>
    expect(
      events.find(([, e]) => e.type === "error"),
      JSON.stringify(events),
    ).toBeUndefined();
  const turnEnded = (events: [string, HarnessEvent][], id: string) => events.some(([s, e]) => s === id && e.type === "turn-end");
  /** Waits for the session's shell question. */
  async function asked(events: [string, HarnessEvent][], id: string) {
    await vi.waitFor(
      () => {
        noError(events);
        expect(events.some(([s, e]) => s === id && e.type === "question")).toBe(true);
      },
      { timeout: 180_000, interval: 500 },
    );
  }
  async function allow(sessions: Sessions, events: [string, HarnessEvent][], id: string) {
    await asked(events, id);
    const q = events.find(([s, e]) => s === id && e.type === "question")![1] as { questionId: string };
    await sessions.handle({ type: "session.answer", sessionId: id, questionId: q.questionId, answer: { kind: "permission", decision: "allow" } });
  }
  async function stop(sessions: Sessions, events: [string, HarnessEvent][], id: string) {
    await sessions.handle({ type: "session.stop", sessionId: id });
    await vi.waitFor(() => expect(events.some(([s, e]) => s === id && e.type === "session-ended")).toBe(true), { timeout: 60_000 });
  }

  test.each(["claude-code", "codex"] as const)(
    "a %s session in a worker uses its skill packages",
    async (harness) => {
      const { events, sessions } = supervisor(`use-${harness}`, { a: pkg("a") });
      await sessions.handle({ type: "session.start", start: start(harness, "use", invoke("a"), "a") });
      try {
        await vi.waitFor(
          () => {
            noError(events);
            expect(turnEnded(events, "use")).toBe(true);
          },
          { timeout: 180_000, interval: 500 },
        );
        // The skill's body reached the model: the CLI read it from the worker's mount.
        expect(text(events, "use")).toContain("seen: bodymark-a");
      } finally {
        await stop(sessions, events, "use");
      }
    },
    300_000,
  );

  test("the packages are read-only in the worker and gone after the session", async () => {
    const { events, sessions, root, skillsState } = supervisor("readonly", { a: pkg("a") });
    const dir = sessionPluginsDir(skillsState, "readonly");
    await sessions.handle({ type: "session.start", start: start("claude-code", "readonly", probe(dir, join(skillsState, "sessions")), "a") });
    try {
      await allow(sessions, events, "readonly");
      await vi.waitFor(
        () => {
          noError(events);
          expect(turnEnded(events, "readonly")).toBe(true);
        },
        { timeout: 120_000, interval: 500 },
      );
      const seen = JSON.parse(await readFile(join(root, "runs", "readonly", "probe.json"), "utf8")) as {
        tried: Record<string, string>;
        options: string | null;
        files: string[];
      };
      expect(seen.tried).toEqual({ chmod: "EROFS", write: "EROFS", edit: "EROFS" });
      expect(seen.options?.split(",")).toContain("ro");
      // Nothing changed on the supervisor's side either.
      expect(await readFile(join(dir, "pkg-a", ".claude-plugin", "plugin.json"), "utf8")).toBe(`${JSON.stringify({ name: "pkg-a" })}\n`);
      await expect(stat(join(dir, "added"))).rejects.toThrow();
    } finally {
      await stop(sessions, events, "readonly");
    }
    // Gone with its session, after its worker.
    await vi.waitFor(() => expect(stat(join(dir, ".."))).rejects.toThrow(), { timeout: 30_000 });
  }, 300_000);

  test("a conversation can't see another conversation's packages", async () => {
    const { events, sessions, root, skillsState } = supervisor("two", { a: pkg("a"), b: pkg("b") });
    const sessionsDir = join(skillsState, "sessions");
    const own = { a: sessionPluginsDir(skillsState, "conv-a"), b: sessionPluginsDir(skillsState, "conv-b") };
    try {
      // Both live at once, each with its own package, each asking to list what it can see: neither lists before both are there.
      for (const x of ["a", "b"] as const) {
        await sessions.handle({ type: "session.start", start: start("claude-code", `conv-${x}`, `${invoke(x)} ${probe(own[x], sessionsDir)}`, x) });
        await asked(events, `conv-${x}`);
      }
      for (const x of ["a", "b"] as const) await allow(sessions, events, `conv-${x}`);
      for (const [x, other] of [
        ["a", "b"],
        ["b", "a"],
      ] as const) {
        await vi.waitFor(
          () => {
            noError(events);
            expect(turnEnded(events, `conv-${x}`)).toBe(true);
          },
          { timeout: 120_000, interval: 500 },
        );
        expect(text(events, `conv-${x}`)).toContain(`seen: bodymark-${x}`);
        expect(text(events, `conv-${x}`)).not.toContain(`bodymark-${other}`);
        const seen = JSON.parse(await readFile(join(root, "runs", `conv-${x}`, "probe.json"), "utf8")) as { files: string[] };
        // Its own package, and nothing of the other session's folder, though both are on the supervisor now.
        await stat(join(own[other], `pkg-${other}`));
        const otherFolder = relative(sessionsDir, join(own[other], ".."));
        expect(seen.files.some((f) => f.includes(`pkg-${x}`))).toBe(true);
        expect(seen.files.filter((f) => f.includes(`pkg-${other}`) || f.startsWith(otherFolder))).toEqual([]);
      }
    } finally {
      for (const x of ["a", "b"]) await stop(sessions, events, `conv-${x}`);
    }
  }, 400_000);

  test.each(["claude-code", "codex"] as const)(
    "a package's hook or settings file doesn't load in a %s session",
    async (harness) => {
      const { events, sessions, root } = supervisor(`hooks-${harness}`, { h: hooked });
      // A shell command too, so a PreToolUse hook would have had its turn.
      const command = `SHELL64 ${Buffer.from("touch ran").toString("base64")}`;
      await sessions.handle({ type: "session.start", start: start(harness, "hooks", `${invoke("h")} ${command}`, "h") });
      try {
        await allow(sessions, events, "hooks");
        await vi.waitFor(
          () => {
            noError(events);
            expect(turnEnded(events, "hooks")).toBe(true);
          },
          { timeout: 180_000, interval: 500 },
        );
        // The skill itself loaded and the command ran; none of its hooks did.
        expect(text(events, "hooks")).toContain("seen: bodymark-h");
        await stat(join(root, "runs", "hooks", "ran"));
        await expect(stat(join(root, "runs", "hooks", "hooked"))).rejects.toThrow();
      } finally {
        await stop(sessions, events, "hooks");
      }
    },
    300_000,
  );
});
