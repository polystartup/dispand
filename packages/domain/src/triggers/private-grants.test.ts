import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import ts from "typescript";
import { expect, test } from "vitest";
import { questions, runs, toolSignInAgents, toolSignIns, tools, triggers, workspaceMembers } from "../db/schema.ts";
import { exposedTools } from "../platform/exposed.ts";
import { router } from "../rpc/router.ts";
import { covers } from "../runners/grants.ts";
import { jobStepOf } from "../runners/test-support.ts";
import { callOf, match, named, owner, parse, unwrap, where } from "../test-support-source.ts";
import { installedToolCaller } from "../tools/cloud.ts";
import { InstalledTools } from "../tools/executor.ts";
import { signInOwn } from "../tools/test-support-own.ts";
import type { TriggerConfig } from "./model.ts";
import { calling, NOBODY, proposed, withDiary } from "./test-support-private.ts";

// A person's private account is used only for what they were shown as they allowed it. Every path that writes what allows it is listed
// here, found in the code, and goes through the same story: they are shown Mail; a colleague gives the agent Diary meanwhile; the path ends.
// Diary isn't used, Mail is where the path took a yes for it, and neither once the agent has it no more.

/** Clerk, which has Mail; Diary, that no agent has; Pat and Sam connected on both, who allowed Clerk on each: only the trigger is left to allow. */
async function setup() {
  const s = await calling();
  const diary = await withDiary(s);
  await s.signIn("sam");
  await signInOwn(s.owner, diary.id, "sam");
  for (const person of ["pat", "sam"]) for (const id of [s.toolIds.mail, diary.id]) await s.allowAgent(person, id);
  return { ...s, diary, mail: s.toolIds.mail };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** Pat's schedule on Clerk, that no account is allowed on. */
const unopened = async (s: Setup, access: "private" | "workspace" = "private") => (await s.make(s.pat, s.CONFIGS.schedule, { access, accounts: [] })).id;
const opened = async (s: Setup, access: "private" | "workspace" = "workspace") => (await s.make(s.pat, s.CONFIGS.schedule, { access, accounts: [s.mail] })).id;
const NEW = { name: "Evening", instructions: "Work.", config: { kind: "schedule", cron: "* * * * *", timezone: "UTC" } };

/** The account a page read now shows the person on Mail. */
const mailOf = (s: Setup, by: "pat" | "sam" = "pat") => s.shown(s[by], [s.mail]);

/** What the person was shown as the path began, then how it ends, giving the trigger's id. */
type Path = {
  begin: (s: Setup) => Promise<() => Promise<string>>;
  /** Whether they said yes to Mail, to the account they have there as the path ends. */
  mail: boolean;
  by?: "sam";
  /** The colleague's gift comes once it ended: before, it would be another path. */
  giftLast?: true;
};
/** A proposal whose card is read before the gift, answered with the account it showed then on Mail (`names`) or none, and applied once `between` is done. */
const card =
  (
    item: (s: Setup) => Promise<{ tool: string; input: object }>,
    names: boolean,
    { by = "pat", between }: { by?: "pat" | "sam"; between?: (s: Setup) => Promise<unknown> } = {},
  ) =>
  async (s: Setup) => {
    const proposal = await item(s);
    const p = await proposed(s, s[by], [proposal]);
    const accounts = await p.accounts();
    expect(accounts).toEqual(names ? [{ item: 0, shown: await mailOf(s, by) }] : []);
    return async () => {
      await p.answer("allow", { accounts });
      await between?.(s);
      expect(await p.apply()).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }] } });
      const id = (proposal.input as { id?: string }).id;
      return id ?? (await s.db.select().from(triggers).where(eq(triggers.name, NEW.name)))[0]!.id;
    };
  };
const update =
  (from: (s: Setup) => Promise<string>, change: (s: Setup) => object, by: "pat" | "sam" = "pat") =>
  async (s: Setup) => {
    const id = await from(s);
    const input = await change(s);
    return async () => (await call(router.triggers.update, { id, ...input }, { context: s[by] })).id;
  };
const create = (input: (s: Setup) => object) => async (s: Setup) => {
  const given = await input(s);
  return async () => (await call(router.triggers.create, { agentId: s.agent.id, ...NEW, ...given } as never, { context: s.pat })).id;
};
/** The same trigger, then what its owner's account goes through. */
const then = (from: (s: Setup) => Promise<string>, change: (s: Setup) => Promise<unknown>) => async (s: Setup) => {
  const id = await from(s);
  return async () => {
    await change(s);
    return id;
  };
};

