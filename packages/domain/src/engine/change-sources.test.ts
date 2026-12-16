import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ClaudeSessionStart } from "@dispand/runner-protocol";
import { getTableColumns } from "drizzle-orm";
import ts from "typescript";
import { expect, test } from "vitest";
import { AgentSnapshot } from "../db/jsonb.ts";
import { agents, harnesses, tools, triggers, workspaceSettings } from "../db/schema.ts";
import { callOf, owner, parse, where } from "../test-support-source.ts";
import type { StartParams } from "./harness.ts";
import { CHANGES } from "./moved.ts";
import type { Tooling } from "./tooling.ts";

// A chat says when someone else changed its agent's instructions or what it can use (`moved.ts`). Everything that gives an
// agent either is listed here, by what it is made of and by who writes it: told by a row of the Audit the check reads, or not
// told, with why. A new one fails until it is listed, so whoever adds it decides whether the agent's people hear of it.

type Change = keyof typeof CHANGES;
/** The Audit's row that tells it, and the kinds of settings it says changed. */
type Told = { [A in Change]: readonly [A, ...(typeof CHANGES)[A][number][]] }[Change];
/** Told, or why it isn't. */
type Verdict = Told | string;

const ROW = "the row itself: which it is, whose, since when, and the plugin's values under its own";
const NAME = "a name or a description: neither instructions nor something it can use";
const MODEL = "how its model answers: neither instructions nor something it can use";
const WORK = "when and how much it works";
const LISTED = "what the tool's own server lists: nobody in the workspace changed it";
const MOVED = "where it runs: a line of its own says it (`movedOf`)";
const PEOPLE = "the people it may ask: it gets their answer, nothing of theirs to use";
const CONVERSATION = "what the conversation itself is, holds or asked for";

/** What an agent gives a session: what a conversation keeps of it (its snapshot). */
const SNAPSHOT = {
  invokedSkills: CONVERSATION,
  id: ROW,
  name: NAME,
  harnessId: ["agent.updated", "instructions", "access"],
  systemPrompt: ["agent.updated", "instructions"],
  model: MODEL,
  effort: MODEL,
  skills: ["agent.updated", "access"],
  tools: ["agent.updated", "access"],
  bundles: ["agent.updated", "access"],
  tables: ["agent.updated", "access"],
  selfLearning: ["agent.updated", "access"],
  consults: ["agent.updated", "access"],
  escalations: PEOPLE,
  only: "a Stem Job's, which is no conversation",
  revision: "strict permissions' count of its saves, each told by what it changed",
} satisfies Record<keyof AgentSnapshot, Verdict>;

/** What it reads as it goes on. */
const TOOLING = {
  invokedSkills: CONVERSATION,
  skills: ["skill.updated", "content", "access"],
  runnerTools: ["tool.updated", "address", "permissions", "content"],
  httpTools: ["tool.updated", "address", "permissions"],
  nativePlugins: ["plugin.nativeApproved", "content"],
  agentId: ROW,
  jobId: CONVERSATION,
  jobOwnerId: CONVERSATION,
  filesOwnerId: CONVERSATION,
} satisfies Record<keyof Tooling, Verdict>;

/** What a session is started with. */
const START = {
  systemPrompt: ["harness.updated", "instructions"],
  skills: TOOLING.skills,
  nativePlugins: TOOLING.nativePlugins,
  mcpServers: TOOLING.runnerTools,
  unasked: ["agent.updated", "permissions"],
  rules: ["agent.updated", "permissions"],
  permissionMode: ["harness.updated", "permissions"],
  askTargets: ["agent.updated", "access"],
  escalate: PEOPLE,
  preferAgents: PEOPLE,
  memory: "what agents and people keep writing there, with no row per conversation it reaches",
  jobMemory: "what agents and people keep writing there, with no row per conversation it reaches",
  model: MODEL,
  effort: MODEL,
  restricted: SNAPSHOT.only,
  steered: "the Job read outside text: it only asks before more",
  harness: MOVED,
  cwd: CONVERSATION,
  sessionId: CONVERSATION,
  runKey: CONVERSATION,
  prompt: CONVERSATION,
  recap: CONVERSATION,
  initialContext: CONVERSATION,
  files: CONVERSATION,
  expectedOutputs: CONVERSATION,
  interactive: CONVERSATION,
  resumeCliSessionId: CONVERSATION,
  jobToken: CONVERSATION,
  grant: CONVERSATION,
} satisfies Record<keyof ClaudeSessionStart | keyof StartParams, Verdict>;

