import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "@typescript/typescript6";
import { expect, test } from "vitest";
import { match, named, optional, owner, parse, where } from "../test-support-source.ts";

// A waiting step (its open wait) is held by one check, in `rootGoing`, that every path setting a step going asks: a
// resume, a start, a delivery, a wake. Each function asking it, each that starts a session or restarts a cloud one, and each
// that reads a step's open wait, is listed here with why. A new one fails until it is listed, so whoever adds a path that
// sets a step going decides whether it asks the hold, and a second check of a wait beside `rootGoing` is seen.

const DIR = import.meta.dirname;
const FILES = readdirSync(DIR).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.startsWith("test-support") && f !== "routing-adapter.ts");
const SOURCES = FILES.map((file) => ({ file, source: parse(file, readFileSync(join(DIR, file), "utf8")) }));

/** The functions asking the hold (`rootGoing`): what each does when refused. */
const ASKS: Record<string, string> = {
  "chats.ts#Chats.chatInput": "a chat's message is held, kept for when its root goes on",
  "chats.ts#Chats.endWait": "a message that ends a held chat's wait reads the hold again, for its own path to keep it",
  "delivery.ts#Delivery.admitCodexInput": "nothing is admitted to a held Codex session",
  "delivery.ts#Delivery.going": "nothing is delivered to a held step; it is held instead",
  "engine.ts#Engine.handOver": "a step handed a slot while held gives it back and stays held",
  "engine.ts#Engine.holderWork": "a held step's owed work isn't sent; it goes on with its root",
  "engine.ts#Engine.recoverHere": "a cloud session recovered after a restart doesn't go on while held",
  "engine.ts#Engine.turnEnded": "a turn ended with a message owed gives its place back while held",
  "engine.ts#Engine.wakeForOwed": "a held step owed a message is held instead of woken",
  "engine.ts#Engine.wakeIdle": "a held idle step isn't woken",
  "question-flow.ts#QuestionFlow.toSession": "an answer to a held step is kept, and goes once it goes on",
  "session-resumes.ts#SessionResumes.reconcile": "a live session listed again is held rather than delivered to",
  "session-resumes.ts#SessionResumes.resumeHere": "a resume of a held step holds it instead (`BudgetHolds.hold` keeps its wait)",
  "session-starts.ts#SessionStarts.launch": "a start handed its slot while held gives it back, held",
  "session-starts.ts#SessionStarts.openSession": "a step about to start is held instead",
};

/** The functions starting a session, or a cloud session's loop again: the hold they are behind. */
const STARTS: Record<string, string> = {
  "session-starts.ts#SessionStarts.dispatch": "sends a start `launch`, `openSession` or `resumeHere` wrote after asking the hold",
  "engine.ts#Engine.handOver": "restarts a cloud session's loop after `rootGoing`, in the same function",
};

/** The reads of a step's open wait (`waitOpen`) outside `rootGoing`: why each isn't the hold. */
const READS: Record<string, string> = {
  "roots.ts#rootGoing": "the hold itself",
  "engine.ts#Engine.waiting":
    "a cloud session's next call, mid-turn, after its tool made the wait: a tool call isn't run, a model call lets go (`reserveCall`)",
};

function sites(pattern: Parameters<typeof match>[1]) {
  return SOURCES.flatMap(({ file, source }) =>
    match(source, pattern).flatMap((run) => {
      // A function's own declaration is no call of it.
      if (ts.isFunctionDeclaration(run[0]!.parent)) return [];
      const at = owner(run[0]!);
      if (!at) throw new Error(`can't place ${where(run[0]!)}`);
      return [`${file}#${at.path}`];
    }),
  );
}

test.each([
  ["asks the hold", sites([named("rootGoing"), "("]), ASKS],
  ["starts a session", sites([[".", "?."], ["start", "resumeQueued"], optional("?."), "("]), STARTS],
  ["reads an open wait", sites([named("waitOpen"), "("]), READS],
])("every function that %s is listed, and every one listed still does", (_, found, listed) => {
  expect([...new Set(found)].sort()).toEqual(Object.keys(listed).sort());
});
