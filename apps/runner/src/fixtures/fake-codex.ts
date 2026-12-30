// A stand-in for `codex` in tests: `--version`, and `app-server` speaking JSONL over stdio like
// the real one (no `jsonrpc` field). Every line it receives is appended to `FAKE_CODEX_LOG`.
// Behavior, from the environment:
// - FAKE_CODEX_VERSION: what `--version` prints after `codex-cli ` (default 0.166.0).
// - FAKE_CODEX_ACCOUNT: the `account/read` result, as JSON.
// - FAKE_CODEX_SESSIONS: a file holding the `accountSession/list` result, as JSON, read at each call.
// - FAKE_CODEX_AUTH: a file holding the `getAuthStatus` result, as JSON, read at each call.
// - FAKE_CODEX_AUTH_RENEWED: what a successful `account/read` with `refreshToken: true` writes to FAKE_CODEX_AUTH's file.
// - FAKE_CODEX_SESSIONS_RENEWED: what a successful refresh writes to FAKE_CODEX_SESSIONS's file.
// - FAKE_CODEX_REFRESH: "fail" makes `account/read` with `refreshToken: true` fail.
// - FAKE_CODEX_REFRESH_WRITES_LOGIN: when set, every refresh, failed or not, also rewrites `$CODEX_HOME/auth.json`.
// - FAKE_CODEX_REFRESH_ALSO_WRITES: a file every refresh also rewrites, as a write by someone else during it.
// - FAKE_CODEX_CONFIG: the effective config `config/read` returns, as JSON (default {}).
// - FAKE_CODEX_MCP_STATUS: the `mcpServerStatus/list` result, as JSON (default no server).
// - FAKE_CODEX_MCP_STATUS_DELAY: milliseconds `mcpServerStatus/list` waits before its reply.
// - FAKE_CODEX_SERVER_REQUESTS: JSON array of `{ method, params }` sent as server requests
//   (ids "s0", "s1"...) once `initialized` arrives.
// - FAKE_CODEX_EXIT_ON: a method that makes it exit at once, without replying.
// - FAKE_CODEX_HANG_ON: a method it never answers.
// - FAKE_CODEX_PID: a file `app-server` writes its pid to.
// - FAKE_CODEX_RUNS: a file each `app-server` appends "+" to when it starts and "-" when it exits.
// - FAKE_CODEX_INIT_DELAY: milliseconds `initialize` waits before its reply.
// - FAKE_CODEX_IGNORE_TERM: when set, `app-server` ignores SIGTERM and stays up once its stdin closes.
// - FAKE_CODEX_ENV_LOG: a file `app-server` writes its `DISPAND_*` variables to, as JSON.
// - FAKE_CODEX_BATCH: when set, what it sends in one tick goes out in one write.
// - FAKE_CODEX_TURN_START_DELAY: milliseconds `turn/start` waits before its reply and `turn/started`.
// - FAKE_CODEX_PROFILE: the `activePermissionProfile.id` that `thread/start` and `thread/resume`
//   report (default "dispand"; empty for none, as when `sandbox_mode` is set).
// - FAKE_CODEX_MODEL, FAKE_CODEX_PROVIDER: the model and provider `thread/start` and `thread/resume` report
//   (default "gpt-5-codex" and "openai").
// - FAKE_CODEX_RESUME_NOTIFY: JSON array of `{ method, params }` sent before `thread/resume`'s reply,
//   as Codex replays a thread's last token usage.
// - FAKE_CODEX_SKILLS: the skills `skills/list` returns, as JSON (default none).
// - FAKE_CODEX_SKILLS_DELAY: milliseconds `skills/list` waits before its reply.
// - FAKE_CODEX_READ_MODELS: the model each `thread/read` gives its thread, in order, comma-separated (default none).
// - FAKE_CODEX_INTERRUPT_NOTIFY: JSON array of `{ method, params }`: on a `turn/interrupt`, those whose
//   `params.threadId` is the one interrupted are sent (a subagent's turn ending, for one).
// - FAKE_CODEX_TURNS: JSON array, one entry per `turn/start`: the steps that turn plays in order,
//   then `turn/completed`. A step is `{ notify, params }` (a notification), `{ request, params }`
//   (a server request, ids "r0", "r1"..., waited on), `{ waitInterrupt: true }` (until
//   `turn/interrupt`; the turn ends "interrupted") or `{ fail: "<message>" }` (it ends "failed").
//   "$THREAD", "$TURN" and "$CWD" (its working directory) in any string are replaced. Turns past the array just complete.
// - FAKE_CODEX_STEER: how `turn/steer` on the running turn goes: by default it is taken and its
//   user message shown (`item/started`, `clientId` set); "drop": taken, never shown (as Codex
//   drops it on an interrupt); "refuse": refused; "end": the turn completes, then it is refused.
//   A steer for another turn than the running one is refused.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const env = process.env;
if (process.argv[2] === "--version") {
  console.log(`codex-cli ${env.FAKE_CODEX_VERSION ?? "0.166.0"}`);
  process.exit(0);
}