/** The columns of the tables with settings a person edits. */
const COLUMNS: { table: typeof agents | typeof harnesses | typeof triggers | typeof tools | typeof workspaceSettings; of: Record<string, Verdict> }[] = [
  {
    table: agents,
    of: {
      id: ROW,
      workspaceId: ROW,
      ownerId: ROW,
      name: NAME,
      harnessId: SNAPSHOT.harnessId,
      systemPrompt: SNAPSHOT.systemPrompt,
      description: NAME,
      model: MODEL,
      effort: MODEL,
      bundles: SNAPSHOT.bundles,
      allTables: SNAPSHOT.tables,
      selfLearning: SNAPSHOT.selfLearning,
      consultMode: SNAPSHOT.consults,
      escalateMode: PEOPLE,
      preferAgents: PEOPLE,
      cliRules: START.rules,
      pluginId: ROW,
      pluginComponent: ROW,
      upstream: ROW,
      overridden: ROW,
      builtIn: ROW,
      revision: SNAPSHOT.revision,
      createdAt: ROW,
    },
  },
  {
    table: harnesses,
    of: {
      id: ROW,
      workspaceId: ROW,
      ownerId: ROW,
      name: NAME,
      type: ROW,
      runnerId: MOVED,
      kind: MOVED,
      permissionMode: START.permissionMode,
      model: MODEL,
      baseUrl: MOVED,
      addressChangedAt: ROW,
      apiKeySealed: "the workspace's account with the model's provider: neither instructions nor something it can use",
      systemPrompt: START.systemPrompt,
      maxTokens: MODEL,
      effort: MODEL,
      temperature: MODEL,
      maxWorking: WORK,
      createdAt: ROW,
    },
  },
  {
    table: triggers,
    of: {
      id: ROW,
      ownerId: ROW,
      agentId: ROW,
      kind: ROW,
      enabled: ["trigger.updated", "instructions", "status"],
      name: NAME,
      instructions: ["trigger.updated", "instructions"],
      concurrency: WORK,
      rateCap: WORK,
      config: ["trigger.updated", "instructions", "status"],
      nextFireAt: WORK,
      lastCheckedAt: WORK,
      pollCursor: WORK,
      pluginId: ROW,
      pluginComponent: ROW,
      upstream: ROW,
      overridden: ROW,
      createdAt: ROW,
      updatedAt: ROW,
    },
  },
  {
    table: tools,
    of: {
      id: ROW,
      workspaceId: ROW,
      ownerId: ROW,
      name: NAME,
      kind: ROW,
      permissionRevision: "a count of changes each told",
      url: ["tool.updated", "address"],
      urlSealed: ["tool.updated", "address"],
      transport: ["tool.updated", "address"],
      headersSealed: ["tool.signedIn"],
      actions: LISTED,
      disabled: ["tool.updated", "permissions"],
      actionsError: LISTED,
      pollable: WORK,
      refreshedAt: LISTED,
      catalogId: ROW,
      pluginId: ROW,
      pluginComponent: ROW,
      upstream: ROW,
      overridden: ROW,
      runnerId: ["tool.moved"],
      runnerTool: ["tool.updated", "address"],
      auth: ["tool.signedIn"],
      oauthSealed: ["tool.signedIn"],
      oauthStatus: ["tool.signedIn"],
      oauthStateHash: "a sign-in under way: its end is told",
      oauthClientId: "the app it signs in through: the sign-in it then needs is told",
      createdAt: ROW,
    },
  },
  { table: workspaceSettings, of: { workspaceId: ROW, checkpoint: WORK, strictPermissions: ["workspace.strictPermissionsSwitched"], budgetTimeZone: WORK } },
];

