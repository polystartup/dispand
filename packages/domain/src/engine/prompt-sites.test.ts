import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "@typescript/typescript6";
import { expect, test } from "vitest";
import { callOf, literal, owner, parse, unwrap, where } from "../test-support-source.ts";

// Every place the server (the engine and the cloud loop) gives a model session text sits in a
// function listed here, which says where that text comes from: a start's `prompt` or
// `systemPrompt`, a message or a steer (`adapter.send`, `adapter.steer`), a user turn of the cloud
// loop (`role: "user"`). A new one fails until it is listed, so whoever adds it decides whether
// someone else's text goes in it; if it does, that text goes through `prompt-data.ts`, in a block.
// The runner writes one such text itself, an ask's answer (`apps/runner/src/outcome.ts`). The
// sources are read as code (`test-support-source.ts`), formatting aside.

const SRC = join(import.meta.dirname, "..");
const ENGINE = readdirSync(import.meta.dirname)
  .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
  .map((f) => join(import.meta.dirname, f));
const FILES = [...ENGINE, join(SRC, "cloud/runner.ts")];
const SOURCES = FILES.map((path) => ({ file: relative(SRC, path), source: parse(path, readFileSync(path, "utf8")) }));

/**
 * - rendered: a template filled by `renderPrompt`, someone else's values in blocks;
 * - answers: `answerText`, an agent's answer in a block;
 * - own: the words of the prompt's own author (a person's message, the agent's instructions) or the
 *   platform's text;
 * - guidance: text others wrote that is meant to steer the agent (memory), bounded by its own rules;
 * - carried: text another listed site made, passed on whole;
 * - none: no text a session gets.
 */
type Kind = "rendered" | "answers" | "own" | "guidance" | "carried" | "none";

/** `file#path` (`owner`'s path): its kind, how many sites it holds, and why. */
const CLASSIFIED: Record<string, [Kind, number, string]> = {
  "engine/engine.ts#Engine.createJob": ["own", 1, "the snapshot's system prompt: the agent's instructions"],
  "engine/chats.ts#Chats.chatInput": ["own", 1, "the person's own message, stored to send"],
  "engine/engine.ts#Engine.addContext": ["own", 1, "the message of the person a Job runs for, stored to send at its next turn"],
  "engine/chats.ts#Chats.steer": ["own", 1, "the person's own queued message, stored to steer with"],
  "engine/chats.ts#Chats.sendQueued": ["own", 1, "the person's own queued messages, stored to go with a wake"],
  "engine/helpers.ts#reported": [
    "none",
    2,
    "what a helper was asked, kept for its Job's page at its start or at its first report that tells it: no session is given it",
  ],
  "engine/may-have-run.ts#noteMayHaveRun": ["own", 1, "the platform's fixed text that an answer may already have run, shown in the transcript"],
  "engine/session-resumes.ts#SessionResumes.resumeHere": ["carried", 2, "`resumePrompt`: the start's prompt, `answerText`'s answers and the owner's messages"],
  "engine/session-starts.ts#SessionStarts.launchHere": [
    "carried",
    1,
    "`resumePrompt`: the conversation told again to a fresh session, and the person's messages it answers",
  ],
  "engine/session-starts.ts#SessionStarts.startAgain": [
    "carried",
    1,
    "`resumePrompt` again, for a resume's start that never reached its runner: what it carried, each answer checked again",
  ],
  "engine/session-starts.ts#SessionStarts.openSession": [
    "rendered",
    3,
    "the rendered step instructions and conversation history, sent as a prompt or as initial cloud context",
  ],
  "engine/step-lifecycle.ts#freshAfterWake": ["own", 1, "the platform's fixed text that a new session went on after a wait, told the conversation"],
  "engine/waits.ts#writeWaitOver": [
    "own",
    1,
    "the platform's text that a wait is over (`waitOverText`): its time, the linked Jobs' ids and outcomes, their agents' names in a data block; a source wait's (`wakeText`): its id, and the labels and values people or agents wrote in a data block",
  ],
  "engine/delivery.ts#Delivery.writeAnswer": ["answers", 1, "an orphaned answer as words (`answerText`)"],
  "engine/delivery.ts#Delivery.writeMessage": ["own", 2, "the person's own message"],
  "engine/job-def.ts#jobDef": [
    "rendered",
    4,
    "the step's template: the trigger's instructions and the platform's prompts, filled by `renderPrompt` in `openSession`",
  ],
  "engine/job-reads.ts#withMemory": [
    "guidance",
    2,
    "the agent's instructions, the time zone, and the memory the owner and agents keep for later Jobs (`docs/security/agents.md`)",
  ],
  "engine/session-harness.ts#sessionHarness": ["own", 4, "the agent's instructions, its additional instructions after them"],
  "engine/answers.ts#resumePrompt": ["carried", 2, "the start's prompt, `answerText`'s answers and the owner's messages"],
  "engine/routing-adapter.ts#RoutingAdapter.send": ["carried", 1, "forwards what the engine sends"],
  "engine/routing-adapter.ts#RoutingAdapter.steer": ["carried", 2, "forwards what the engine sends"],
  "engine/problems.ts#startProblem": ["none", 2, "names the start's fields in a problem's message"],
  "engine/views.ts#stepView": ["none", 1, "the step's prompt as its session got it, shown to the owner"],
  "cloud/runner.ts#CloudRunner.start": ["carried", 3, "the start's prompt, system prompt and initial conversation context"],
  "cloud/runner.ts#CloudRunner.modelCall": [
    "carried",
    2,
    "the queued messages and answers the engine sent, and the platform's reminder of the outputs to give",
  ],
  "cloud/runner.ts#CloudRunner.resolveTurnLimit": ["own", 1, "the platform's line that the person chose Go on at the bound of model calls"],
};

