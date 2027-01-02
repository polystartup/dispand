import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "@typescript/typescript6";
import { expect, test } from "vitest";
import { literal, match, named, onThis, optional, owner, parse, shape, statement, tokens, unwrap, where } from "../test-support-source.ts";

// Every call from the engine to a harness (`this.adapter`), to the cloud runner (`this.cloud`) or
// to a Tool step's tool (`this.toolSteps`), and every write of a session's delivery state, sits in
// a function listed here, which says why it may run where it runs. A new one fails until it is
// listed, so whoever adds it decides whether it asks the gate (`PlaceGate`). The sources are read as
// code (`test-support-source.ts`), not lines: what the former line regexes matched is found as runs
// of tokens, whatever the formatting, and each is placed in its function by the syntax tree.

const DIR = import.meta.dirname;
// The adapter the engine calls through is no caller of its own, and the tests' fake is no engine code.
const FILES = readdirSync(DIR).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.startsWith("test-support") && f !== "routing-adapter.ts");
const SOURCES = FILES.map((file) => ({ file, source: parse(file, readFileSync(join(DIR, file), "utf8")) }));
const DOT = [".", "?."];
const CALLEE = ["adapter", "cloud", "toolSteps"];
// What says whether a start, an answer or a chat message reached its session.
const DELIVERY = [
  "deliveredAt",
  "startDeliveredAt",
  "startConnection",
  "resumeAfterSession",
  "codexInputId",
  // A runner session's input numbers (protocol 43).
  "inputsNumbered",
  "inputsReceived",
  "startInput",
  "carriedIn",
  "carryFrom",
];

/**
 * - gated: asks the gate (`this.gate`) before each such call or write and each call of a holder, or makes
 *   them in the arguments of a gated function.
 * - holder: runs only where the place is held; each of its callers in the engine is listed too.
 * - forwarded: what it sends goes through an entry a process sharing the database wraps to reach the
 *   holder (the adapter's method, or this entry itself).
 * - local: this process's own runner, not a place.
 * - row: writes a session's rows and sends nothing; whatever then sends them is gated.
 */
type Kind = "gated" | "holder" | "forwarded" | "local" | "row";