const NEW = "makes a new one: an agent has it once it is saved with it";
const SAME = "the same value, sealed another way";
const PLUGIN = "what a plugin offers or made: each of its elements is written by its own procedure";
const SAVED = ["agent.updated", "instructions", "access", "permissions"] as const;
const ACCESS = ["agent.updated", "access"] as const;
const ASKS = ["agent.updated", "permissions"] as const;

/** Every function that writes a table that feeds a chat, `file#path` (`owner`'s path): the tables, and what tells it. */
const WRITERS: Record<string, [tables: string, Verdict]> = {
  "agents/builtin.ts#ensureAssistant": ["agentSkills agents triggers", "makes the workspace's Stem, which nobody has talked to yet"],
  "agents/chat-trigger.ts#ensureChat": ["triggers", "makes a chat with no instructions where there was none"],
  "agents/consults.ts#setConsults": ["agentConsults", SAVED],
  "agents/escalations.ts#setEscalations": ["agentEscalations", PEOPLE],
  "agents/procedures.ts#attach": ["agentSkills", SAVED],
  "agents/procedures.ts#create": ["agents", "makes a new one, which nobody talked to yet"],
  "agents/procedures.ts#removeCliRule": ["agents", ASKS],
  "agents/procedures.ts#setNativePlugins": ["agentNativePlugins", ["plugin.nativeGranted", "access"]],
  "agents/procedures.ts#setTables": ["agentTables", SAVED],
  "agents/procedures.ts#update": ["agents", SAVED],
  "agents/remember.ts#writeNative": ["agents", ASKS],
  "agents/tool-ask.ts#askAgain": ["agentTools", "only with a tool's new address or runner, which is told"],
  "agents/tool-ask.ts#forgetDroppedTools": ["agentSkillToolPermissions", ["skill.updated", "content", "access"]],
  "agents/tool-ask.ts#moveToolPermissions": ["agentSkillToolPermissions", ["tool.moved"]],
  "agents/tool-ask.ts#saveChosenTools": ["agentSkillToolPermissions agentTools", SAVED],
  "agents/tool-ask.ts#writePermission": ["agentTools", ASKS],
  "agents/tool-ask.ts#writeSkillPermission": ["agentSkillToolPermissions", ASKS],
  "assistant/skill.ts#syncPlatformSkill": ["skillPackages", "Dispand's own skill, which a new version of Dispand brings"],
  "data/tables.ts#remove": ["agentTables", ACCESS],
  "engine/budget-holds.ts#BudgetHolds.budgetChanged": ["triggers", WORK],
  "engine/engine.ts#Engine.deleteAgents": ["agents", ACCESS],
  "engine/engine.ts#Engine.setLimit": ["harnesses", WORK],
  "engine/scheduler.ts#Scheduler.claimPolls": ["triggers", WORK],
  "engine/scheduler.ts#Scheduler.claimScheduleTrigger": ["triggers", WORK],
  "engine/scheduler.ts#Scheduler.recordPoll": ["triggers", WORK],
  "harnesses/procedures.ts#create": ["harnesses", NEW],
  "harnesses/procedures.ts#remove": ["harnesses", "refused while an agent is on it"],
  "harnesses/procedures.ts#update": ["harnesses", ["harness.updated", "instructions", "permissions"]],
  "platform/proposals.ts#generatedPlugin": ["plugins", NEW],
  "platform/proposals.ts#recordCreated": ["plugins", PLUGIN],
  "platform/rights.ts#joinCreatedTable": ["agentTables agents", ACCESS],
  "plugins/drafts.ts#draft": ["plugins", PLUGIN],
  "plugins/procedures.ts#install": ["agentSkills agentTools agents plugins skillPackages", NEW],
  "plugins/runner-servers.ts#storeNativeFiles": ["pluginNativeFiles", ["plugin.nativeApproved", "content"]],
  "plugins/runner-servers.ts#storePluginFiles": ["pluginFiles", ["tool.updated", "content"]],
  "plugins/servers.ts#addRunnerServer": ["tools", NEW],
  "plugins/uninstall-procedures.ts#removeElements": [
    "agentSkills agentTables agentTools agents plugins skillPackageTools skillPackages tools triggers",
    ACCESS,
  ],
  "plugins/uninstall-procedures.ts#uninstall": ["plugins", ["plugin.nativeGranted", "access"]],
  "plugins/update-procedures.ts#approveNative": ["plugins", ["plugin.nativeApproved", "content"]],
  "plugins/update-procedures.ts#markCommunity": ["plugins skillPackages", "where it came from: what it says is told, and its agents only ask before more"],
  "plugins/update-procedures.ts#update": ["? plugins skillPackages", ["tool.updated", "content"]],
  "runners/move-tools.ts#moveRunnerTools": ["tools triggers", ["tool.moved"]],
  "runners/move.ts#move": ["harnesses", MOVED],
  "runners/workspace-plugin.ts#workspacePlugin": ["plugins", "which of a runner's CLIs it is offered to: what they load is their machine's"],
  "secrets-reseal.ts#WORKSPACE_COLUMNS[0].rewrite": ["harnesses", SAME],
  "secrets-reseal.ts#WORKSPACE_COLUMNS[2].rewrite": ["tools", SAME],
  "secrets-reseal.ts#WORKSPACE_COLUMNS[3].rewrite": ["tools", SAME],
  "secrets-reseal.ts#resealHeaders": ["tools", SAME],
  "skills/procedures.ts#create": ["skillPackages", NEW],
  "skills/procedures.ts#remove": ["skillPackages", "refused while an agent has it"],
  "skills/procedures.ts#setRequiredTools": ["skillPackageTools", ["skill.updated", "access"]],
  "skills/procedures.ts#store": ["skillFiles skillPackages skills", ["skill.updated", "content"]],
  "skills/procedures.ts#update": ["skillPackages", ["skill.updated", "content", "access"]],
  "skills/procedures.ts#writeFiles": ["skillPackages", ["skill.updated", "content"]],
  "spending/kept.ts#deleteTriggers": ["triggers", ["trigger.deleted", "instructions"]],
  "spending/settings.ts#setTimeZone": ["workspaceSettings", WORK],
  "tools/oauth-store.ts#oauthStore": ["tools", "the tokens of one sign-in, or its end: the next one is told"],
  "tools/oauth.ts#finishFlow": ["tools", ["tool.signedIn"]],
  "tools/oauth.ts#takeFlow": ["tools", "a sign-in under way: its end is told"],
  "tools/procedures.ts#createRunnerTool": ["tools", NEW],
  "tools/procedures.ts#fillSettings": ["tools", ["tool.signedIn"]],
  "tools/procedures.ts#remove": ["tools", "refused while an agent has it"],
  "tools/procedures.ts#setActionEnabled": ["tools", ["tool.updated", "permissions"]],
  "tools/procedures.ts#setPollable": ["tools", WORK],
  "tools/procedures.ts#update": ["tools", ["tool.updated", "address"]],
  "tools/procedures.ts#updateRunnerTool": ["tools", ["tool.updated", "address"]],
  "tools/reseal.ts#resealToolHeaders": ["tools", SAME],
  "tools/reseal.ts#sealOne": ["tools", SAME],
  "tools/store.ts#insertTool": ["tools", NEW],
  "tools/store.ts#refreshActions": ["tools", LISTED],
  "tools/store.ts#refreshRunnerActions": ["tools", LISTED],
  "tools/store.ts#retarget": ["tools", "only tests call it: `tools.update` changes an address"],
  "triggers/procedures.ts#create": ["triggers", ["trigger.created", "instructions"]],
  "triggers/procedures.ts#update": ["triggers", ["trigger.updated", "instructions", "status"]],
  "workspace/procedures.ts#setCheckpoint": ["workspaceSettings", WORK],
  "workspace/procedures.ts#setStrictPermissions": ["workspaceSettings", ["workspace.strictPermissionsSwitched"]],
  // A table picked as it runs (`?`), none of them one that feeds a chat but a plugin update's.
  "audit/sweep.ts#sweep": ["?", "the Audit's own old rows"],
  "spending/waits.ts#markWaiting": ["?", WORK],
};

