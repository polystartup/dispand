import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";
import { match, named, onThis, optional, owner, parse, shape, statement, statementOf, tokens, unwrap, where } from "../test-support-source.ts";

// An answer or a chat message goes to a session once per decision, and that decision is made at
// use: only the step's sender writes it (`Delivery.inputs`), one row at a time in the session's write
// turn (`Delivery.inTurn`), and each row's writer reads it anew there and hands the write the row as it
// is then, never one read earlier. A runner's adapter numbers what it writes (protocol 43): a number
// already on the runner's connection is written once. A row is delivered only once it reached the
// session: when the cloud runner took it, or at its receipt.
// These checks fail on a new path that skips that, so whoever adds it decides. The sources are read as code (`test-support-source.ts`), not
// lines: what the former line regexes matched is found as runs of tokens, whatever the formatting.

const SRC = join(import.meta.dirname, "..");
const ENGINE = "engine/engine.ts";
// The step's sender (`Delivery`): the only writer of a session's inputs.
const SENDER = "engine/delivery.ts";
const DOT = [".", "?."];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? files(join(dir, e.name))
      : e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") && !e.name.startsWith("test-support")
        ? [join(dir, e.name)]
        : [],
  );
}
/** The package's sources (under `src`), parsed when first read: only those holding a name a check looks for. */
const SOURCES = files(SRC).map((path) => {
  const text = readFileSync(path, "utf8");
  let source: ts.SourceFile | undefined;
  const file = relative(SRC, path).split(sep).join("/");
  return { file, text, source: () => (source ??= parse(file, text)) };
});

/**
 * `this.adapter.send`, `.answer` and `.steer` in `source`, called or not, as the old regex matched
 * them (`this.adapter.steer ? …`), read through `?.`, `!`, parentheses and `as`. Each run of tokens
 * that regex matched must be one of them; `unclaimed` gets those that aren't.
 */
function adapterWrites(source: ts.SourceFile, unclaimed: string[]): { self: ts.Node; what: string }[] {
  const writes: { self: ts.Node; what: string }[] = [];
  const visit = (node: ts.Node) => {
    const on = ts.isPropertyAccessExpression(node) && onThis(node);
    if (on && on.names.length === 2 && on.names[0] === "adapter" && ["send", "answer", "steer"].includes(on.names[1]!))
      writes.push({ self: on.self, what: on.names.join(".") });
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const [self] of match(source, ["this", DOT, named("adapter"), optional("!"), DOT, named("send", "answer", "steer")]))
    if (!writes.some((w) => w.self === self)) unclaimed.push(where(self!));
  return writes;
}

test("every write of an answer, a chat message or a steer to a session is its sender's, in the session's write turn, on its row read anew", () => {
  const unclaimed: string[] = [];
  const writes = SOURCES.filter((s) => s.text.includes("adapter")).flatMap(({ file, source }) =>
    adapterWrites(source(), unclaimed).map((w) => ({ file, ...w })),
  );
  expect(unclaimed).toEqual([]);
  const sender = writes.filter((w) => w.file === SENDER);
  expect(sender.length).toBeGreaterThan(0);
  const source = SOURCES.find((s) => s.file === SENDER)!.source();
  // Each comes after its row is read anew (`this.owedAnswer(`, `this.owedMessage(`) in its own function: the same
  // declaration, not one of the same name.
  const reads = match(source, ["this", ".", ["owedAnswer", "owedMessage"], "("]).map(([self]) => self!);
  const read = (w: (typeof writes)[number]) => {
    const fn = owner(w.self)?.node;
    return !!fn && reads.some((r) => owner(r)?.node === fn && r.getStart() < w.self.getStart());
  };
  expect(sender.filter((w) => !read(w)).map((w) => `${owner(w.self)?.path}: this.${w.what} at ${where(w.self)}`)).toEqual([]);
  // Those functions are called only by the sender's input section, each inside the arguments of its session's
  // write turn (`this.inTurn(`), so one row of a session is decided and written at a time.
  const writers = [...new Set(sender.map((w) => owner(w.self)!.path.split(".").at(-1)!))].sort();
  expect(writers).toEqual(["writeAnswer", "writeMessage"]);
  const inTurn = (node: ts.Node) =>
    !!ts.findAncestor(
      node.parent,
      (n) => ts.isCallExpression(n) && onThis(n.expression)?.names.join(".") === "inTurn" && n.arguments.some((a) => a.pos <= node.pos && node.end <= a.end),
    );
  const calls = match(source, ["this", ".", writers, "("]).map(([self]) => ({ self: self!, path: owner(self!)?.path, inTurn: inTurn(self!) }));
  expect(calls.map(({ self, path, inTurn }) => [path, self.parent.getText().split("(")[0], inTurn])).toEqual([
    ["Delivery.inputs", "this.writeAnswer", true],
    ["Delivery.inputs", "this.writeMessage", true],
  ]);
  // Nowhere else in the package does an engine's adapter get them.
  expect([...new Set(writes.filter((w) => w.file !== SENDER).map((w) => w.file))]).toEqual([]);
});

