import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import ts from "@typescript/typescript6";
import { expect, test } from "vitest";
import { setAccess } from "../access/test-support.ts";
import { agents, questions, runners, runs, tools, toolSignInAgents, toolSignIns, triggers, workspaceMembers } from "../db/schema.ts";
import { exposedTools } from "../platform/exposed.ts";
import { router } from "../rpc/router.ts";
import { covers } from "../runners/grants.ts";
import { jobStepOf } from "../runners/test-support.ts";
import { callOf, match, named, owner, parse, unwrap, where } from "../test-support-source.ts";
import { installedToolCaller } from "../tools/cloud.ts";
import { InstalledTools } from "../tools/executor.ts";
import { signInOwn } from "../tools/test-support-own.ts";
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
  (from: (s: Setup) => Promise<string>, change: (s: Setup) => object | Promise<object>, by: "pat" | "sam" = "pat") =>
  async (s: Setup) => {
    const id = await from(s);
    const input = await change(s);
    return async () => (await call(router.triggers.update, { id, ...input }, { context: s[by] })).id;
  };
const create = (input: (s: Setup) => object | Promise<object>) => async (s: Setup) => {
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
/** On a private agent of Pat's. */
const onTheirs = (from: (s: Setup) => Promise<string>) => async (s: Setup) => {
  await s.db.update(agents).set({ ownerId: "pat", access: "private" }).where(eq(agents.id, s.agent.id));
  return from(s);
};
/** Its trigger stays private, and what it was opened for as it was: opening an agent stores nothing about an account. */
const openAgent = async (s: Setup) => {
  const stored = async () => [
    (await s.db.select().from(triggers)).map((t) => [t.privateOpenedBy, t.privateOpenedFor]),
    await s.db.select().from(toolSignInAgents).orderBy(toolSignInAgents.signInId, toolSignInAgents.agentId),
  ];
  const before = await stored();
  await setAccess(s.pat, "agent", s.agent.id, "workspace");
  expect(await stored()).toEqual(before);
  expect((await s.db.select().from(triggers)).map((t) => t.access)).toEqual(["private"]);
};
/** Pat never had an account on Mail. */
const unconnected = (s: Setup) => s.db.delete(toolSignIns).where(and(eq(toolSignIns.toolId, s.mail), eq(toolSignIns.userId, "pat")));
const chat = async (s: Setup) => (await s.make(s.pat, { kind: "manual", placement: "chat" })).id;

// On as it is made: an agent's schedule starts off unless its item says so.
const makes = async (s: Setup) => ({ tool: "triggers_create", input: { agentId: s.agent.id, ...NEW, enabled: true, access: "workspace" } });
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
  "a proposal makes it, open to the workspace": { mail: true, begin: card(makes, true) },
  "a proposal makes it, private": {
    mail: true,
    begin: card(async (s) => ({ tool: "triggers_create", input: { agentId: s.agent.id, ...NEW, enabled: true } }), true),
  },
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
      // On Sam's runner: its answer names the trigger, private to Sam now, which a runner shows only its registrant (`holdsRun`).
      between: (s) => s.db.update(runners).set({ ownerId: "sam" }),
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
  "its agent, private, is opened to the workspace": {
    mail: true,
    giftLast: true,
    begin: then(
      onTheirs((s) => opened(s, "private")),
      openAgent,
    ),
  },
  "no account allowed, its agent, private, is opened to the workspace": { mail: false, giftLast: true, begin: then(onTheirs(unopened), openAgent) },
};