/** The tables what an agent is given is kept in. */
const FEEDS = [
  ...["agents", "harnesses", "triggers", "tools", "workspaceSettings"],
  ...["agentTools", "agentSkills", "agentSkillToolPermissions", "agentNativePlugins", "agentTables", "agentConsults", "agentEscalations"],
  ...["skillPackages", "skillPackageTools", "skills", "skillFiles", "plugins", "pluginFiles", "pluginNativeFiles"],
];

const SRC = join(import.meta.dirname, "..");

/** Each function that writes one of those tables through Drizzle, with the tables; `?`: one it picks as it runs. */
function writers(): Record<string, string> {
  const found = new Map<string, Set<string>>();
  for (const file of readdirSync(SRC, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts") || /\.(test|eval)\.ts$|test-support|^db\//.test(file)) continue;
    const text = readFileSync(join(SRC, file), "utf8");
    if (!text.includes("db/schema.ts")) continue;
    // The schema's name of each table a file imports (`tools as toolsTable`).
    const tables = new Map<string, string>();
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && node.moduleSpecifier.getText().includes("db/schema.ts")) {
        const names = node.importClause?.namedBindings;
        if (names && ts.isNamedImports(names)) for (const e of names.elements) tables.set(e.name.text, (e.propertyName ?? e.name).text);
      }
      if (ts.isIdentifier(node) && ["insert", "update", "delete"].includes(node.text) && ts.isPropertyAccessExpression(node.parent)) {
        const given = callOf(node)?.arguments?.[0];
        const named =
          given && (ts.isPropertyAccessExpression(given) && given.expression.getText() === "schema" ? given.name.text : tables.get(given.getText()));
        // A `Map`'s `delete(key)` and a hash's `update(text)` aren't called on the database or a transaction.
        const table = named ?? (given && /(db|tx)$/.test(node.parent.expression.getText()) ? "?" : "");
        if (table === "?" || FEEDS.includes(table)) {
          const key = `${file}#${owner(node)?.path ?? `? (${where(node)})`}`;
          found.set(key, (found.get(key) ?? new Set()).add(table));
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(join(SRC, file), text));
  }
  return Object.fromEntries([...found].map(([key, names]) => [key, [...names].sort().join(" ")]));
}

test("every setting an agent's session is made of is told, or says why not", () => {
  expect(Object.keys(SNAPSHOT).sort()).toEqual(Object.keys(AgentSnapshot.shape).sort());
  for (const { table, of } of COLUMNS) expect(Object.keys(of).sort()).toEqual(Object.keys(getTableColumns(table)).sort());
});

test("every function that writes what feeds a chat is told, or says why not", () => {
  expect(writers()).toEqual(Object.fromEntries(Object.entries(WRITERS).map(([key, [tables]]) => [key, tables])));
});

test("each kind of change the check reads tells something listed here", () => {
  const settings = [SNAPSHOT, TOOLING, START, ...COLUMNS.map((c) => c.of)].flatMap((of) => Object.values<Verdict>(of));
  const verdicts = [...settings, ...Object.values(WRITERS).map(([, verdict]) => verdict)].filter((v) => typeof v !== "string");
  const kinds = (action: string, of: readonly string[]) => (of.length ? of.map((kind) => `${action} ${kind}`) : [action]);
  const told = new Set(verdicts.flatMap(([action, ...of]) => kinds(action, of)));
  expect([...told].sort()).toEqual(
    Object.entries(CHANGES)
      .flatMap(([action, of]) => kinds(action, of))
      .sort(),
  );
});