type Site = { file: string; at: ts.Node; what: string };

const PROMPTS = ["prompt", "systemPrompt", "initialContext"];

/** Each prompt, system prompt or initial context given an object, each `adapter.send(` or `.steer(`, and each `role: "user"`. */
function sites(): Site[] {
  return SOURCES.flatMap(({ file, source }) => {
    const found: Site[] = [];
    const visit = (node: ts.Node) => {
      if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && ts.isIdentifier(node.name)) {
        if (PROMPTS.includes(node.name.text)) found.push({ file, at: node, what: node.name.text });
        if (node.name.text === "role" && ts.isPropertyAssignment(node) && literal(node.initializer) === "user")
          found.push({ file, at: node, what: 'role: "user"' });
      }
      if (ts.isPropertyAccessExpression(node) && ["send", "steer"].includes(node.name.text) && callOf(node.name)) {
        // `this.adapter.send(`, `adapter.send(`, `(await this.adapterOf(id)).send(`.
        const held = unwrap(node.expression);
        const on = ts.isAwaitExpression(held) ? unwrap(held.expression) : held;
        const callee = ts.isCallExpression(on) ? on.expression : on;
        const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
        if (name === "adapter" || name === "adapterOf") found.push({ file, at: node, what: node.getText() });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  });
}

const key = (site: Site) => `${site.file}#${owner(site.at)?.path ?? `? (${where(site.at)})`}`;

test("every place a model session is given text is classified", () => {
  const all = sites();
  expect(all.filter((s) => !CLASSIFIED[key(s)]).map((s) => `${key(s)}: ${s.what} at ${where(s.at)}`)).toEqual([]);
  // Each function holds as many sites as listed: one more in a listed function fails too.
  const counted = Object.fromEntries(Object.keys(CLASSIFIED).map((k) => [k, all.filter((s) => key(s) === k).length]));
  expect(counted).toEqual(Object.fromEntries(Object.entries(CLASSIFIED).map(([k, [, sites]]) => [k, sites])));
});

test("a run's prompt is filled only through renderPrompt, which shows someone else's values in blocks", () => {
  const callers = (dir: string): string[] =>
    readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .flatMap((f) => {
        const source = parse(join(dir, f), readFileSync(join(dir, f), "utf8"));
        const calls: string[] = [];
        const visit = (node: ts.Node) => {
          if (ts.isIdentifier(node) && node.text === "renderTemplate" && callOf(node)) calls.push(`${relative(SRC, join(dir, f))}#${owner(node)?.path}`);
          ts.forEachChild(node, visit);
        };
        visit(source);
        return calls;
      });
  expect(callers(SRC)).toEqual(["engine/prompt-data.ts#renderPrompt"]);
});