/** Pat signs in on Mail, in place of the account they had, and allows Clerk on it: only a trigger is left to allow. */
const another = async (s: Setup) => {
  await s.signIn("pat");
  await s.allowAgent();
};
const reconnect = async (s: Setup) => {
  await s.disconnect();
  await another(s);
};
/** A manager gives Mail another name and address, which ends the accounts there; Pat signs in at the new one. */
const readdress = async (s: Setup) => {
  const [mail] = await s.db.select().from(tools).where(eq(tools.id, s.mail));
  await call(router.tools.update, { id: s.mail, name: "Post", url: "https://post.example.com/mcp" }, { context: s.mia });
  await s.db.update(tools).set({ actions: mail!.actions }).where(eq(tools.id, s.mail));
  await another(s);
};
const leave = async (s: Setup) => {
  const { organizationId, workspaceId } = s.owner;
  await call(router.workspace.removePerson, { organizationId, workspaceId, userId: "pat" }, { context: s.owner });
  await s.db.insert(workspaceMembers).values({ workspaceId, userId: "pat", role: "member" });
  await s.signIn("pat");
  await signInOwn(s.owner, s.diary.id, "pat");
  for (const tool of [s.mail, s.diary.id]) await s.allowAgent("pat", tool);
};
/** Pat never had an account on Mail. */
const unconnected = (s: Setup) => s.db.delete(toolSignIns).where(and(eq(toolSignIns.toolId, s.mail), eq(toolSignIns.userId, "pat")));
const chat = async (s: Setup) => (await s.make(s.pat, { kind: "manual", placement: "chat" })).id;