// Named so their entries below fit on one line. `Delivery.delivered` marks only an unnumbered (cloud) session's rows at
// the write; `Delivery.heldInputsBack` owes again what a held session may not have read.
const DELIVERED_ANSWER =
  "await tx.update(questions).set({ deliveredAt: at }).where(and(inArray(questions.id, ids), isNull(questions.deliveredAt), eq(questions.sessionId, sessionId), exists(unnumbered)));";
const DELIVERED_MESSAGE =
  "await tx.update(messages).set({ deliveredAt: at, writtenAt: sql`coalesce(${messages.writtenAt}, ${at})` }).where(and(inArray(messages.id, ids), isNull(messages.deliveredAt), inArray(messages.stepRunId, unnumbered)));";
const HELD_MESSAGES =
  "if (sent.length) await tx.update(messages).set({ deliveredAt: null, input: null, carriedIn: null }).where(and(eq(messages.stepRunId, step.id), inArray(messages.id, sent.map((m) => m.id))));";
const HELD_CODEX_MESSAGE =
  "await tx.update(messages).set({ deliveredAt: null, input: null, carriedIn: null }).where(and(eq(messages.id, step.codexInputId), eq(messages.stepRunId, step.id)));";
const HELD_CODEX_ANSWER =
  "await tx.update(questions).set({ deliveredAt: null, input: null, carriedIn: null }).where(and(eq(questions.id, step.codexInputId), eq(questions.stepRunId, step.id)));";
const LOST_MESSAGES =
  'await tx.update(messages).set({ deliveredAt: null }).where(and(eq(messages.stepRunId, step.id), eq(messages.role, "user"), gte(messages.deliveredAt, since), step.harness?.kind === "codex" ? eq(messages.id, step.codexInputId ?? "") : undefined));';
const LOST_ANSWERS =
  'const unconfirmed = await tx.update(questions).set({ deliveredAt: null, orphaned: true }).where(and(eq(questions.sessionId, step.sessionId!), eq(questions.status, "answered"), gte(questions.deliveredAt, since))).returning();';
const DROPPED_STEERS =
  'if (dropped.length && step.harness?.kind === "codex") await tx.update(messages).set({ deliveredAt: null, input: null, carriedIn: null }).where(inArray(messages.id, dropped.map((d) => d.id)));';
const RECEIVED_MESSAGES =
  "await tx.update(messages).set({ deliveredAt: at, writtenAt: sql`coalesce(${messages.writtenAt}, ${at.toISOString()}::timestamptz)` }).where(and(eq(messages.stepRunId, step.id), upTo(messages)));";
const RECEIVED_ANSWERS = "await tx.update(questions).set({ deliveredAt: at }).where(and(eq(questions.sessionId, step.sessionId!), upTo(questions)));";
const OWED_ANSWERS =
  "if (answers.length) await tx.update(questions).set({ deliveredAt: null, input: null, carriedIn: null, orphaned: true }).where(inArray(questions.id, answers));";