/** `file#path` (`owner`'s path: a class's member, a top-level function or constant): its kind, and why. */
const CLASSIFIED: Record<string, [Kind, string]> = {
  "engine.ts#Engine.narrow": [
    "gated",
    "narrow, before the session's turn; refused, it only stores the session's permissions (a row), which the holder's next delivery sends (holderWork)",
  ],
  "engine.ts#Engine.narrowAgents": [
    "local",
    "asks which of this process's runner connections is ready (connectionFor) before a session's grants are read, sending nothing: the narrowing goes through narrow (gated)",
  ],
  "engine.ts#Engine.constructor": [
    "local",
    "hands slots its view of which runners this process sees connected (runnerOnline), sending nothing: a rule step waiting on several harnesses takes one only on a runner it sees",
  ],
  "session-starts.ts#SessionStarts.openSession": [
    "local",
    "asks whether this process sees a runner connected (runnerOnline) to order a model rule's candidates, sending nothing: one it doesn't see is only tried after the others",
  ],
  "chats.ts#Chats.interruptChat": ["forwarded", "an interrupt's waiter lives with the holder: the entry runs there"],
  "engine.ts#Engine.stopSession": [
    "forwarded",
    "a stop goes out through the hub's send (the CLI adapter), which a process sharing the database wraps to reach the runner's holder, or through the cloud runner's entries",
  ],
  "engine.ts#Engine.sendHold": ["forwarded", "a hold goes out through the hub's send (the CLI adapter), wrapped as a stop is"],
  "engine.ts#Engine.revokedRunner": [
    "forwarded",
    "a revoked runner's connection is closed through the hub (the CLI adapter), as a revoke from its page closes it",
  ],
  "engine.ts#Engine.stopCheck": ["forwarded", "a check's stop goes out through the hub's send (the CLI adapter), wrapped as a session's stop is"],
  "engine.ts#Engine.waitFor": [
    "row",
    "a waiting step's rows: its session's stop goes through stopSession (forwarded), its resume once the wait is over through handOver or resume (gated)",
  ],
  "engine.ts#Engine.correct": [
    "row",
    "a correction turn's rows: its ended session's stop goes through stopSession (forwarded, `corrected`), its resume through handOver or resume (gated)",
  ],
  "engine.ts#Engine.holdCli": ["row", "a held step's rows: its session's stop goes through stopSession (forwarded), its resume through resume (gated)"],
  "engine.ts#Engine.endStepAtRest": [
    "row",
    "a session in no turn waits for itself, as its workspace gets ready to move: its stop goes through stopSession (forwarded), its resume through resume (gated)",
  ],
  "engine.ts#Engine.steerSession": [
    "row",
    "a steered Job's unsteered session waits for itself: its stop goes through stopSession (forwarded), its resume through resume (gated)",
  ],
  "engine.ts#Engine.heldTurnEnded": ["holder", "a held session's own turn-end, from its holder; what it gives back goes again through resume (gated)"],
  "delivery.ts#Delivery.heldInputsBack": ["holder", "a held session's turn-end or end, from its holder; what it gives back goes again through resume (gated)"],
  "engine.ts#Engine.handOver": ["gated", "handOver, before what it takes (`pending_action`), its resume and the cloud runner's resumeQueued"],
  "engine.ts#Engine.redrainReleased": ["gated", "reconcile, for each step of a workspace released from its hold, before it is delivered what it is owed"],
  "engine.ts#Engine.recoverHere": ["local", "the cloud runner it recovers is this process's own; its sessions are then reconciled step by step (gated)"],
  "engine.ts#Engine.stop": ["local", "closes this process's own cloud runner"],
  "engine.ts#Engine.drain": ["local", "lets this process's own cloud runner's loops go at shutdown"],
  "session-resumes.ts#SessionResumes.reconcile": ["gated", "reconcile, for each step it lists"],
  "engine.ts#Engine.deliver": [
    "holder",
    "public code never calls it; a process sharing the database calls it for steps whose place it holds: only its own calls run its head (holderWork)",
  ],
  "engine.ts#Engine.holderWork": ["holder", "deliver's head, run only for deliver's own calls; its input section after it asks the gate per kind (inputs)"],
  "delivery.ts#Delivery.inputs": ["gated", "answer or message, per kind owed, before its hold and its rows' writes"],
  "delivery.ts#Delivery.later": [
    "local",
    "what the session's inputs wait for on this process's own connection of its runner (its catch-up), asked through the adapter",
  ],
  "delivery.ts#Delivery.writeAnswer": ["holder", "runs in inputs, in the session's write turn, past its gate"],
  "delivery.ts#Delivery.writeMessage": ["holder", "runs in inputs, in the session's write turn, past its gate"],
  "may-have-run.ts#noteMayHaveRun": [
    "row",
    "the transcript's display-only line, written delivered: it never goes to a session as itself (its words follow its answer)",
  ],
  "engine.ts#Engine.carried.interrupt": [
    "holder",
    "public code never calls it; a process sharing the database calls it for a cloud session it drives, for an interrupt carried to it",
  ],
  "engine.ts#Engine.carried.stop": [
    "holder",
    "public code never calls it; a process sharing the database calls it for a cloud session it drives, for a stop carried to it",
  ],
  "session-resumes.ts#SessionResumes.resume": ["gated", "resume, before its decision in the session's write turn"],
  "session-resumes.ts#SessionResumes.resumeHere": ["holder", "runs in the session's write turn, for resume, handOver and reconcile, past their gates"],
  "delivery.ts#Delivery.unconfirm": ["holder", "a lost session, found by its holder"],
  "delivery.ts#Delivery.reported": ["holder", "a session's own report of its inputs (received, answered), from its holder: an event's"],
  "delivery.ts#Delivery.receipt": ["holder", "a session's own receipt, from its holder: an event's, or what its runner's hello lists"],
  "delivery.ts#Delivery.receivedAtHello": ["holder", "reconcile's, for a step its gate admitted"],
  "session-starts.ts#SessionStarts.carrying": [
    "holder",
    "records what a start of resumeHere or launchHere carries, in the session's write turn, past their gates",
  ],
  "session-starts.ts#SessionStarts.startAgain": ["holder", "runs in launchHere, in the session's write turn, past its gated caller's gate"],
  "delivery.ts#Delivery.oweAgain": ["holder", "runs in resumeHere and startAgain, in the session's write turn, past their gated callers' gates"],
  "cli-harness.ts#CliHarnessAdapter.numberStart": [
    "forwarded",
    "the adapter's start numbers what the hub's sendInput then writes, which a process sharing the database wraps to reach the runner's holder, with readyConnection (the connection it is built for)",
  ],
  "cli-harness.ts#CliHarnessAdapter.numberInput": [
    "forwarded",
    "the adapter's send and answer number what the hub's sendInput then writes, wrapped as a start is",
  ],
  "delivery.ts#Delivery.unconfirmNow": ["holder", "a lost session, found by its holder"],
  "session-resumes.ts#SessionResumes.replaced": ["holder", "a resume's start written, from resumeHere in the session's write turn"],
  "session-resumes.ts#SessionResumes.retired": ["holder", "a session-ended event or a runner's report, both from the holder"],
  "engine.ts#Engine.apply": ["holder", "applies a session's own event, which comes from its holder"],
  "engine.ts#Engine.sessionEnded": ["holder", "applies a session's own end without its turn's, which comes from its holder"],
  "engine.ts#Engine.turnOver": ["holder", "apply's, for a session's own turn-end, which comes from its holder"],
  "engine.ts#Engine.turnEnded": ["holder", "turnOver's, for a session's own turn-end, which comes from its holder"],
  "engine.ts#Engine.applyEvent": ["holder", "applies a session's own event, which comes from its holder"],
  "engine.ts#Engine.handleEvent": ["holder", "a session's own event, which comes from its holder"],
  "engine.ts#Engine.onHarnessEvent": ["holder", "called by the hub for the runner connected here, and by onCloudEvent"],
  "engine.ts#Engine.onCloudEvent": ["holder", "called by this process's cloud runner for the session it drives"],
  "delivery.ts#Delivery.dropSteers": ["holder", "a lost or ended session's steers, found by its holder"],
  "tool-calls.ts#ToolCalls.startTool": ["gated", "tool, before the step's claim"],
  "session-starts.ts#SessionStarts.launch": ["gated", "launch, before its decision in the session's write turn and the grant"],
  "session-starts.ts#SessionStarts.launchHere": ["holder", "runs in the session's write turn, for launch, reconcile and resumeHere, past their gates"],
  "session-starts.ts#SessionStarts.dispatch": ["holder", "launchHere's, in the session's write turn, past its gated caller's gate"],
  "delivery.ts#Delivery.delivered": ["holder", "marks what a delivery or a resume past the gate wrote to a cloud session"],
  "delivery.ts#Delivery.admitCodexInput": ["holder", "a delivery's write, past the gate"],
  "step-lifecycle.ts#NO_TURN": ["row", "a new session's rows: its start goes through launch (gated)"],
  "step-lifecycle.ts#NEW_SESSION": ["row", "a new session's rows: its start goes through launch (gated)"],
  "step-lifecycle.ts#replacement": ["row", "a new session's rows: its start goes through resume (gated)"],
  "step-lifecycle.ts#freshSession": ["row", "a fresh session's rows: its start goes through openSession's launch (gated)"],
  "step-lifecycle.ts#freshAfterWake": [
    "row",
    "the transcript's line of a fresh session after a wait, sent to no one as itself: its session's start goes through openSession's launch (gated)",
  ],
  "step-lifecycle.ts#retell": ["row", "which messages a fresh session is told and sent: they go after its launch (gated)"],
  "step-lifecycle.ts#forgetInputs": ["row", "a new session id's: its messages keep no number of the former one, and go through the delivery claim (gated)"],
};