const makes = async (s: Setup) => ({ tool: "triggers_create", input: { agentId: s.agent.id, ...NEW, access: "workspace" } });
const PATHS: Record<string, Path> = {
  "the page's Allow": {
    mail: true,
    begin: async (s) => {
      const id = await unopened(s, "workspace");
      const accounts = await mailOf(s);
      return async () => (await s.allowAccount(s.pat, id, accounts)).id;
    },
  },
  "the page's Allow, once they have another account": {
    mail: false,
    begin: async (s) => {
      const id = await unopened(s, "workspace");
      const accounts = await mailOf(s);
      return async () => {
        await another(s);
        return (await s.allowAccount(s.pat, id, accounts)).id;
      };
    },
  },
  "the form makes it, Workspace": { mail: true, begin: create(async (s) => ({ access: "workspace", accounts: await mailOf(s) })) },
  "the form makes it, Private": { mail: true, begin: create(async (s) => ({ access: "private", accounts: await mailOf(s) })) },
  "made naming no account": { mail: false, begin: create(() => ({})) },
  "made Private naming no account": { mail: false, begin: create(() => ({ access: "private" })) },
  "made Private naming a colleague's account": { mail: false, begin: create(async (s) => ({ access: "private", accounts: await mailOf(s, "sam") })) },
  "the form saves it, Workspace": { mail: true, begin: update(unopened, async (s) => ({ access: "workspace", accounts: await mailOf(s) })) },
  "the form saves it, Private": {
    mail: true,
    begin: update(
      (s) => unopened(s, "workspace"),
      async (s) => ({ access: "private", accounts: await mailOf(s) }),
    ),
  },
  "opened before, then made Private naming no account": { mail: false, begin: update(opened, () => ({ access: "private" })) },
  "opened before, then opened to the workspace naming no account": {
    mail: false,
    begin: update(
      (s) => opened(s, "private"),
      () => ({ access: "workspace" }),
    ),
  },
  "opened before, then saved with the access it has, naming no account": { mail: false, begin: update(opened, () => ({ access: "workspace" })) },
  "opened before, then saved with no access": { mail: true, begin: update(opened, () => ({ name: "Noon" })) },
  "a chat made a button, as the form names it": {
    mail: true,
    begin: update(chat, async (s) => ({ config: s.CONFIGS.button, instructions: "Work.", access: "private", accounts: await mailOf(s) })),
  },
  "a chat made a button, naming no account": { mail: false, begin: update(chat, (s) => ({ config: s.CONFIGS.button, instructions: "Work." })) },
  "a proposal makes it, open to the workspace": {
    mail: true,
    // What an agent names itself is left out.
    begin: card(async (s) => {
      const { tool, input } = await makes(s);
      return { tool, input: { ...input, accounts: await s.shown(s.pat, [s.diary.id]) } };
    }, true),
  },
  "a proposal makes it, private": { mail: true, begin: card(async (s) => ({ tool: "triggers_create", input: { agentId: s.agent.id, ...NEW } }), true) },
  "a proposal opens it to the workspace": {
    mail: true,
    begin: card(async (s) => ({ tool: "triggers_update", input: { id: await unopened(s), access: "workspace" } }), true),
  },
  "a proposal makes it private": {
    mail: true,
    begin: card(async (s) => ({ tool: "triggers_update", input: { id: await unopened(s, "workspace"), access: "private" } }), true),
  },
  "a proposal makes it, applied once they have another account": { mail: false, begin: card(makes, true, { between: another }) },
  "a proposal opens it to the workspace, applied once a manager gave the tool another name and address and they signed in there": {
    mail: false,
    begin: card(async (s) => ({ tool: "triggers_update", input: { id: await unopened(s), access: "workspace" } }), true, { between: readdress }),
  },
  "a proposal makes it, applied once they left and are back": { mail: false, begin: card(makes, true, { between: leave }) },
  "opened before, then a proposal whose card names no account": {
    mail: false,
    begin: async (s) => {
      const id = await opened(s);
      await s.diary.give();
      return card(async () => ({ tool: "triggers_update", input: { id, access: "workspace" } }), false)(s);
    },
  },
  "a proposal takes it over, private": {
    mail: false,
    by: "sam",
    begin: card(async (s) => ({ tool: "triggers_update", input: { id: await opened(s), takeOver: true, workspaceKey: true, access: "private" } }), false, {
      by: "sam",
    }),
  },
  "a take-over": { mail: false, by: "sam", begin: update(opened, () => ({ takeOver: true }), "sam") },
  "a take-over, Private as the form names it": {
    mail: true,
    by: "sam",
    begin: update(opened, async (s) => ({ takeOver: true, access: "private", accounts: await mailOf(s, "sam") }), "sam"),
  },
  "a colleague's edit of one its owner opened, whatever it names": {
    mail: true,
    begin: update(opened, async (s) => ({ instructions: "By Sam.", accounts: await s.shown(s.sam) }), "sam"),
  },
  "its owner gives the agent its first private tool": {
    mail: false,
    giftLast: true,
    begin: async (s) => {
      await s.give(s.owner, "shared");
      const { id } = await s.make(s.pat, s.CONFIGS.schedule);
      return async () => {
        await s.give(s.pat, "shared", "mail");
        expect((await s.row(id)).access).toBe("private");
        return id;
      };
    },
  },
  "made before its owner connects, who then does": {
    mail: false,
    begin: then(async (s) => {
      await unconnected(s);
      return opened(s);
    }, another),
  },
  "its owner disconnects their account and connects one again": { mail: false, begin: then(opened, reconnect) },
  "its owner signs in again to another account": { mail: false, begin: then(opened, another) },
  "its owner leaves and is back": { mail: false, begin: then(opened, leave) },
};

test.each(Object.entries(PATHS))("%s: a tool the agent is given meanwhile isn't used, and nothing is once the agent loses it", async (_, path) => {
  const s = await setup();
  const by = s[path.by ?? "pat"];
  const end = await path.begin(s);
  const gift = () => s.diary.give(s.mail, s.diary.id);
  if (!path.giftLast) await gift();
  const id = await end();
  if (path.giftLast) await gift();
  const button = ((await s.row(id)).config as TriggerConfig).kind === "manual";
  const uses = async () => {
    if (button) await call(router.jobs.start, { triggerId: id }, { context: by });
    return [await s.says(id), await s.says(id, s.diary.id)];
  };
  const none = expect.stringMatching(NOBODY);
  expect(await uses()).toEqual([path.mail ? "read" : none, none]);
  // The page asks for each account it isn't allowed.
  const { withoutAccount } = await call(router.triggers.get, { id }, { context: by });
  expect(withoutAccount?.toSorted()).toEqual([...(path.mail ? [] : [s.mail]), s.diary.id].toSorted());
  // Given back, it is what they allowed.
  await s.diary.give();
  expect(await uses()).toEqual([none, none]);
  await gift();
  expect(await uses()).toEqual([path.mail ? "read" : none, none]);
  // Allowed on the page, it is used: only the trigger was left to allow.
  await s.allowAccount(by, id, [s.mail]);
  expect(await uses()).toEqual(["read", none]);
});