test.each(Object.entries(PATHS))("%s: a tool the agent is given meanwhile isn't used, and nothing is once the agent loses it", async (_, path) => {
  const s = await setup();
  const by = s[path.by ?? "pat"];
  const end = await path.begin(s);
  const gift = () => s.diary.give(s.mail, s.diary.id);
  if (!path.giftLast) await gift();
  const id = await end();
  if (path.giftLast) await gift();
  const button = (await s.row(id)).config.kind === "manual";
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
          return spec ? (await caller.call(sessionId!, spec.key, {}, AbortSignal.timeout(5000), { approved: true })).text : "gone";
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

const EDITED = "a colleague's edit of a shared skill gives an agent Mail, private, its owner's private trigger uses it only once they allowed both";
test(EDITED, async () => {
  const s = await calling();
  const { mail } = s.toolIds;
  const skill = { name: "brief", description: "Brief", instructions: "Read it.", requiredToolIds: [] as string[] };
  const { packageId } = await call(router.skills.create, skill, { context: s.owner });
  await call(router.agents.update, { ...s.clerk, id: s.agent.id, toolIds: [], skillPackageIds: [packageId] }, { context: s.owner });
  // Pat's own, private.
  await s.db.update(agents).set({ ownerId: "pat", access: "private" }).where(eq(agents.id, s.agent.id));
  // Their page names Mail, which the agent hasn't yet: stored for none.
  const { id } = await s.make(s.pat, s.CONFIGS.schedule, { accounts: [mail] });
  const stored = async () => [
    (await s.db.select().from(triggers)).map((t) => [t.access, t.privateOpenedBy, t.privateOpenedFor]),
    await s.db.select().from(toolSignInAgents),
  ];
  const before = await stored();
  expect(before[1]).toEqual([]);
  const edit = (...requiredToolIds: string[]) => call(router.skills.update, { ...skill, packageId, requiredToolIds }, { context: s.sam });
  const pending = () => s.db.select().from(questions).where(eq(questions.status, "pending"));

  // Not refused, and it tells Sam nothing of the agent.
  expect(await edit(mail)).toEqual({ packageId });
  expect(await stored()).toEqual(before);
  expect(await s.says(id)).toMatch(NOBODY);
  expect((await call(router.triggers.get, { id }, { context: s.pat })).withoutAccount).toEqual([mail]);
  expect(await pending()).toEqual([]);
  // The trigger allowed, the agent is still to: Pat alone is asked.
  await s.allowAccount(s.pat, id);
  expect(await s.says(id)).toMatch(/Go on without Mail in this Job/);
  const [q, ...more] = await pending();
  expect([q!.addresseeId, q!.apart, more]).toEqual(["pat", true, []]);
  expect(s.owner.tools.callAction).not.toHaveBeenCalled();
  await call(router.questions.answer, { questionId: q!.id, answer: { kind: "permission", decision: "allow" } }, { context: s.pat });
  expect(await s.says(id)).toBe("read");
  // Taken away by a later edit, it is used no more.
  await edit();
  expect(await s.says(id)).toMatch(NOBODY);
});

// The writers, found in the code.

const SRC = join(import.meta.dirname, "..");
/** What says whose account is used where, and what of each a write must give to count: `null`, any write. */
const WATCHED: Record<string, string[] | null> = {
  // Its owner and access, the agent whose tools it uses, and the tool it polls.
  triggers: ["privateOpenedBy", "privateOpenedFor", "ownerId", "access", "agentId", "config"],
  toolSignIns: null,
  toolSignInAgents: null,
  // What makes a Job its person's own work (`ownWork`, `runners/grants.ts`).
  runs: ["sharedAt", "conversationId", "ownerId", "triggerId", "cause"],
  // Whose an agent is, and who may change what its triggers do.
  agents: ["access", "ownerId"],
  // The tools an agent has, its skills' included.
  agentTools: null,
  agentSkills: null,
  skillPackageTools: null,
  // What a yes to one asked apart allows (`keepAskedApart`).
  questions: ["apart", "remember"],
  // An item's `accounts`, as its card showed them.
  proposals: ["items"],
};
/** The same tables, as SQL names them. */
const SQL_NAMES = "(?:agents|triggers|tool_sign_ins|tool_sign_in_agents|runs|agent_tools|agent_skills|skill_package_tools|questions|proposals)";
const SQL_WRITE = '\\b(?:update(?:\\s+only)?|insert\\s+into|merge\\s+into)\\s+(?:"?public"?\\.)?';
/** What decides what is stored, whose callers say what the person was shown, and what sets a shared skill's tools, whose callers say why it allows none. */
const DECIDES = ["openedNow", "privateUseAfter", "keepAnswer", "keepApproved", "keepAskedApart", "keepRead", "ownSignIn", "setRequiredTools"];

/** Whether an object is written out whole and names none of `columns`: anything else may hold them. */
function plain(node: ts.Node | undefined, columns: string[]): boolean {
  if (!node) return false;
  const value = unwrap(node);
  if (ts.isConditionalExpression(value)) return plain(value.whenTrue, columns) && plain(value.whenFalse, columns);
  if (ts.isArrayLiteralExpression(value)) return value.elements.every((e) => plain(e, columns));
  if (!ts.isObjectLiteralExpression(value)) return false;
  return value.properties.every((p) => (ts.isSpreadAssignment(p) ? plain(p, columns) : ts.isIdentifier(p.name) && !columns.includes(p.name.text)));
}

/** The calls chained on `call`, by name: `.set(…)`, `.values(…)`, `.onConflictDoUpdate(…)`. */
function chained(call: ts.Node): Map<string, ts.CallExpression> {
  const found = new Map<string, ts.CallExpression>();
  for (let at = call; ts.isPropertyAccessExpression(at.parent) && ts.isCallExpression(at.parent.parent); at = at.parent.parent)
    found.set(at.parent.name.text, at.parent.parent);
  return found;
}
const property = (node: ts.Node | undefined, name: string): ts.Node | undefined => {
  const value = node && unwrap(node);
  const held =
    value && ts.isObjectLiteralExpression(value) ? value.properties.find((p) => p.name && ts.isIdentifier(p.name) && p.name.text === name) : undefined;
  return held && ts.isPropertyAssignment(held) ? held.initializer : held && ts.isShorthandPropertyAssignment(held) ? held.name : undefined;
};

const UNKNOWN = "an unknown table";
/**
 * Each write of a watched table, or of one it can't tell, each call of `DECIDES`, and each SQL text that writes one: where, and what. A table
 * is followed by its symbol, wherever it is declared: an import's other name, `alias(…)`, a const, a property, a helper's parameter as each caller gives it.
 */
function writers(texts: Map<string, string>): string[] {
  const sources = new Map([...texts].map(([file, code]) => [`/${file}`, parse(`/${file}`, code)]));
  // Symbols only, from these files alone: no library, so no types.
  const program = ts.createProgram(
    [...sources.keys()],
    { noLib: true, types: [], module: ts.ModuleKind.ESNext, allowImportingTsExtensions: true, noEmit: true },
    {
      getSourceFile: (file) => sources.get(file),
      fileExists: (file) => sources.has(file),
      readFile: () => undefined,
      getDefaultLibFileName: () => "lib.d.ts",
      writeFile: () => {},
      getCurrentDirectory: () => "/",
      getCanonicalFileName: (file) => file,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
    },
  );
  const checker = program.getTypeChecker();
  const symbolOf = (name: ts.Node) => {
    const symbol = ts.isShorthandPropertyAssignment(name.parent) ? checker.getShorthandAssignmentValueSymbol(name.parent) : checker.getSymbolAtLocation(name);
    return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  };
  const calls = new Map<string, ts.CallExpression[]>();
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : undefined;
      if (name) calls.set(name, [...(calls.get(name) ?? []), node]);
    }
    ts.forEachChild(node, visit);
  };
  for (const source of sources.values()) visit(source);

  /** The tables an expression may be, by their names in the schema. */
  const tablesOf = (node: ts.Node | undefined, seen: ts.Node[] = []): string[] => {
    const value = node && unwrap(node);
    if (!value || seen.includes(value)) return value ? [] : [UNKNOWN];
    const then = [...seen, value];
    if (ts.isConditionalExpression(value)) return [value.whenTrue, value.whenFalse].flatMap((n) => tablesOf(n, then));
    if (ts.isCallExpression(value)) return value.expression.getText() === "alias" ? tablesOf(value.arguments[0], then) : [UNKNOWN];
    const name = ts.isPropertyAccessExpression(value) ? value.name : value;
    if (!ts.isIdentifier(name)) return [UNKNOWN];
    const declared = symbolOf(name)?.declarations ?? [];
    return declared.length ? declared.flatMap((d) => declaredAs(d, then)) : [UNKNOWN];
  };
  const declaredAs = (d: ts.Node, seen: ts.Node[]): string[] => {
    if (ts.isVariableDeclaration(d)) {
      const table = d.initializer && unwrap(d.initializer);
      if (table && ts.isCallExpression(table) && table.expression.getText() === "pgTable") return [d.name.getText()];
      return tablesOf(d.initializer, seen);
    }
    if (ts.isPropertyAssignment(d)) return tablesOf(d.initializer, seen);
    if (ts.isShorthandPropertyAssignment(d)) return tablesOf(d.name, seen);
    if (ts.isParameter(d)) return given(d, seen, (argument) => argument);
    if (ts.isBindingElement(d) && ts.isObjectBindingPattern(d.parent)) {
      const key = (d.propertyName ?? d.name).getText();
      const holder = d.parent.parent;
      if (ts.isParameter(holder)) return given(holder, seen, (argument) => property(argument, key));
      // `const { triggers: t } = schema`.
      const from = ts.isVariableDeclaration(holder) && holder.initializer ? unwrap(holder.initializer) : undefined;
      const held = from && ts.isIdentifier(from) ? symbolOf(from)?.exports?.get(ts.escapeLeadingUnderscores(key)) : undefined;
      if (held?.declarations) return held.declarations.flatMap((x) => declaredAs(x, seen));
      return tablesOf(property(from, key), seen);
    }
    return [UNKNOWN];
  };
  /** What each caller of the parameter's function gives for it; unknown when there is none to read. */
  const given = (parameter: ts.ParameterDeclaration, seen: ts.Node[], of: (argument: ts.Node | undefined) => ts.Node | undefined): string[] => {
    const f = parameter.parent;
    const name = f.name ?? (ts.isVariableDeclaration(f.parent) ? f.parent.name : undefined);
    if (!name || !ts.isIdentifier(name)) return [UNKNOWN];
    const index = f.parameters.indexOf(parameter);
    const own = checker.getSymbolAtLocation(name);
    const callers = (calls.get(name.text) ?? []).filter((c) => !ts.isIdentifier(c.expression) || symbolOf(c.expression) === own);
    return callers.length ? callers.flatMap((c) => tablesOf(of(c.arguments[index]), seen)) : [UNKNOWN];
  };

  return [...sources].flatMap(([path, source]) => {
    const at = (token: ts.Node, what: string) => `${path.slice(1)} | ${owner(token)?.path ?? `unplaced, ${where(token)}`} | ${what}`;
    const written = match(source, [".", ["insert", "update"]]).flatMap(([, verb]) => {
      const start = callOf(verb!);
      if (!start) return [];
      const chain = chained(start);
      const values = chain.get("set") ?? chain.get("values");
      const updated = chain.get("onConflictDoUpdate");
      return [...new Set(tablesOf(start.arguments?.[0]))].flatMap((table) => {
        // A hash's `update(…)`, a map's `insert(…)`.
        if (table === UNKNOWN) return values || chain.has("select") ? [at(verb!, `${verb!.getText()} ${UNKNOWN}`)] : [];
        const columns = WATCHED[table];
        if (columns === undefined) return [];
        const safe = columns && plain(values?.arguments[0], columns) && (!updated || plain(property(updated.arguments[0], "set"), columns));
        return safe ? [] : [at(verb!, `${verb!.getText()} ${table}`)];
      });
    });
    const decided = match(source, [named(...DECIDES)]).flatMap(([name]) => (callOf(name!) ? [at(name!, `${name!.getText()}()`)] : []));
    const raw = match(source, [(t) => ts.isStringLiteralLike(t) || ts.isTemplateLiteralToken(t)]).flatMap(([text]) => {
      if (new RegExp(`${SQL_WRITE}"?${SQL_NAMES}\\b`, "i").test(text!.getText())) return [at(text!, "SQL")];
      // `update ${table}`: the expression after this part of the template.
      if (!new RegExp(`${SQL_WRITE}"?\\$\\{$`, "i").test(text!.getText())) return [];
      const template = ts.findAncestor(text, ts.isTemplateExpression)!;
      const part = text === template.head ? 0 : template.templateSpans.findIndex((s) => s.literal === text) + 1;
      if (!ts.isTaggedTemplateExpression(template.parent)) return [];
      const tables = tablesOf(template.templateSpans[part]!.expression);
      return tables.some((table) => table === UNKNOWN || table in WATCHED) ? [at(text!, "SQL")] : [];
    });
    // SQL made elsewhere may write any table.
    const built = match(source, [".", "raw"]).flatMap(([, name]) => {
      const text = callOf(name!)?.arguments?.[0];
      return text && !ts.isStringLiteralLike(unwrap(text)) ? [at(name!, "sql.raw()")] : [];
    });
    return [...written, ...decided, ...raw, ...built];
  });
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
const CREATED = pathsOf("the form makes it, ", "a proposal makes it, ", "made naming", "made Private naming", "made before its owner");
const ALLOWED = pathsOf("the page's Allow");
const SAVED = pathsOf("saves it", "opened before", "made a button", "opens it", "makes it private", "take", "edit");
const CARDS = pathsOf("proposal");
/** The sign-in there takes another id, which nothing that was allowed names. */
const RENEWED = pathsOf("have another account", "name and address", "left and are back", "who then does", "disconnects", "signs in again", "leaves");
const ENDED = "Ends what was allowed.";
const BEGUN = "A sign-in begun, not connected: no page shows it, and a trigger naming it is opened for none (`own-sign-ins.test.ts`).";
const TOKENS = "The tokens of a sign-in and whether they work, under the id it has.";
const GIVEN = "A tool the agent has, the gift of every path here: a trigger uses it only if its owner was shown it, and none it lost.";
const PIECE = "A piece of SQL, no statement:";
const WRITERS: Record<string, string[] | string> = {
  // An agent's setting is written here (a trigger's through its own path, `updateIn`): opening one is the paths above.
  "access/procedures.ts | apply | update an unknown table": pathsOf("its agent, private, is opened"),
  "access/procedures.ts | set | update an unknown table":
    "An agent's or a page's owner, taken over by who manages its access: never a trigger's, which takes its own path (`ownershipAfter`).",
  "agents/builtin.ts | ensureAssistant | insert agents": "Stem, the workspace's, as it is made, when no trigger is on it.",
  // A copy: its maker's own, private from the start, no trigger on it, and no yes to an account written (`agents/copy.test.ts`).
  "agents/copy.ts | copyAgent | insert agents": "A new agent of its maker's, which no trigger is on yet, and nobody else can use.",
  "agents/copy.ts | copyAgent | insert agentSkills":
    "The skills of an agent its maker may open, who could give them to any new agent: each tool still asks for their own account.",
  "agents/tool-ask.ts | copyTools | insert agentTools":
    "The tools of an agent its maker may open, who could give them to any new agent: a private one still asks for their own account.",
  "agents/procedures.ts | create | insert agents": "A new agent, which no trigger is on yet.",
  "agents/procedures.ts | update | update agents": "Its settings: never whose it is, nor who may open it.",
  "agents/template.ts | unlinkAgent | update agents": "Its link to its plugin and its instructions (`UNLINKED`): never whose it is, nor who may open it.",
  "plugins/uninstall-procedures.ts | removeElements | update agents":
    "A kept agent unlinked from its plugin (`UNLINKED`): never whose it is, nor who may open it.",
  "plugins/procedures.ts | install | insert agents": "An agent the install makes, which no trigger is on yet.",
  "agents/builtin.ts | ensureAssistant | insert agentSkills": "Stem's platform skill, as it is made, when no trigger of it is opened for anything.",
  "agents/builtin.ts | ensureAssistant | insert triggers": "Stem's own triggers, as it is made: opened for nothing, the columns' default.",
  "agents/chat-trigger.ts | ensureChat | insert triggers": "A chat, whose Jobs are whoever writes there: opened for nothing, the columns' default.",
  "agents/procedures.ts | attach | insert agentSkills": GIVEN,
  "agents/record.ts | marksOf | sql.raw()": `${PIECE} one of an Audit row's details, by its constant name.`,
  "agents/tool-ask.ts | saveChosenTools | insert agentTools": GIVEN,
  "data/tables.ts | renameInConditions | update triggers": "The names of a field's choices in its conditions.",
  "db/schema.ts | oneOf | sql.raw()": `${PIECE} the values a column's check lists, from the schema's own constants.`,
  "db/upgrade-fixture.ts | seedPreUpgrade | SQL (5)": "The upgrade test's rows, from before private accounts.",
  "engine/delivery.ts | Delivery.reported | update questions":
    "Which turn of its session answered a question (`transcriptInput`): it names no account and allows none.",
  "exports/cursor.ts | opened | sql.raw()": `${PIECE} how many rows of a cursor to fetch, a number.`,
  "exports/scope.ts | namedPeople | sql.raw()": `${PIECE} one of three constant keys of an Audit row's details.`,
  // A load writes the archive's records, which hold no sign-in, no yes to one and no account a trigger was opened for (`archive/tables.ts`).
  "imports/rows.ts | Rows.flush | insert an unknown table": "A loaded workspace's rows: no sign-in, no yes to one, and no trigger opened for an account.",
  "imports/write.ts | Writer.#jobs | SQL": "Which conversation each loaded Job is of, as the file has it.",
  "imports/join.ts | credit | update an unknown table": "What someone made, theirs again once they accept: an owner where the load put nobody or its loader.",
  "imports/join.ts | relink | SQL": "A row's Job, held until its person accepted, named again.",
  "imports/join.ts | rename | update an unknown table": "The id that stood for someone, in a row's words and JSON, as their account's once they accept.",
  "imports/join.ts | turnBack | update triggers": "A trigger that waited for its person, theirs again, on or off as it was: opened for no account.",
  "engine/engine.ts | Engine.asked | insert questions":
    "What a session asks its person, never apart: it names the agent and the account its card shows, and only their yes allows them (`keepApproved`).",
  "engine/engine.ts | Engine.createJob | insert runs":
    "A Job, under who starts it and its trigger, sharing nothing: what it may use is its trigger's opening, or its person's own chat, read at each call (`ownWork`).",
  "engine/engine.ts | Engine.createRun | insert runs": "A workflow's run, which uses no private account, whoever starts it (`own-sign-in-calls.test.ts`).",
  "engine/question-flow.ts | QuestionFlow.grantFromAnswer | keepAskedApart()": ["in the Inbox, for a trigger's Job"],
  "platform/approvals.ts | useUp | keepApproved()": ["in a chat, before its call"],
  "platform/proposals.ts | createProposal | insert proposals": "An agent's items, which nobody was shown yet: they hold no account.",
  "platform/proposals.ts | closeCut | update proposals": "An item whose call was cut short, its accounts as they were kept.",
  "platform/proposals.ts | settleInterrupted | update proposals": "What became of an item cut short, its accounts as they were kept.",
  "platform/proposals.ts | recordOutcome | update proposals": "What an item's call gave, its accounts as they were kept.",
  "platform/proposals.ts | takeItem | update proposals": "An item taken, its accounts as they were kept.",
  "plugins/procedures.ts | install | insert agentSkills": "An agent the install makes, which no trigger is on yet.",
  "plugins/procedures.ts | install | insert agentTools": "An agent the install makes, which no trigger is on yet.",
  "plugins/release-notes-job.ts | applyNotesFix | update proposals":
    "A fix of the workspace's own agents and triggers, made or not: its items open nothing, and hold no account.",
  "plugins/update-procedures.ts | update | update an unknown table": "An element's own table (`tableOf`): its plugin's values alone, `upstream`.",
  "questions/answer.ts | answerItem | keepRead()": CARDS,
  "questions/answer.ts | keepRead | update proposals": CARDS,
  "retention/period.ts | pastRecordPeriod | sql.raw()": `${PIECE} a constant number of days.`,
  "retention/runs.ts | removeRunContent | update proposals": "Empties the items' content.",
  "retention/runs.ts | removeRunContent | update questions": "Empties what a question offered to remember: it names no agent and no account any more.",
  "secrets-reseal.ts | WORKSPACE_COLUMNS[4].rewrite | update toolSignIns": TOKENS,
  "secrets-reseal.ts | WORKSPACE_COLUMNS[5].rewrite | update toolSignIns": "A person's own mailbox, sealed again under the id it has: it allows nothing.",
  "skills/procedures.ts | create | setRequiredTools()": "A skill just made, which no agent has yet.",
  "skills/procedures.ts | setRequiredTools | insert skillPackageTools": GIVEN,
  "skills/procedures.ts | update | setRequiredTools()": `A tool for every agent with the skill, someone's private one included, and no account: "${EDITED}".`,
  "skills/proposed.ts | giveToAgent | insert agentSkills": "A skill its agent just wrote, which brings no tool.",
  "spending/items.ts | openNotice | insert questions": "A notice, which asks for no account and allows none.",
  "spending/waits.ts | whatWaits | sql.raw()": `${PIECE} a constant number of ids.`,
  "tools/ask-later.ts | askLater | insert questions": ["in the Inbox, for a trigger's Job"],
  "tools/ask-later.ts | subjectIs | sql.raw()": `${PIECE} one of two keys, as its type says, in a condition.`,
  "tools/ask-later.ts | keepAskedApart | keepAnswer()": ["in the Inbox, for a trigger's Job"],
  "tools/effect-settling.ts | askAboutEffect | insert questions": "A Question whether a call happened: a choice, which asks for no account and allows none.",
  // Another account's, or none's: only what a person removed goes on to it.
  "tools/oauth-store.ts | renamed | update toolSignInAgents": RENEWED,
  "tools/oauth-store.ts | renamed | update toolSignIns": RENEWED,
  "tools/oauth-store.ts | endOwn | update toolSignIns": pathsOf("name and address", "left and are back", "disconnects", "leaves"),
  "tools/oauth-store.ts | personStore | update toolSignIns (2)": TOKENS,
  "tools/grants.ts | markOAuthGrants | update toolSignIns (2)": "Which grant a sign-in's tokens are (`oauth_grant`), under the id it has: it allows nothing.",
  // The paths here sign in as it does (`signInOwn`); the flow itself is in `own-sign-ins.test.ts`.
  "tools/oauth.ts | finishFlow | update toolSignIns":
    "The callback: under the same id for the same account alone, else another; the first there keeps its own, which no page showed before it was connected.",
  "tools/oauth.ts | takeFlow | update toolSignIns": TOKENS,
  "tools/procedures.ts | ownSignIn | insert toolSignIns": BEGUN,
  // A person's own mailbox, saved only once its server took the sign-in (`own-mailbox.test.ts`).
  "tools/procedures.ts | saveOwnMailbox | insert toolSignIns": BEGUN,
  "tools/procedures.ts | saveOwnMailbox | update toolSignIns":
    "The same mailbox again, under the same id with what its person allowed; another goes through `renamed` first, which takes another id.",
  "tools/procedures.ts | startSignIn | ownSignIn()": BEGUN,
  "tools/procedures.ts | removeAllowedAgent | insert toolSignInAgents": ENDED,
  "tools/procedures.ts | removeAllowedAgent | update toolSignInAgents": ENDED,
  "tools/sign-in-for.ts | keepAnswer | insert toolSignInAgents": Object.keys(ANSWERS),
  "tools/sign-in-for.ts | keepApproved | keepAnswer()": ["in a chat, before its call"],
  "triggers/private-use.ts | closeTheirs | update triggers": pathsOf("first private tool"),
  "triggers/private-use.ts | privateUseAfter | openedNow()": [...CREATED, ...SAVED],
  "triggers/procedures.ts | allowAccount | openedNow()": ALLOWED,
  "triggers/procedures.ts | allowAccount | update triggers": ALLOWED,
  "triggers/procedures.ts | create | insert triggers": CREATED,
  "triggers/procedures.ts | create | privateUseAfter()": CREATED,
  "triggers/procedures.ts | dropLost | update an unknown table": "What waits on it, dropped: its fires or a poll's items.",
  "triggers/procedures.ts | dropWaiting | update an unknown table": "What waits on it, dropped: its fires or a poll's items.",
  "triggers/procedures.ts | updateIn | privateUseAfter()": SAVED,
  "triggers/procedures.ts | updateIn | update triggers": SAVED,
  "workflows/sharing.ts | setShared | update runs":
    "Its person's own chat, by them alone, never a trigger's Job: shared, it uses none of their accounts; no longer shared, it is as it was before.",
  "workspace/people.ts | endPersonSignIns | update triggers": pathsOf("leaves"),
  // In the removal's transaction, after `endPersonSignIns` ended what the person opened: a handed-over trigger is opened for nothing.
  "workspace/hand-over.ts | giveAway | update agents": "Whose a removed person's agent is now: who may open a private one, never a yes to an account.",
  "triggers/procedures.ts | handTrigger | update triggers":
    "Whose a removed person's trigger is now, its opening already ended with their access and a private one's takings gone: it waits for its new owner.",
};
/** The migrations that write what a trigger was opened for, its owner, a sign-in, or an agent's yes. */
const MIGRATIONS = [
  "0186_one_stem_per_workspace",
  // `oauth_grant` alone: a sign-in that may hold tokens is read again at start-up (`markOAuthGrants`).
  "0378_oauth_grant",
];

test("every writer of what allows a person's private account is listed, with the paths that go through it", () => {
  const found = writers(new Map(files(SRC).map((path) => [relative(SRC, path).split(sep).join("/"), readFileSync(path, "utf8")])));
  // One more in a function that has one is new too.
  const times = [...new Set(found)].map((writer) => {
    const n = found.filter((w) => w === writer).length;
    return n > 1 ? `${writer} (${n})` : writer;
  });
  expect(times.sort(), "a new writer of what allows a private account: list it in WRITERS with the paths that go through it").toEqual(
    Object.keys(WRITERS).sort(),
  );
  for (const [writer, paths] of Object.entries(WRITERS)) {
    expect(paths.length, writer).toBeGreaterThan(0);
    if (typeof paths !== "string") for (const path of paths) expect([...Object.keys(PATHS), ...Object.keys(ANSWERS)], writer).toContain(path);
  }
  const listed = new Set(Object.values(WRITERS).flat());
  expect([...Object.keys(PATHS), ...Object.keys(ANSWERS)].filter((path) => !listed.has(path))).toEqual([]);
});

test("every migration that writes them is listed, and none fills them", () => {
  const folder = join(SRC, "../drizzle");
  const writing = readdirSync(folder)
    .filter((name) => name.endsWith(".sql"))
    .filter((name) =>
      readFileSync(join(folder, name), "utf8")
        .replace(/--.*$/gm, "")
        .split(";")
        .some(
          (q) =>
            /\b(?:update|insert\s+into)\s+"?tool_sign_in(?:s|_agents)\b/i.test(q) ||
            (/\b(?:update|insert\s+into)\s+"?triggers\b/i.test(q) && /private_opened|owner_id/i.test(q)),
        ),
    );
  expect(writing.map((name) => name.replace(".sql", ""))).toEqual(MIGRATIONS);
});

test("the scan sees a new writer: any name of the table, a const's, an alias's or a helper's, columns named, spread or computed, or SQL", () => {
  const schema =
    "export const triggers = pgTable(); export const toolSignIns = pgTable(); export const proposals = pgTable(); export const pages = pgTable(); export const runs = pgTable(); export const agentTools = pgTable(); export const agentSkills = pgTable(); export const skillPackageTools = pgTable(); export const questions = pgTable();";
  const head = `
    import { triggers as t, toolSignIns, proposals, pages, runs, agentTools, agentSkills, skillPackageTools, questions } from "../db/schema.ts";
    import * as schema from "../db/schema.ts";
    import { moved } from "./other.ts";
    const { triggers: taken } = schema;
    const held = alias(t, "held");
    const again = held;
    const of = { trigger: t, agent: pages };
    async function put(tx, table, values) { await tx.update(table).set(values); }
    const store = async (tx, { table }) => tx.insert(table).values(values);
  `;
  const other = `import { triggers } from "../db/schema.ts"; export const moved = triggers;`;
  const seen = (code: string) =>
    writers(
      new Map([
        ["db/schema.ts", schema],
        ["triggers/other.ts", other],
        ["triggers/new.ts", `${head}async function f(tx) { ${code} }`],
      ]),
    )
      .map((w) => w.split(" | ").slice(1).join(" "))
      // The helpers' own writes, of no table while nothing calls them.
      .filter((w) => !/^(?:put|store) .*unknown/.test(w));
  for (const table of ["t", "schema.triggers", "taken", "held", "again", "moved", "of.trigger", "(on ? pages : t)"])
    for (const values of ["{ privateOpenedFor: x }", "{ name, ...use }", "values", "{ [column]: x }", "{ ownerId }"])
      expect(seen(`await tx.update(${table}).set(${values}).where(y);`), `${table} ${values}`).toEqual(["f update triggers"]);
  expect(seen("await put(tx, t, values);")).toEqual(["put update triggers"]);
  expect(seen("await put(tx, pages, values);")).toEqual([]);
  expect(seen("await store(tx, { table: held });")).toEqual(["store insert triggers"]);
  expect(seen("await tx.update(tables[0]).set(values);")).toEqual(["f update an unknown table"]);
  expect(seen("await tx.insert(t).values({ name }).onConflictDoUpdate({ target: t.id, set: { privateOpenedFor: x } });")).toEqual(["f insert triggers"]);
  expect(seen("await tx.update(toolSignIns).set({ oauthStatus });")).toEqual(["f update toolSignIns"]);
  expect(seen("await tx.update(proposals).set({ items });")).toEqual(["f update proposals"]);
  expect(seen("await tx.update(proposals).set({ status: 'asked' });")).toEqual([]);
  for (const text of [
    "update triggers set x",
    'insert into "tool_sign_ins" values',
    "update ${t} set x",
    "with a as (select ${y}) insert into ${held} values",
    "update runs set x",
    'insert into "agent_tools" values',
    "insert into agent_skills values",
    "insert into skill_package_tools values",
    "insert into questions values",
  ])
    expect(seen(`await tx.execute(sql\`${text}\`);`), text).toEqual(["f SQL"]);
  expect(seen("await tx.execute(sql`update ${pages} set x`);")).toEqual([]);
  expect(seen("await tx.execute(sql`update ${sql.raw(z)} set x`);")).toEqual(["f SQL", "f sql.raw()"]);
  for (const text of ["z", "`update ${z}`", "z + 'x'", "(z as string)"]) expect(seen(`await tx.execute(sql.raw(${text}));`), text).toEqual(["f sql.raw()"]);
  for (const text of ["'select 1'", "`select 1`"]) expect(seen(`await tx.execute(sql.raw(${text}));`), text).toEqual([]);
  expect(seen("await tx.execute(sql.raw('update runs set x'));")).toEqual(["f SQL"]);
  for (const column of ["access", "agentId", "config"]) expect(seen(`await tx.update(t).set({ ${column}: x });`), column).toEqual(["f update triggers"]);
  for (const column of ["sharedAt", "conversationId", "ownerId", "triggerId", "cause"])
    expect(seen(`await tx.update(runs).set({ ${column}: x });`), column).toEqual(["f update runs"]);
  expect(seen("await tx.update(runs).set({ status: 'failed' });")).toEqual([]);
  for (const table of ["agentTools", "agentSkills", "skillPackageTools"])
    expect(seen(`await tx.insert(${table}).values({ x });`), table).toEqual([`f insert ${table}`]);
  for (const column of ["apart", "remember"]) expect(seen(`await tx.insert(questions).values({ ${column}: x });`), column).toEqual(["f insert questions"]);
  expect(seen("await tx.update(questions).set({ status: 'expired' });")).toEqual([]);
  expect(seen("await tx.update(t).set({ name, ...(on ? { enabled: true } : {}) }); await openedNow(tx); hash.update(text).digest();")).toEqual([
    "f openedNow()",
  ]);
});