if (env.FAKE_CODEX_PID) writeFileSync(env.FAKE_CODEX_PID, String(process.pid));
if (env.FAKE_CODEX_IGNORE_TERM) {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
if (env.FAKE_CODEX_RUNS) {
  const runs = env.FAKE_CODEX_RUNS;
  appendFileSync(runs, "+");
  process.on("exit", () => appendFileSync(runs, "-"));
  process.on("SIGTERM", () => process.exit(0));
}
if (env.FAKE_CODEX_ENV_LOG)
  writeFileSync(env.FAKE_CODEX_ENV_LOG, JSON.stringify(Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith("DISPAND_")))));
let batch: string[] | undefined;
const send = (msg: unknown) => {
  const line = `${JSON.stringify(msg)}\n`;
  if (!env.FAKE_CODEX_BATCH) return void process.stdout.write(line);
  // Everything sent in one tick goes out in one write, as the real app-server's can.
  if (!batch) {
    batch = [];
    setImmediate(() => {
      process.stdout.write(batch!.join(""));
      batch = undefined;
    });
  }
  batch.push(line);
};
const account = env.FAKE_CODEX_ACCOUNT
  ? (JSON.parse(env.FAKE_CODEX_ACCOUNT) as unknown)
  : { account: { type: "apiKey" }, requiresOpenaiAuth: true, workspaceRouting: null };
const profile = env.FAKE_CODEX_PROFILE ?? "dispand";
type Step = { notify?: string; request?: string; params?: unknown; detached?: boolean; waitInterrupt?: boolean; fail?: string };
const turns = JSON.parse(env.FAKE_CODEX_TURNS ?? "[]") as Step[][];
let initialized = false;
let turnCount = 0;
let requestCount = 0;
const replies = new Map<string, () => void>();
let onInterrupt: (() => void) | undefined;
let activeTurn: string | undefined;
const readModels = env.FAKE_CODEX_READ_MODELS?.split(",");

