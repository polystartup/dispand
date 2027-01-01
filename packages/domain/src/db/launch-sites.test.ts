import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "@typescript/typescript6";
import { expect, test } from "vitest";
import { called, listed, match, named, optional, owner, parse, site, stringSites, where, type Step } from "../test-support-source.ts";

// Work that outlives its caller (kept promises, deferred retries, timers, subscriptions, event
// listeners) runs in the scope it was launched in, which AsyncLocalStorage carries along. Each such
// site in these long-lived modules is listed here and says why its scope is right:
// - inherits: work of the caller's own run, started synchronously, or the startup's scope;
// - re-scoped: it sets its run's scope itself (`inRunScope`);
// - detached: it runs with no scope (`detached`), whoever fired it, and sets its own;
// - no database work.
// A new site fails until it is listed, so whoever adds it decides. The sources are read as code
// (`test-support-source.ts`), not lines: what the former line regex matched is found as runs of
// tokens, whatever the formatting (and in a string's text, as it read that too), each is placed in
// the tree (a call, or a function it declares, in its function), and its statement is compared with
// its entry's by shape.

// Every engine module, so a part split out of the engine is read as it was: all but tests and their support.
const ENGINE = readdirSync(join(import.meta.dirname, "..", "engine"))
  .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.startsWith("test-support"))
  .map((f) => `engine/${f}`);
const MODULES = [...ENGINE, "runners/hub.ts", "cloud/runner.ts", "push/sender.ts"];