test("a tool stored with no account of it allows none, the first one connected there included", () => {
  expect(covers(["tool_mail"], "tool_mail", { id: "signin_1" })).toBe(false);
  expect(covers(["signin_1"], "tool_mail", { id: "signin_1" })).toBe(false);
  expect(covers(["tool_mail"], "tool_mail", null)).toBe(false);
  expect(covers(["tool_mail", "signin_1"], "tool_mail", { id: "signin_1" })).toBe(true);
});

/** Each yes to an agent on an account: what asks about Mail, then the answer, then what a call of a tool gives. */
const ANSWERS: Record<string, (s: Awaited<ReturnType<typeof calling>>) => Promise<{ ask: () => Promise<string>; says: (toolId: string) => Promise<string> }>> =
  {
    "in a chat, before its call": async (s) => {
      const button = await s.make(s.pat, s.CONFIGS.button, { accounts: [] });
      const { runId } = await call(router.jobs.start, { triggerId: button.id }, { context: s.pat });
      // A chat's own Job, but for its first message.
      await s.db.update(runs).set({ conversationId: runId, def: sql`jsonb_set(${runs.def}, '{trigger,field,type}', '"chat"')` });
      const { sessionId, runnerId } = await jobStepOf(s.db, runId);
      const caller = installedToolCaller(s.db, s.owner.secrets, new InstalledTools(s.db, s.owner.secrets, s.owner.tools));
      return {
        ask: async () => {
          const [mail] = await exposedTools(s.db, { runId, workspaceId: s.owner.workspaceId, agentId: s.agent.id });
          const payload = { kind: "permission" as const, toolName: `mcp__job_tools__${mail!.name}`, input: {}, canAlwaysAllow: false };
          await s.owner.engine.onHarnessEvent(sessionId!, { type: "question", questionId: "rq_1", payload }, { runnerId: runnerId!, seq: 1 });
          return (await s.db.select().from(questions).where(eq(questions.runnerQuestionId, "rq_1")))[0]!.id;
        },
        // Approved, as a session that has the answer calls it: only what was asked about goes.
        says: async (toolId) => {
          const spec = (await caller.specs(sessionId!)).find((x) => x.key.includes(toolId));
          return spec ? (await caller.call(sessionId!, spec.key, {}, AbortSignal.timeout(5000), true)).text : "gone";
        },
      };
    },
    "in the Inbox, for a trigger's Job": async (s) => {
      const { id } = await s.make(s.pat, s.CONFIGS.schedule, { accounts: [s.toolIds.mail] });
      return {
        ask: async () => {
          await s.says(id);
          return (await s.db.select().from(questions).where(eq(questions.apart, true)))[0]!.id;
        },
        says: (toolId) => s.says(id, toolId),
      };
    },
  };

test.each(Object.entries(ANSWERS))("a yes to the agent %s is for the account it named: not for one of a tool the agent is given meanwhile", async (_, how) => {
  const s = await calling();
  const { mail } = s.toolIds;
  await s.give(s.owner, "mail");
  const { ask, says } = await how(s);
  const questionId = await ask();
  const diary = await withDiary(s);
  await diary.give(mail, diary.id);
  await call(router.questions.answer, { questionId, answer: { kind: "permission", decision: "allow" } }, { context: s.pat });
  expect(await says(mail)).toBe("read");
  expect(await says(diary.id)).not.toBe("read");
  const allowed = await s.db.select({ tool: toolSignIns.toolId }).from(toolSignInAgents).innerJoin(toolSignIns, eq(toolSignIns.id, toolSignInAgents.signInId));
  expect(allowed).toEqual([{ tool: mail }]);
  await diary.give();
  expect(await says(mail)).not.toBe("read");
});

// The writers, found in the code.