const OWED_MESSAGES = "if (owed.length) await tx.update(messages).set({ deliveredAt: null, input: null, carriedIn: null }).where(inArray(messages.id, owed));";

/** [file, the function it is in (`owner`'s path), its statement, how many such statements, why it writes `delivered_at`]. */
const WRITES: [string, string, string, number, string][] = [
  // What reached a session whose adapter numbers nothing (the cloud runner's, which took it): delivered.
  // A session its runner's adapter numbered (protocol 43) waits for its receipt.
  [SENDER, "Delivery.delivered", DELIVERED_ANSWER, 1, "a cloud session's answer"],
  [SENDER, "Delivery.delivered", DELIVERED_MESSAGE, 1, "a cloud session's chat message, keeping its first write"],
  // On boot, before the engine decides on the session: what a cloud session holds by its id reached it, though a restart kept that from being recorded.
  [
    "cloud/runner.ts",
    "CloudRunner.receive",
    "await this.db.update(messages).set({ deliveredAt: at, writtenAt: sql`coalesce(${messages.writtenAt}, ${at})` }).where(and(inArray(messages.id, ids), isNull(messages.deliveredAt)));",
    1,
    "chat messages",
  ],
  [
    "cloud/runner.ts",
    "CloudRunner.receive",
    "await this.db.update(questions).set({ deliveredAt: at }).where(and(inArray(questions.id, ids), isNull(questions.deliveredAt)));",
    1,
    "answers given as words",
  ],
  // A session found lost: what was written to it since its start proves nothing, and goes again.
  [SENDER, "Delivery.unconfirm", LOST_MESSAGES, 1, "chat messages"],
  [SENDER, "Delivery.unconfirm", LOST_ANSWERS, 1, "answers, as words"],
  [SENDER, "Delivery.dropSteers", DROPPED_STEERS, 1, "a steer Codex may not have taken goes again"],
  // A session held at a limit, at its held turn-end and at its end: what it may not have read goes again in its resume's prompt, its claim gone.
  [SENDER, "Delivery.heldInputsBack", HELD_MESSAGES, 1, "the chat's messages its cut turn didn't answer"],
  [SENDER, "Delivery.heldInputsBack", HELD_CODEX_MESSAGE, 1, "Codex's input, a message"],
  [SENDER, "Delivery.heldInputsBack", HELD_CODEX_ANSWER, 1, "Codex's input, an answer"],
  // A runner's receipt (protocol 43), or what its hello lists: what it took is delivered, a numbered start's carriage too.
  [SENDER, "Delivery.receipt", RECEIVED_MESSAGES, 1, "chat messages numbered or carried up to the receipt's number"],
  [SENDER, "Delivery.receipt", RECEIVED_ANSWERS, 1, "answers numbered or carried up to the receipt's number"],
  // A resume's start, first built or built again: what it doesn't carry, received by the lost session or not, follows it as owed.
  [SENDER, "Delivery.oweAgain", OWED_ANSWERS, 1, "answers, as words"],
  [SENDER, "Delivery.oweAgain", OWED_MESSAGES, 1, "chat messages"],
  // Provider activity proves the admitted Codex input (claimed when it was sent) arrived.
  [
    ENGINE,
    "Engine.apply",
    "await tx.update(messages).set({ deliveredAt: new Date(), writtenAt: sql`coalesce(${messages.writtenAt}, now())` }).where(eq(messages.id, step.codexInputId));",
    1,
    "turn-start: Codex's input",
  ],
  [
    ENGINE,
    "Engine.apply",
    "await tx.update(questions).set({ deliveredAt: new Date() }).where(eq(questions.id, step.codexInputId));",
    1,
    "turn-start: Codex's input",
  ],
  // A chat on a fresh session (reopened, or following its harness): told the conversation through the agent's last answer, sent what it never had.
  [
    "engine/step-lifecycle.ts",
    "retell",
    'if (answer) await tx.update(messages).set({ deliveredAt: new Date() }).where(and(eq(messages.stepRunId, stepId), eq(messages.role, "user"), isNull(messages.deliveredAt), sql`${messages.position} < ${answer.position}`, lt(messages.writtenAt, answer.createdAt)));',
    1,
    "told in the fresh session's start prompt: only what the old session had before that answer began",
  ],
  [
    "engine/step-lifecycle.ts",
    "retell",
    'if (answer) await tx.update(messages).set({ deliveredAt: null }).where(and(eq(messages.stepRunId, stepId), eq(messages.role, "user"), isNotNull(messages.deliveredAt), gte(messages.writtenAt, answer.createdAt)));',
    1,
    "written once that answer had begun: not one it answered",
  ],
  [
    "engine/step-lifecycle.ts",
    "retell",
    'await tx.update(messages).set({ deliveredAt: null }).where(and(eq(messages.stepRunId, stepId), eq(messages.role, "user"), isNotNull(messages.deliveredAt), answer ? sql`${messages.position} > ${answer.position}` : undefined));',
    1,
    "the fresh session hasn't had them",
  ],
];