/** Where the engine asks for each kind of work (`this.admits("…"`), by `file#path`, once per ask: a move or a new ask fails until listed. */
const ASKED: Record<string, string[]> = {
  launch: ["session-starts.ts#SessionStarts.launch"],
  resume: ["session-resumes.ts#SessionResumes.resume"],
  handOver: ["engine.ts#Engine.handOver"],
  wake: ["engine.ts#Engine.wake"],
  flush: ["question-flow.ts#QuestionFlow.answer"],
  narrow: ["engine.ts#Engine.narrow"],
  // Once per kind per pass, before the rows.
  answer: ["delivery.ts#Delivery.inputs"],
  message: ["delivery.ts#Delivery.inputs"],
  reconcile: ["engine.ts#Engine.redrainReleased", "session-resumes.ts#SessionResumes.followMoved", "session-resumes.ts#SessionResumes.reconcile"],
  tool: ["tool-calls.ts#ToolCalls.startTool"],
  failTool: ["tool-calls.ts#ToolCalls.failInterruptedTools"],
};

/**
 * A part's file, and the engine's field holding that part: a holder of the part is called from another class
 * as `this.<field>.<holder>(` (`this.delivery.delivered(`), found so in every file read.
 */
const PARTS: Record<string, string> = { "delivery.ts": "delivery", "session-starts.ts": "starts", "session-resumes.ts": "resumes" };