const SRC = join(import.meta.dirname, "..");
const TABLES = ["triggers", "toolSignInAgents"];
/** What gives a person's private use of a trigger. */
const COLUMNS = ["privateOpenedBy", "privateOpenedFor"];
/** What decides what is stored, whose callers say what the person was shown. */
const DECIDES = ["openedNow", "privateUseAfter", "keepAnswer", "keepApproved", "keepAskedApart"];

/** Whether an object is written out whole and names none of `COLUMNS`: anything else may hold them. */
function plain(node: ts.Node | undefined): boolean {
  if (!node) return false;
  const value = unwrap(node);
  if (ts.isConditionalExpression(value)) return plain(value.whenTrue) && plain(value.whenFalse);
  if (ts.isArrayLiteralExpression(value)) return value.elements.every(plain);
  if (!ts.isObjectLiteralExpression(value)) return false;
  return value.properties.every((p) => (ts.isSpreadAssignment(p) ? plain(p) : ts.isIdentifier(p.name!) && !COLUMNS.includes(p.name.text)));
}

/** Each write of a trigger that may give its private use, each write of what allows an agent on an account, and each call of `DECIDES`: where, and what. */
function writers(file: string, code: string): string[] {
  const source = parse(file, code);
  const at = (token: ts.Node, what: string) => `${file} | ${owner(token)?.path ?? `unplaced, ${where(token)}`} | ${what}`;
  /** The names each table goes by here. */
  const local = new Map(TABLES.map((t) => [t, t]));
  for (const [name, , alias] of match(source, [named(...TABLES), "as", (t) => ts.isIdentifier(t)])) local.set(alias!.getText(), name!.getText());
  const tableOf = (node: ts.Node | undefined) => {
    const value = node && unwrap(node);
    if (value && ts.isIdentifier(value)) return local.get(value.text);
    return value && ts.isPropertyAccessExpression(value) && TABLES.includes(value.name.text) ? value.name.text : undefined;
  };
  const written = match(source, [".", ["insert", "update"]]).flatMap(([, verb]) => {
    const start = callOf(verb!);
    const table = tableOf(start?.arguments?.[0]);
    if (!start || !table) return [];
    // `.values(…)` or `.set(…)`, right after it.
    const next = start.parent.parent;
    if (table === "triggers" && ts.isCallExpression(next) && plain(next.arguments[0])) return [];
    return [at(verb!, `${verb!.getText()} ${table}`)];
  });
  const decided = match(source, [named(...DECIDES)]).flatMap(([name]) => (callOf(name!) ? [at(name!, `${name!.getText()}()`)] : []));
  const raw = match(source, [(t) => ts.isStringLiteralLike(t) || ts.isTemplateLiteralToken(t)]).flatMap(([text]) =>
    /\b(?:update|insert\s+into)\s+"?(?:triggers|tool_sign_in_agents)\b/i.test(text!.getText()) ? [at(text!, "SQL")] : [],
  );
  return [...written, ...decided, ...raw];
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? files(join(dir, e.name))
      : e.name.endsWith(".ts") && !/\.(?:test|eval)\.ts$/.test(e.name) && !e.name.startsWith("test-support")
        ? [join(dir, e.name)]
        : [],
  );
}