async function play(steps: Step[], threadId: string, turnId: string) {
  const fill = (v: unknown) =>
    JSON.parse(
      JSON.stringify(v ?? {})
        .replaceAll("$THREAD", threadId)
        .replaceAll("$TURN", turnId)
        .replaceAll("$CWD", process.cwd()),
    ) as unknown;
  let status = "completed";
  let error: { message: string } | null = null;
  for (const step of steps) {
    if (step.notify) send({ method: step.notify, params: fill(step.params) });
    if (step.request) {
      const id = `r${requestCount++}`;
      const replied = new Promise<void>((resolve) => replies.set(id, resolve));
      send({ id, method: step.request, params: fill(step.params) });
      // Detached: the turn goes on without the answer, as Codex ends a turn and drops what it still waits for.
      if (!step.detached) await replied;
    }
    if (step.waitInterrupt) {
      await new Promise<void>((resolve) => (onInterrupt = resolve));
      status = "interrupted";
    }
    if (step.fail) {
      status = "failed";
      error = { message: step.fail };
    }
  }
  activeTurn = undefined;
  send({ method: "turn/completed", params: { threadId, turn: { id: turnId, items: [], status, error } } });
  // Once, a moment after the first turn's end: a subagent's turn that outlives it.
  const after = env.FAKE_CODEX_AFTER_TURN;
  if (after) {
    delete env.FAKE_CODEX_AFTER_TURN;
    setTimeout(() => (JSON.parse(after) as { method: string; params: unknown }[]).forEach((m) => send(m)), 100);
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (env.FAKE_CODEX_LOG) appendFileSync(env.FAKE_CODEX_LOG, `${line}\n`);
  const msg = JSON.parse(line) as { id?: string | number; method?: string; params?: Record<string, unknown> };
  if (msg.method === undefined) {
    replies.get(String(msg.id))?.();
    return;
  }
  if (msg.method === env.FAKE_CODEX_EXIT_ON) process.exit(3);
  if (msg.method === env.FAKE_CODEX_HANG_ON) return;
  if (msg.method === "initialized") {
    const requests = JSON.parse(env.FAKE_CODEX_SERVER_REQUESTS ?? "[]") as { method: string; params: unknown }[];
    requests.forEach((r, i) => send({ id: `s${i}`, method: r.method, params: r.params }));
    return;
  }
  if (msg.id === undefined) return;
  const reply = (result: unknown) => send({ id: msg.id, result });
  if (msg.method === "account/read" && msg.params?.refreshToken && env.FAKE_CODEX_REFRESH_WRITES_LOGIN) appendFileSync(`${env.CODEX_HOME}/auth.json`, " ");
  if (msg.method === "account/read" && msg.params?.refreshToken && env.FAKE_CODEX_REFRESH_ALSO_WRITES)
    writeFileSync(env.FAKE_CODEX_REFRESH_ALSO_WRITES, `${Math.random()}`);
  if (msg.method === "initialize") {
    initialized = true;
    const init = { userAgent: "fake", codexHome: "/nonexistent", platformFamily: "unix", platformOs: "linux" };
    if (env.FAKE_CODEX_INIT_DELAY) setTimeout(() => reply(init), Number(env.FAKE_CODEX_INIT_DELAY));
    else reply(init);
  } else if (!initialized) send({ id: msg.id, error: { code: -32600, message: "Not initialized" } });
  else if (msg.method === "account/read" && msg.params?.refreshToken && env.FAKE_CODEX_REFRESH === "fail")
    send({ id: msg.id, error: { code: -32603, message: "refresh token revoked" } });
  else if (msg.method === "account/read") {
    if (msg.params?.refreshToken && env.FAKE_CODEX_AUTH && env.FAKE_CODEX_AUTH_RENEWED) writeFileSync(env.FAKE_CODEX_AUTH, env.FAKE_CODEX_AUTH_RENEWED);
    if (msg.params?.refreshToken && env.FAKE_CODEX_SESSIONS && env.FAKE_CODEX_SESSIONS_RENEWED)
      writeFileSync(env.FAKE_CODEX_SESSIONS, env.FAKE_CODEX_SESSIONS_RENEWED);
    reply(account);
  } else if (msg.method === "getAuthStatus")
    reply(JSON.parse(env.FAKE_CODEX_AUTH ? readFileSync(env.FAKE_CODEX_AUTH, "utf8") : '{"authMethod":null,"authToken":null,"requiresOpenaiAuth":true}'));
  else if (msg.method === "accountSession/list")
    reply(JSON.parse(env.FAKE_CODEX_SESSIONS ? readFileSync(env.FAKE_CODEX_SESSIONS, "utf8") : '{"activeSessionId":null,"sessions":[]}'));
  else if (msg.method === "skills/list")
    setTimeout(() => reply({ data: [{ skills: JSON.parse(env.FAKE_CODEX_SKILLS ?? "[]") as unknown }] }), Number(env.FAKE_CODEX_SKILLS_DELAY ?? 0));
  else if (msg.method === "config/read") reply({ config: JSON.parse(env.FAKE_CODEX_CONFIG ?? "{}") as unknown, origins: {}, layers: null });
  else if (msg.method === "mcpServerStatus/list")
    setTimeout(() => reply(JSON.parse(env.FAKE_CODEX_MCP_STATUS ?? '{"data":[],"nextCursor":null}')), Number(env.FAKE_CODEX_MCP_STATUS_DELAY ?? 0));
  else if (msg.method === "thread/start" || msg.method === "thread/resume") {
    const id = (msg.params?.threadId as string | undefined) ?? "thr_1";
    if (msg.method === "thread/resume") for (const n of JSON.parse(env.FAKE_CODEX_RESUME_NOTIFY ?? "[]") as unknown[]) send(n);
    reply({
      thread: { id },
      model: env.FAKE_CODEX_MODEL ?? "gpt-5-codex",
      modelProvider: env.FAKE_CODEX_PROVIDER ?? "openai",
      activePermissionProfile: profile ? { id: profile, extends: ":workspace" } : null,
    });
  } else if (msg.method === "turn/start") {
    const turnId = `turn_${turnCount}`;
    const turn = turns[turnCount++] ?? [];
    const delay = Number(env.FAKE_CODEX_TURN_START_DELAY ?? 0);
    const begin = () => {
      activeTurn = turnId;
      reply({ turn: { id: turnId, items: [], status: "inProgress", error: null } });
      send({ method: "turn/started", params: { threadId: msg.params?.threadId, turn: { id: turnId } } });
      void play(turn, msg.params?.threadId as string, turnId);
    };
    if (delay > 0) setTimeout(begin, delay);
    else begin();
  } else if (msg.method === "turn/steer") {
    const refuse = () => send({ id: msg.id, error: { code: -32600, message: "no active turn to steer" } });
    if (activeTurn === undefined || activeTurn !== msg.params?.expectedTurnId || env.FAKE_CODEX_STEER === "refuse") refuse();
    else if (env.FAKE_CODEX_STEER === "end") {
      onInterrupt?.();
      setImmediate(refuse);
    } else {
      reply({ turnId: activeTurn });
      if (env.FAKE_CODEX_STEER !== "drop")
        send({
          method: "item/started",
          params: {
            threadId: msg.params?.threadId,
            turnId: activeTurn,
            item: { type: "userMessage", id: `u${requestCount++}`, clientId: msg.params?.clientUserMessageId, content: msg.params?.input },
          },
        });
    }
  } else if (msg.method === "turn/interrupt") {
    reply({});
    const others = (JSON.parse(env.FAKE_CODEX_INTERRUPT_NOTIFY ?? "[]") as { params: { threadId: string } }[]).filter(
      (n) => n.params.threadId === msg.params?.threadId,
    );
    if (others.length) for (const n of others) send(n);
    else onInterrupt?.();
  } else if (msg.method === "thread/read") reply({ thread: { model: readModels?.shift() } });
  else reply({});
});