/** A name as the former regex's `\b` read it: an identifier (or `#private`) ending so, after a non-word character (`$keep`, `#keep`). */
const ending = (re: RegExp) => (token: ts.Node) => (ts.isIdentifier(token) || ts.isPrivateIdentifier(token)) && re.test(token.text);
/** What the former regex's `\.` read before a name: any token ending in a dot (`.`, `?.`, a spread's `...`). */
const DOT = (token: ts.Node) => token.getText().endsWith(".");
const CALL: Step[] = [optional("!"), optional("?."), "("];
/** The former line regex, read as it was in strings. */
const SITE = /\bkeep\(|deferred\.push\(|\bsetTimeout\(|\bsetInterval\(|\.subscribe\(|\.on\(|\.once\(/;
/** `SITE` in code, as runs of tokens ending in the name's `(`. */
const PATTERNS: Step[][] = [
  [ending(/\b(?:keep|setTimeout|setInterval)$/), ...CALL],
  [ending(/deferred$/), optional("!"), DOT, named("push"), ...CALL],
  [DOT, named("subscribe", "on", "once"), ...CALL],
];

/** `Engine.publish`'s chain of branches, one statement holding two different launches. */
const PUBLISH_BRANCHES =
  'if (e.type === "slot") this.keep(inRunScope(this.db, e.runId, () => this.handOver(e.stepId)).catch((err: unknown) => logError("slot hand-over failed", err, { ref: e.stepId }))); ' +
  'else if (e.type === "job") { const started = this.announceCheckpoints().then(() => inRunScope(this.db, e.runId, () => this.continueRun(e.runId))); ' +
  'this.keep(started.catch((err: unknown) => logError("consulted Job start failed", err, { ref: e.runId }))); } ' +
  'else if (e.type === "nextCase") { const { runId, agentId } = e; ' +
  'const next = inRunScope(this.db, runId, () => currentCaseRun(this.db, agentId)).then((id) => id && this.publish([{ type: "job", runId: id }])); ' +
  'this.keep(next.then(() => undefined).catch((err: unknown) => logError("next case start failed", err, { ref: runId }))); } ' +
  'else if (e.type === "end") this.endSessions(e.steps); ' +
  'else if (e.type === "linked") this.keep(this.settleLinked(e.runId).catch((err: unknown) => logError("linked waits failed", err, { ref: e.runId }))); ' +
  'else if (e.type === "reached") { const { runId, workspaceId, budgets, need } = e; ' +
  "const told = inRunScope(this.db, runId, () => this.db.transaction(async (tx) => { for (const b of budgets) await recordReached(tx, workspaceId, b, need, { runId }); })).then(() => this.questionChanged(workspaceId)); " +
  'this.keep(told.catch((err: unknown) => logError("budget.reached failed", err, { ref: runId }))); } ' +
  'else if (e.type === "attention") this.attentionChanged(e.workspaceId, e.ownerId); ' +
  'else if (e.type === "checkStop") this.stopCheck(e.runnerId, e.requestId); ' +
  'else if (e.type === "runnerRevoked") this.revokedRunner(e.runnerId, e.scope); ' +
  'else if (e.type === "consults") this.keep(inRunScope(this.db, e.runId, () => this.consults.openWaitingConsults([e.runId])).catch((err: unknown) => logError("waiting consults failed", err, { ref: e.runId }))); ' +
  "else this.events.publish(runOf(e), e);";

type Kind = "inherits" | "re-scoped" | "detached" | "no database work";
/**
 * [module, the function it is in (`owner`'s path), its statement (`listed`: a method written in
 * `class _ { … }`, by its signature), how many such sites, why its scope is right, and the call
 * alone when the statement holds different launches (each is then listed with its own)].
 */
const ALLOWED: [string, string, string, number, Kind, string?][] = [
  ["engine/engine.ts", "Engine.keep", "class _ { private keep(work: Promise<void>): void {} }", 1, "no database work"],
  ["engine/engine.ts", "Engine.constructor", "const keep = (work: Promise<void>) => this.keep(work);", 1, "inherits"],
  // A step's sender runs each pass in its run's scope, read under SYSTEM (`pass`), whoever asked for it; so does
  // the pass it asks for again once what it waited for settles (`later`).
  ["engine/delivery.ts", "Delivery.sender", "this.keep(this.passes(stepId, sender));", 1, "re-scoped"],
  // A pass runs in its run's scope (`Delivery.pass`): the switch it asks for goes on in it.
  ["engine/delivery.ts", "Delivery.steeredFirst", "this.keep(this.host.steerSession(step));", 1, "inherits"],
  ["engine/delivery.ts", "Delivery.inputs", "if (step.resumeAfterSession.ended) this.keep(this.host.resume(step));", 1, "inherits"],
  [
    "engine/delivery.ts",
    "Delivery.later",
    "this.keep(until.then(() => { if (this.waitingOn.get(step.id) === until) this.waitingOn.delete(step.id); this.ask(step.id); }));",
    1,
    "re-scoped",
  ],
  ["engine/tool-calls.ts", "ToolCalls.startTool", "this.keep(call);", 1, "inherits"],
  // A resume an event (or a message sent from one) asks for, enqueued in its session's write turn as its caller
  // returns: of that caller's run. It never rejects (`resume` logs its failure).
  ["engine/chats.ts", "Chats.chatInput", "this.keep(this.host.resume(chat));", 1, "inherits"],
  // A check's reply settles in the scope of the advance or the tool call that sent it (`sendCheck`); its wake-ups re-scope to its run.
  [
    "engine/runner-check.ts",
    "RunnerChecks.sendCheck",
    'this.shared.keep(ask.then((reply) => this.settle(runId, requestId, reply), (err: unknown) => { logError("runner check lost", err, { runnerId }); return this.settle(runId, requestId, { type: "check.ran", requestId, durationMs: 0, error: CHECK_LOST }); }).catch((err: unknown) => { logError("runner check not recorded", err, { runnerId }); this.wake(runId, requestId, Math.max(0, Date.parse(startedAt) + passes.minutes * 60_000 + GRACE_MS - Date.now())); }).finally(() => this.asked.delete(requestId)));',
    1,
    "inherits",
  ],
  [
    "engine/runner-check.ts",
    "RunnerChecks.wake",
    "setTimeout(() => { this.woken.delete(requestId); this.shared.keep(inRunScope(this.shared.db, runId, () => this.host.advance(runId))); }, ms + 1000).unref();",
    1,
    "re-scoped",
  ],
  ["engine/runner-check.ts", "RunnerChecks.wake", "this.shared.keep(inRunScope(this.shared.db, runId, () => this.host.advance(runId)));", 1, "re-scoped"],
  // GitHub's checks read in the scope of the advance that found them waited for (`waits`, in its run's scope).
  ["engine/runner-check.ts", "RunnerChecks.waits", "this.shared.keep(this.github(runId, send.github));", 1, "inherits"],
  ["engine/session-resumes.ts", "SessionResumes.retired", "for (const step of rows) this.keep(this.resume(step));", 1, "inherits"],
  ["engine/engine.ts", "Engine.applyEvent", 'if (result.next === "resume") this.keep(this.resumes.resume(result.step, true));', 1, "inherits"],
  ["engine/session-starts.ts", "SessionStarts.dispatch", "this.keep(failed);", 1, "inherits"],
  // A runner's start, written in its session's write turn after its caller returns: of that caller's run.
  ["engine/session-starts.ts", "SessionStarts.launch", "this.keep(turn.catch(() => undefined));", 1, "inherits"],
  [
    "engine/engine.ts",
    "Engine.stopSession",
    'this.keep(this.delivery.inTurn(sessionId, () => this.adapter.stop(sessionId, source)).then(() => undefined).catch((err: unknown) => logError("session stop failed", err, { ref: sessionId })));',
    1,
    "inherits",
  ],
  [
    "engine/engine.ts",
    "Engine.sendHold",
    'this.keep(this.adapter.holdSession(sessionId, runnerId, reason).then(() => undefined).catch((err: unknown) => logError("session hold failed", err, { ref: sessionId })));',
    1,
    "inherits",
  ],
  // A runner a removal unpaired, once committed: its sessions failed in its workspace's scope, named by the event.
  [
    "engine/engine.ts",
    "Engine.revokedRunner",
    'this.keep(inScope(scope, () => this.runnerRevoked(runnerId)).catch((err: unknown) => logError("revoked runner\'s sessions failed", err, { ref: runnerId })));',
    1,
    "re-scoped",
  ],
  [
    "engine/engine.ts",
    "Engine.stopCheck",
    'this.keep(this.adapter.stopCheck(runnerId, requestId).then(() => undefined).catch((err: unknown) => logError("check stop failed", err, { ref: requestId })));',
    1,
    "inherits",
  ],
  // Its branch that hands a step its slot, in its run's scope.
  [
    "engine/engine.ts",
    "Engine.publish",
    PUBLISH_BRANCHES,
    1,
    "re-scoped",
    'this.keep(inRunScope(this.db, e.runId, () => this.handOver(e.stepId)).catch((err: unknown) => logError("slot hand-over failed", err, { ref: e.stepId })))',
  ],
  // The waits on a run that ended, settled once its end commits: read in its scope, each settled in its waiting run's (`settleLinked`).
  [
    "engine/engine.ts",
    "Engine.publish",
    PUBLISH_BRANCHES,
    1,
    "re-scoped",
    'this.keep(this.settleLinked(e.runId).catch((err: unknown) => logError("linked waits failed", err, { ref: e.runId })))',
  ],
  // A decision's consult asked with its run locked, opened once that commits, in its run's scope (`openWaitingConsults`).
  [
    "engine/engine.ts",
    "Engine.publish",
    PUBLISH_BRANCHES,
    1,
    "re-scoped",
    'this.keep(inRunScope(this.db, e.runId, () => this.consults.openWaitingConsults([e.runId])).catch((err: unknown) => logError("waiting consults failed", err, { ref: e.runId }),),)',
  ],
  // A round of pull request looks: ids read under SYSTEM, each wait claimed, read and settled in its run's scope (`lookDue`).
  ["engine/engine.ts", "Engine.lookPullRequests", "this.keep(work);", 1, "re-scoped"],
  // A budget newly holding a step told reached once its hold commits, in the held run's scope.
  ["engine/engine.ts", "Engine.publish", 'this.keep(told.catch((err: unknown) => logError("budget.reached failed", err, { ref: runId })));', 1, "re-scoped"],
  [
    "engine/engine.ts",
    "Engine.publish",
    'this.keep(started.catch((err: unknown) => logError("consulted Job start failed", err, { ref: e.runId })));',
    1,
    "re-scoped",
  ],
  // An agent's next case, read in the ended run's scope; the Job it publishes starts in its own (`inRunScope`, above).
  [
    "engine/engine.ts",
    "Engine.publish",
    'this.keep(next.then(() => undefined).catch((err: unknown) => logError("next case start failed", err, { ref: runId })));',
    1,
    "re-scoped",
  ],
  // Its read sets SYSTEM itself; what it then publishes does no database work.
  ["engine/engine.ts", "Engine.publish", "this.keep(told);", 1, "re-scoped"],
  // The queue of each chat a transaction ended, in its run's scope.
  [
    "engine/engine.ts",
    "Engine.settled",
    "for (const { id, runId } of chats) this.keep(inRunScope(this.db, runId, () => this.chats.drainQueue(id)));",
    1,
    "re-scoped",
  ],
  // A failed run's person, read in that run's own scope (`inRunScope`); what it publishes does no database work.
  ["engine/engine.ts", "Engine.publish", "this.keep(this.tellPerson(e.run.id));", 1, "re-scoped"],
  // The person whose setup has a step done, read the same way.
  ["engine/engine.ts", "Engine.wakeChat", "this.keep(this.tellPerson(runId));", 1, "re-scoped"],
  // `run` is `detached`: each tick then sets SYSTEM and splits its passes by workspace.
  ["engine/scheduler.ts", "Scheduler.start", "this.timer = setInterval(run, SCHEDULER_TICK_MS);", 1, "detached"],
  ["engine/cli-harness.ts", "CliHarnessAdapter.interrupt", 'const timer = setTimeout(() => finish("failed"), 10_000);', 1, "no database work"],
  // A drain's deadline.
  [
    "engine/engine.ts",
    "Engine.drain",
    "const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, until.getTime() - Date.now()))));",
    1,
    "no database work",
  ],
  // And how long, past it, the calls it cut get to be answered.
  [
    "engine/engine.ts",
    "Engine.drain",
    "await Promise.race([callsUnderWay(), new Promise((resolve) => setTimeout(resolve, left).unref())]);",
    1,
    "no database work",
  ],
  ["runners/hub.ts", "RunnerHub.handleUpgrade", 'socket.on("error", () => socket.destroy());', 1, "no database work"],
  [
    "runners/hub.ts",
    "RunnerHub.ask",
    'const timer = setTimeout(() => settle(() => reject(new RunnerRequestFailed("timed out"))), timeoutMs);',
    1,
    "no database work",
  ],
  ["runners/hub.ts", "RunnerHub.attach", 'ws.on("error", detached(() => this.retire(conn)));', 1, "detached"],
  ["runners/hub.ts", "RunnerHub.attach", 'ws.on("close", detached(() => this.retire(conn)));', 1, "detached"],
  [
    "runners/hub.ts",
    "RunnerHub.attach",
    'ws.on("message", detached((data: WebSocket.RawData) => { if (conn.retired) return; const raw = (data as Buffer).toString(); const bytes = Buffer.byteLength(raw); ' +
      'if (runnerState.pending.length >= MAX_PENDING_MESSAGES || runnerState.pendingBytes + bytes > MAX_PENDING_BYTES) { return this.retire(conn, 1008, "too many pending messages"); } ' +
      "runnerState.pending.push({ conn, raw, bytes }); runnerState.pendingBytes += bytes; " +
      'this.drain(runnerState).catch((err: unknown) => logError("runner inbox failed", err, { runnerId: runner.id })); }));',
    1,
    "detached",
  ],
  [
    "runners/hub.ts",
    "RunnerHub.attach",
    'conn.pings = setInterval(detached(() => { if (socket.bytesRead === read) { emitLog("runners", "warn", "runner connection silent past a ping, ended", { "dispand.runner.id": conn.runnerId }); return this.retire(conn, 1011, "no pong"); } read = socket.bytesRead; ws.ping(); if (conn.held) this.released(conn).catch((err: unknown) => logError("runner hold check failed", err, { runnerId: conn.runnerId })); }), PING_MS);',
    1,
    "detached",
  ],
  [
    "runners/hub.ts",
    "RunnerHub.retire",
    "setTimeout(() => { if (conn.ws.readyState !== WebSocket.CLOSED) conn.ws.terminate(); }, 1000).unref();",
    1,
    "no database work",
  ],
  [
    "runners/hub.ts",
    "RunnerHub.write",
    'const late = setTimeout(detached(() => { const conn = this.connectionOf.get(ws); if (conn) this.retire(conn, 1011, "write timed out"); reject(new Error("runner write timed out")); }), WRITE_DEADLINE_MS);',
    1,
    "detached",
  ],
  [
    "push/sender.ts",
    "PushSender.start",
    "const changes = this.engine.questionChanges.subscribe(ANY_WORKSPACE, { signal: this.stopping.signal });",
    1,
    "no database work",
  ],
  [
    "push/sender.ts",
    "PushSender.start",
    "this.summaries = setInterval(detached(() => void inScope(SYSTEM, () => this.summarize())), SUMMARY_EVERY_MS);",
    1,
    "detached",
  ],
  [
    "push/sender.ts",
    "PushSender.wake",
    "this.timer = setTimeout(detached(() => { this.timer = undefined; void inScope(SYSTEM, () => this.flush()); }), delay);",
    1,
    "detached",
  ],
];

test("every launch site in the engine, scheduler, hub, cloud runner and push sender is listed with why its scope is right", () => {
  const entries = ALLOWED.map((entry) => ({ entry, code: listed(entry[2]), call: entry[5] && called(entry[5]) }));
  const unplaced: string[] = [];
  const unlisted: string[] = [];
  const seen = new Map<(typeof ALLOWED)[number], string[]>();
  for (const module of MODULES) {
    const source = parse(module, readFileSync(join(import.meta.dirname, "..", module), "utf8"));
    const runs = PATTERNS.flatMap((pattern) => match(source, pattern)).map((run) => {
      const name = run.filter((t) => ts.isIdentifier(t) || ts.isPrivateIdentifier(t)).at(-1)!;
      return { name, found: site(name, run.at(-1)!) };
    });
    for (const { name, found } of [...runs, ...stringSites(source, SITE).map((found) => ({ name: found.node, found }))]) {
      const path = found && owner(found.node)?.path;
      // Neither a call nor a function declared, or outside any declaration: nothing to place it by.
      if (!found || !path) {
        unplaced.push(where(name));
        continue;
      }
      const listing = entries.find(({ entry: [m, fn], code, call }) => m === module && fn === path && code === found.code && (!call || call === found.call));
      if (listing) seen.set(listing.entry, [...(seen.get(listing.entry) ?? []), found.call]);
      else unlisted.push(`${module}#${path} (${where(found.node)}): ${found.at.getText().replace(/\s+/g, " ").slice(0, 160)}`);
    }
  }
  expect(unplaced, "a match of the former regex that is neither a call, a declaration nor a string in a function").toEqual([]);
  expect(unlisted).toEqual([]);
  // A listed site that moved or went away is listed no more: the list stays what the code holds.
  expect(ALLOWED.filter((entry) => seen.get(entry)?.length !== entry[3]).map(([m, fn, code]) => `${m}#${fn}: ${code}`)).toEqual([]);
  // An entry without its call stands for one call (or copies of it): a statement holding different launches lists each with its call.
  expect(
    ALLOWED.filter((entry) => !entry[5] && new Set(seen.get(entry)).size > 1).map(([m, fn, code]) => `${m}#${fn}: ${code}`),
    "a statement holding different launches: list each with its call",
  ).toEqual([]);
});

test("the finder reads each shape the former regex read", () => {
  const shapes = [
    "a.on(x)",
    "a?.once(x)",
    "f(...on(a))",
    "({ ...once(b) })",
    "[...subscribe(c)]",
    "1..on(x)",
    "this.#deferred.push(x)",
    "$keep(x)",
    "this.#keep(x)",
    "class A { #keep(w) {} }",
    "setInterval(f)",
    'run("x.on(y)")',
    "`a.on(${b})`",
    "/a.on(b)/g",
  ];
  const found = (code: string) => {
    const source = parse("x.ts", code);
    return PATTERNS.flatMap((pattern) => match(source, pattern)).length + stringSites(source, SITE).length;
  };
  expect(shapes.filter((code) => !SITE.test(code) || !found(code))).toEqual([]);
});
