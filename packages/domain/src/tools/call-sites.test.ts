import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type ts from "@typescript/typescript6";
import { expect, test } from "vitest";
import { callOf, match, named, owner, parse, where } from "../test-support-source.ts";

// Every call of an installed tool says whose work it is, and the sign-in it goes with is chosen from that alone (`signInFor`).
// Each site is listed with what it passes: a new one, or one that passes something else, fails until it is listed, so whoever
// adds it decides whose account its calls use.

const SRC = join(import.meta.dirname, "..");

/** What is looked for: how its calls read, in which files, and the argument that says whose work it is, or which sign-in was chosen. */
const LOOKED_FOR = [
  // `InstalledTools.call`, and the poll's way to it: only a file that names either type holds one of its values.
  { name: "call", within: /\b(?:InstalledTools|PollCaller)\b/, before: ".", argument: 1 },
  { name: "connectionTarget", argument: 2 },
  { name: "signInFor", argument: 2 },
] as const;

/** [file, the function it is in, what is called, what it passes]. */
const SITES: [string, string, string, string][] = [
  // A Job's CLI session: the Job's run, by its agent.
  ["platform/tools-mcp.ts", "toolsHandler", "installed.call", "{ runId: job.runId, agentId: job.agentId }"],
  // A cloud session: its Job, or its workflow run (`sessionTooling`).
  ["tools/cloud.ts", "installedToolCaller", "installed.call", "work"],
  // A workflow's Tool step: its run, by no agent.
  ["tools/executor.ts", "connectorToolExecutor", "tools.call", "{ runId: run.id, agentId: null }"],
  // A poll's own call: its trigger, whose owner's private account serves it while the use they opened holds.
  ["engine/scheduler.ts", "Scheduler.runPoll", "this.polls.call", "{ triggerId: c.trigger.id }"],
  // A Check or a trial's read of a poll: its trigger, as a poll of it.
  ["triggers/procedures.ts", "readPoll", "pollCaller(new InstalledTools(db, context.secrets, context.tools), context.hub).call", "work"],
  ["tools/poll.ts", "pollCaller", "installed.call", "work"],
  // A runner tool, called on its runner, which holds its sign-in: no one's here.
  ["tools/poll.ts", "pollCaller", "hub.call", '{ type: "tool.call", requestId: newId("req"), tool: target, action, arguments: args }'],
  // The sign-in chosen for the call, and a listing's: the tool's own, or that of whoever asks.
  ["tools/executor.ts", "InstalledTools.callTool", "connectionTarget", "chosen"],
  ["tools/store.ts", "refreshActions", "connectionTarget", "{ tool: row, mine: null }"],
  ["tools/store.ts", "refreshOwn", "connectionTarget", "{ tool: row, mine }"],
  // The one choice: at the call and again before its result is given, in what a session lists, for what an approval is remembered for, and before a poll.
  ["tools/executor.ts", "InstalledTools.callTool", "signInFor", "work"],
  ["tools/executor.ts", "InstalledTools.stillPrivate", "signInFor", "work"],
  ["engine/tooling.ts", "permittedTooling", "signInFor", "{ runId: run.id, agentId }"],
  ["agents/remember.ts", "write", "signInFor", "{ runId: run.id, agentId: subject.agentId }"],
  ["agents/remember.ts", "offerForQuestion", "signInFor", "{ runId: run.id, agentId: tooling.agentId }"],
  ["engine/scheduler.ts", "signInProblem", "signInFor", "{ triggerId }"],
  // A Job's Git fetch: the sign-in of the tool that opened the repository, chosen for that Job as its call would be.
  ["git/credential.ts", "credentialOf", "signInFor", "{ runId: job.runId, agentId: job.agentId }"],
  ["git/credential.ts", "credentialOf", "connectionTarget", "chosen"],
  // A queue_merge Approval's card: the sign-in its call would use, for that Job's agent, read only when it isn't a person's own.
  ["git/card.ts", "mergeCard", "signInFor", "{ runId: run.id, agentId }"],
  ["git/card.ts", "mergeCard", "connectionTarget", "chosen"],
  ["triggers/procedures.ts", "readPoll", "signInFor", "work"],
];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? files(join(dir, e.name))
      : e.name.endsWith(".ts") && !/\.(?:test|eval)\.ts$/.test(e.name) && !e.name.startsWith("test-support")
        ? [join(dir, e.name)]
        : [],
  );
}
const text = (node: ts.Node | undefined) => node?.getText().replace(/\s+/g, " ") ?? "nothing";

test("every call of an installed tool, and every choice of its sign-in, is listed with whose work it passes", () => {
  const found = files(SRC).flatMap((path) => {
    const code = readFileSync(path, "utf8");
    const file = relative(SRC, path).split(sep).join("/");
    const looked = LOOKED_FOR.filter((l) => code.includes(l.name) && (!("within" in l) || l.within.test(code)));
    if (!looked.length) return [];
    const source = parse(file, code);
    return looked.flatMap((l) =>
      match(source, ["before" in l ? l.before : () => true, named(l.name)]).flatMap(([, name]) => {
        const site = callOf(name!);
        if (!site) return [];
        return [[file, owner(name!)?.path ?? `unplaced, ${where(name!)}`, text(site.expression), text(site.arguments?.[l.argument])]];
      }),
    );
  });
  const sorted = (sites: string[][]) => sites.map((s) => s.join(" | ")).sort();
  expect(sorted(found)).toEqual(sorted(SITES));
});