const pathsOf = (...words: string[]) => Object.keys(PATHS).filter((name) => words.some((word) => name.includes(word)));
/** Each writer, with the paths above that go through it, or why it allows nothing. */
const CREATED = [...pathsOf("the form makes it, ", "a proposal makes it, "), ...pathsOf("made naming", "made Private naming", "made before its owner")];
const SAVED = pathsOf("saves it", "opened before", "made a button", "opens it", "makes it private", "take", "edit");
const ENDED = "Ends what was allowed.";
const WRITERS: Record<string, string[] | string> = {
  "agents/builtin.ts | ensureAssistant | insert triggers": "Stem's own triggers, as it is made: opened for nothing, the columns' default.",
  "db/upgrade-fixture.ts | seedPreUpgrade | SQL": "The upgrade test's rows, from before private accounts.",
  "engine/question-flow.ts | QuestionFlow.grantFromAnswer | keepAskedApart()": ["in the Inbox, for a trigger's Job"],
  "platform/approvals.ts | useUp | keepApproved()": ["in a chat, before its call"],
  "tools/ask-later.ts | keepAskedApart | keepAnswer()": ["in the Inbox, for a trigger's Job"],
  // Another account's, or none's: only what a person removed goes on to it.
  "tools/oauth-store.ts | renamed | update toolSignInAgents": pathsOf("disconnects", "signs in again", "leaves"),
  "tools/procedures.ts | removeAllowedAgent | insert toolSignInAgents": ENDED,
  "tools/procedures.ts | removeAllowedAgent | update toolSignInAgents": ENDED,
  "tools/sign-in-for.ts | keepAnswer | insert toolSignInAgents": Object.keys(ANSWERS),
  "tools/sign-in-for.ts | keepApproved | keepAnswer()": ["in a chat, before its call"],
  "triggers/private-use.ts | privateUseAfter | openedNow()": [...CREATED, ...SAVED],
  "triggers/procedures.ts | allowAccount | openedNow()": pathsOf("the page's Allow"),
  "triggers/procedures.ts | allowAccount | update triggers": pathsOf("the page's Allow"),
  "triggers/procedures.ts | create | insert triggers": CREATED,
  "triggers/procedures.ts | create | privateUseAfter()": CREATED,
  "triggers/procedures.ts | update | privateUseAfter()": SAVED,
  "triggers/procedures.ts | update | update triggers": SAVED,
  "workspace/people.ts | endPersonSignIns | update triggers": pathsOf("leaves"),
};
/** What gives the agent a tool, and writes nothing that allows an account. */
const WRITES_NONE = pathsOf("first private tool");
/** The migrations that write what a trigger was opened for, or an agent's yes: the last one empties what those before it stored. */
const MIGRATIONS = ["0235_trigger_opened_for", "0236_end_unknown_openings", "0238_openings_name_tools", "0239_end_unnamed_openings"];

test("every writer of what allows a person's private account is listed, with the paths that go through it", () => {
  const found = files(SRC).flatMap((path) => writers(relative(SRC, path).split(sep).join("/"), readFileSync(path, "utf8")));
  expect(found.sort()).toEqual(Object.keys(WRITERS).sort());
  for (const [writer, paths] of Object.entries(WRITERS)) {
    expect(paths.length, writer).toBeGreaterThan(0);
    if (typeof paths !== "string") for (const path of paths) expect([...Object.keys(PATHS), ...Object.keys(ANSWERS)], writer).toContain(path);
  }
  const listed = new Set([...Object.values(WRITERS).flat(), ...WRITES_NONE]);
  expect([...Object.keys(PATHS), ...Object.keys(ANSWERS)].filter((path) => !listed.has(path))).toEqual([]);
});

test("every migration that writes them is listed, and none fills them since what was stored before pages named it was emptied", () => {
  const folder = join(SRC, "../drizzle");
  const writing = readdirSync(folder)
    .filter((name) => name.endsWith(".sql"))
    .filter((name) =>
      readFileSync(join(folder, name), "utf8")
        .replace(/--.*$/gm, "")
        .split(";")
        .some(
          (q) =>
            /\b(?:update|insert\s+into)\s+"?tool_sign_in_agents\b/i.test(q) ||
            (/\b(?:update|insert\s+into)\s+"?triggers\b/i.test(q) && /private_opened/i.test(q)),
        ),
    );
  expect(writing.map((name) => name.replace(".sql", ""))).toEqual(MIGRATIONS);
});

test("the scan sees a new writer: any name of the table, columns named, spread or computed, or SQL", () => {
  const head = `import { triggers as t, toolSignInAgents } from "../db/schema.ts";\n`;
  const seen = (code: string) => writers("new.ts", `${head}async function f(tx) { ${code} }`).map((w) => w.split(" | ").slice(1).join(" "));
  for (const code of [
    "await tx.update(t).set({ privateOpenedFor: x }).where(y);",
    "await tx.update(t).set({ name, ...use });",
    "await tx.update(t).set(values);",
    "await tx.update(schema.triggers).set({ [column]: x });",
  ])
    expect(seen(code), code).toEqual(["f update triggers"]);
  expect(seen("await tx.insert(toolSignInAgents).values({ agentId });")).toEqual(["f insert toolSignInAgents"]);
  expect(seen("await tx.execute(sql`update triggers set private_opened_for = ${x}`);")).toEqual(["f SQL"]);
  expect(seen("await tx.update(t).set({ name, ...(on ? { enabled: true } : {}) }); await openedNow(tx);")).toEqual(["f openedNow()"]);
});