type Site = { file: string; at: ts.Node; what: string };
type Call = { call: ts.CallExpression | ts.NewExpression; self: ts.Node; names: string[] };

/** Every call on `this` in `source` (`this.launch(`, `this.adapter.send(`), read through `?.`, `!`, parentheses and `as`. */
function thisCalls(source: ts.SourceFile): Call[] {
  const calls: Call[] = [];
  const visit = (node: ts.Node) => {
    const on = (ts.isCallExpression(node) || ts.isNewExpression(node)) && onThis(node.expression);
    if (on) calls.push({ call: node, ...on });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}
const CALLS = new Map(SOURCES.map(({ file, source }) => [file, thisCalls(source)]));

/** The calls of `this.<names>` in `file`, which must hold every run of tokens `pattern` matches there (by its `this`): `unclaimed` gets the others. */
function callsOf(file: string, names: (call: Call) => boolean, pattern: Parameters<typeof match>[1], unclaimed: string[]): Call[] {
  const calls = CALLS.get(file)!.filter(names);
  for (const [self] of match(SOURCES.find((s) => s.file === file)!.source, pattern)) if (!calls.some((c) => c.self === self)) unclaimed.push(where(self!));
  return calls;
}

const isName = (token: ts.Node) => ts.isIdentifier(token) || ts.isPrivateIdentifier(token);
const delivery = (token: ts.Node) => named(...DELIVERY)(token) || (ts.isStringLiteral(token) && DELIVERY.includes(token.text));
const key = (site: Site) => `${site.file}#${owner(site.at)?.path ?? `? (${where(site.at)})`}`;
const kinds = (kind: Kind) =>
  Object.entries(CLASSIFIED)
    .filter(([, [k]]) => k === kind)
    .map(([k]) => k);

/**
 * Each call of an adapter, the cloud runner or a Tool step's tool (the old line regex's
 * `this.adapter.send(`, `this.cloud?.close?.(`, and calls only the tree shows, such as
 * `(this.adapter as A).send(`), each delivery field (`deliveredAt:` as a property, a type's member,
 * a parameter or a ternary's branch, as the old regex matched it; and a shorthand `{ deliveredAt }`),
 * each call of a holder in its file (`this.resumeHere(`), and each call of a part's holder through its field in any file
 * (`this.delivery.delivered(`).
 */
function sites(unclaimed: string[]): Site[] {
  return SOURCES.flatMap(({ file, source }) => {
    const callee = callsOf(
      file,
      (c) => c.names.length === 2 && CALLEE.includes(c.names[0]!),
      ["this", DOT, named(...CALLEE), optional("!"), DOT, isName, optional("!"), optional("?."), "("],
      unclaimed,
    ).map((c) => ({ file, at: c.self, what: c.names.join(".") }));
    const fields = [
      ...match(source, [delivery, ":"]).map(([name]) => name!),
      ...tokens(source).filter((t) => delivery(t) && ts.isShorthandPropertyAssignment(t.parent)),
    ].map((name) => ({ file, at: name, what: name.getText() }));
    const holderCalls = kinds("holder")
      .filter((h) => h.startsWith(`${file}#`))
      .flatMap((h) => {
        // Any `this.<holder>(` of the file, as the old regex took it, whichever class it is in.
        const member = h.split(".").at(-1)!.split(" ").at(-1)!; // `Engine.static dispatch` is called as `this.dispatch(`
        return callsOf(
          file,
          (c) => c.names.length === 1 && c.names[0] === member,
          ["this", DOT, named(member), optional("!"), optional("?."), "("],
          unclaimed,
        ).map((c) => ({ file, at: c.self, what: `calls ${member}` }));
      });
    // Any `this.<part>.<holder>(` of a part's holder, through the field that holds the part, in this file.
    const partCalls = kinds("holder").flatMap((h) => {
      const part = PARTS[h.split("#")[0]!];
      if (!part) return [];
      const member = h.split(".").at(-1)!;
      return callsOf(
        file,
        (c) => c.names.length === 2 && c.names[0] === part && c.names[1] === member,
        ["this", DOT, named(part), optional("!"), DOT, named(member), optional("!"), optional("?."), "("],
        unclaimed,
      ).map((c) => ({ file, at: c.self, what: `calls ${part}.${member}` }));
    });
    return [...callee, ...fields, ...holderCalls, ...partCalls];
  });
}

test("every adapter and cloud runner call site is classified", () => {
  // A part's holders are called from other classes through the field that holds the part: each such file has one.
  expect([...new Set(kinds("holder").map((h) => h.split("#")[0]!))].filter((f) => f !== "engine.ts" && !PARTS[f])).toEqual([]);
  const unclaimed: string[] = [];
  const all = sites(unclaimed);
  // Each part's field is the one Engine calls through: a stale name would find no call and check nothing.
  expect(Object.values(PARTS).filter((p) => !all.some((s) => s.what.startsWith(`calls ${p}.`)))).toEqual([]);
  // A run of tokens the old line regexes matched that the tree shows as no such call: nothing to place it by.
  expect(unclaimed).toEqual([]);
  // Every function with a site, or calling a holder, is listed; nothing listed has neither.
  expect(all.filter((s) => !CLASSIFIED[key(s)]).map((s) => `${key(s)}: ${s.what} at ${where(s.at)}`)).toEqual([]);
  const found = new Set(all.map(key));
  expect(
    Object.keys(CLASSIFIED)
      .filter((k) => !found.has(k))
      .sort(),
  ).toEqual([]);
  // A gated function asks before each site and each call of a holder, or makes it in a gated call's
  // arguments. What lets it pass is exactly the old regexes' `this.gate` and `this.<gated>(`, in the
  // same function (by its declaration, not its name).
  const gated = kinds("gated");
  for (const site of all.filter((s) => gated.includes(key(s)))) {
    const { source } = SOURCES.find((s) => s.file === site.file)!;
    const fn = owner(site.at)!.node;
    const asked = match(source, ["this", ".", "gate"]).some(([self]) => owner(self!)?.node === fn && self!.getStart() < site.at.getStart());
    const members = gated.filter((g) => g.startsWith(`${site.file}#`)).map((g) => g.split(".").at(-1)!.split(" ").at(-1)!);
    const inside = match(source, ["this", ".", members, "("]).some(([self, , , open]) => {
      const call = open!.parent;
      return (
        owner(self!)?.node === fn &&
        (ts.isCallExpression(call) || ts.isNewExpression(call)) &&
        open!.getStart() < site.at.getStart() &&
        site.at.getEnd() <= call.getEnd()
      );
    });
    expect(asked || inside, `${key(site)} asks the gate before ${site.what} at ${where(site.at)}`).toBe(true);
  }
});

test("each kind of work is asked where it is listed", () => {
  const unclaimed: string[] = [];
  const either = shape((statement("table === questions") as ts.ExpressionStatement).expression);
  const asked: Record<string, string[]> = {};
  // In every file read, so a part split out of the engine with its own `admits` is read as engine.ts is.
  const admits = FILES.flatMap((file) =>
    callsOf(file, (c) => c.names.length === 1 && c.names[0] === "admits", ["this", DOT, named("admits"), optional("!"), optional("?."), "("], unclaimed).map(
      ({ call }) => ({ file, call }),
    ),
  );
  for (const { file, call } of admits) {
    // A literal, or `table === questions ? "answer" : "message"`, which asks either; anything else (a
    // name holding one, say) fails, as what it asks can't be read here.
    const work = call.arguments?.[0] && unwrap(call.arguments[0]);
    const branches = work && ts.isConditionalExpression(work) && shape(work.condition) === either ? [work.whenTrue, work.whenFalse] : [work];
    for (const w of branches) {
      const kind = literal(w);
      expect(kind, `${where(call)}: ${call.getText()} asks a kind of work given as a literal`).toBeDefined();
      (asked[kind!] ??= []).push(`${file}#${owner(call)!.path}`);
    }
  }
  expect(unclaimed).toEqual([]);
  expect(Object.fromEntries(Object.entries(asked).map(([work, fns]) => [work, fns.sort()]))).toEqual(ASKED);
});