const delivery = (token: ts.Node) => named("deliveredAt")(token) || (ts.isStringLiteral(token) && token.text === "deliveredAt");

test("delivered_at is written only at the listed sites", () => {
  const listed = WRITES.map((entry) => ({ entry, shape: shape(statement(entry[2])) }));
  const unclaimed: string[] = [];
  const unlisted: string[] = [];
  const seen = new Map<(typeof WRITES)[number], number>();
  for (const { file, source } of SOURCES.filter((s) => s.text.includes("deliveredAt"))) {
    // Every `.set(` call, read through `?.`, `!`, parentheses and `as`; each run of tokens the old
    // regex started with (`.set(`) must be one of them.
    const calls: { call: ts.CallExpression; name: ts.Node }[] = [];
    const visit = (node: ts.Node) => {
      const callee = ts.isCallExpression(node) && unwrap(node.expression);
      if (callee && ts.isPropertyAccessExpression(callee) && callee.name.text.replace(/^#/, "") === "set") calls.push({ call: node, name: callee.name });
      ts.forEachChild(node, visit);
    };
    visit(source());
    for (const [dot, name] of match(source(), [DOT, named("set"), optional("!"), optional("?."), "("]))
      if (!calls.some((c) => c.name === name)) unclaimed.push(where(dot!));
    // A write of either field, in the values (the first argument, where the old regex's `.set({` read
    // it): a name followed by `:` as that regex took it (a ternary's branch too), or a member of an
    // object named so (`"deliveredAt":`, a shorthand `{ deliveredAt }`), however that object is held
    // (a spread `...(c && { deliveredAt })`, `as`). A mention without either, such as a value, reads it.
    const writes = (values: ts.Node) =>
      match(values, [delivery, ":"]).length > 0 ||
      tokens(values).some((t) => delivery(t) && ts.isObjectLiteralElementLike(t.parent) && (t.parent as ts.ObjectLiteralElement).name === t);
    for (const { call } of calls.filter(({ call }) => call.arguments[0] && writes(call.arguments[0]))) {
      const fn = owner(call)?.path;
      const site = shape(statementOf(call));
      const found = listed.find(({ entry: [f, path], shape }) => f === file && path === fn && shape === site);
      if (found) seen.set(found.entry, (seen.get(found.entry) ?? 0) + 1);
      else unlisted.push(`${file}#${fn ?? "?"} (${where(call)}): ${statementOf(call).getText().replace(/\s+/g, " ")}`);
    }
  }
  expect(unclaimed).toEqual([]);
  expect(unlisted).toEqual([]);
  // A listed site that moved or went away is listed no more: the list stays what the code holds.
  expect(WRITES.filter((entry) => seen.get(entry) !== entry[3]).map(([f, fn, code]) => `${f}#${fn}: ${code}`)).toEqual([]);
});
