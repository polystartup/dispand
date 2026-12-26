import { readdirSync } from "node:fs";
import { join, posix, sep } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";
import { callOf, parse } from "../test-support-source.ts";

// A person's change of an agent, or of what belongs to it, is decided with the agent held (`holdAgent`, `agents/hold.ts`): one that asked first and
// wrote after would land on an agent its owner made private in between. The procedures are read as code: each that writes to one of these tables,
// itself or through what it calls, is listed with what it does there, and holds the agent before, or is listed with why it needn't. A new
// one, or a new write in one, fails until it does. Calls are followed by name (an import, the file's own, `this.x()`, `engine.x()`): what a
// person's answer writes through the engine's other classes is a run's (`uses.test.ts`).

const SRC = join(import.meta.dirname, "..");
const TABLES = new Set([
  ...["agents", "agentTools", "agentSkills", "agentTables", "agentConsults", "agentEscalations", "agentNativePlugins", "agentToolDecisions"],
  ...["triggers", "memories", "memoryRevisions"],
]);
const SQL_WRITE = /\b(?:insert\s+into|update|delete\s+from)\s+"?(agents|agent_\w+|triggers|memories|memory_revisions)\b/i;

/** The procedures that write there with the agent held, and what they do: a write, or the function that makes it. */
const HELD: Record<string, string> = {
  "agents/procedures.ts#update": "attach, closeTheirs, consults, escalations, setTables, update agents",
  "agents/procedures.ts#remove": "Engine.deleteAgents",
  "agents/procedures.ts#access": "setAccess",
  "agents/procedures.ts#setToolPermission": "setPermission",
  "agents/procedures.ts#setToolLimits": "setLimits",
  "agents/procedures.ts#setNativePlugins": "delete agentNativePlugins, insert agentNativePlugins",
  "agents/procedures.ts#removeCliRule": "update agents",
  "agents/procedures.ts#chat": "ensureChat",
  "memory/procedures.ts#write": "writeMemory",
  "memory/procedures.ts#remove": "removeMemoryById",
  "memory/procedures.ts#move": "moveMemory",
  "memory/procedures.ts#accept": "acceptMemory",
  "memory/procedures.ts#revert": "revertMemory",
  "memory/procedures.ts#restore": "restoreMemory",
  "triggers/procedures.ts#create": "insert triggers",
  "triggers/procedures.ts#update": "dropLost, update triggers",
  "triggers/procedures.ts#hold": "setHold",
  "triggers/procedures.ts#release": "setHold",
  "triggers/procedures.ts#dropWaiting": "update ?",
  "triggers/procedures.ts#allowAccount": "update triggers",
  "triggers/procedures.ts#remove": "deleteTriggers",
  "triggers/procedures.ts#replaceUrl": "replaceWebhookSecret",
  "triggers/procedures.ts#setSignature": "update triggers",
};
/** Those that write there and decide nothing by who an agent is open to, by why. */
const FREE: Record<string, Record<string, string>> = {
  "makes the agent it writes to": {
    "agents/procedures.ts#create": "attach, consults, escalations, insert agents, setTables",
    "agents/procedures.ts#ensure": "ensureAssistant",
    "plugins/procedures.ts#install": "insert agentSkills, insert agentTools, insert agents, refreshActions",
  },
  "a plugin's elements, which no private agent is of: each change of one goes through its own procedure, above": {
    "plugins/procedures.ts#resolveConflict": "answerConflict",
    "plugins/uninstall-procedures.ts#uninstall": "removeElements",
    "plugins/update-procedures.ts#update": "removeElements, update ?",
  },
  "a change of a tool, a skill or a table, or its end, which every agent that has it takes, whoever it is open to": {
    "data/tables.ts#remove": "delete agentTables",
    "data/tables.ts#updateField": "updateFieldIn",
    "plugins/servers.ts#addServer": "addRunnerServer, createTool",
    "runners/move.ts#move": "moveRunnerTools",
    "skills/procedures.ts#update": "endRunsLostWith",
    "tools/procedures.ts#add": "createTool",
    "tools/procedures.ts#addFromCatalog": "createTool",
    "tools/procedures.ts#create": "createRunnerTool, createTool",
    "tools/procedures.ts#fillSettings": "refreshActions",
    "tools/procedures.ts#installFromCatalog": "createTool",
    "tools/procedures.ts#refresh": "refreshAny",
    "tools/procedures.ts#shareMine": "refreshActions",
    "tools/procedures.ts#update": "follow, refreshActions, refreshRunnerActions, repointed, updateRunnerTool",
  },
  "a Job's table joins its own agent's list, asked as a run's use (`closedToRun`, `uses.test.ts`)": { "data/tables.ts#create": "joinCreatedTable" },
  "the person's own account and their own polls, which they may take back from an agent they can open no more": {
    "tools/procedures.ts#removeAllowedAgent": "update triggers",
  },
  "ends what a person, or a workspace, had: their triggers' accounts, or all of it": {
    "workspace/organization.ts#archiveMember": "removeFromOrganization",
    "workspace/organization.ts#assign": "endPersonSignIns",
    "workspace/organization.ts#deleteWorkspace": "deleteWorkspaceIn",
    "workspace/organization.ts#removeMember": "removeFromOrganization",
    "workspace/organization.ts#transferOwnership": "endPersonSignIns",
    "workspace/organization.ts#unassign": "removeAssignments",
    "workspace/people.ts#removePerson": "removeAssignments",
  },
};

/** A function of the source: the writes it makes, and the functions it calls, each with where. */
type Fn = { id: string; file: string; name: string; node: ts.Node; sites: { at: number; what: string }[]; calls: { at: number; to: Fn }[] };

/** Every function of the source, and of `texts`, files by their path there. */
function read(texts: Record<string, string> = {}): Fn[] {
  const files = (readdirSync(SRC, { recursive: true }) as string[])
    .map((f) => f.split(sep).join("/"))
    .filter((f) => f.endsWith(".ts") && !/\.test\.ts$|test-support|^evals\/|^db\/(schema|upgrade-fixture)\.ts$/.test(f));
  const fns = new Map<string, Fn>();
  const parsed = [...new Set([...files, ...Object.keys(texts)])].map((f) => [f, parse(join(SRC, f), texts[f])] as const);
  for (const [file, source] of parsed) {
    const add = (name: string, node: ts.Node) => fns.set(`${file}#${name}`, { id: `${file}#${name}`, file, name, node, sites: [], calls: [] });
    for (const s of source.statements) {
      if (ts.isFunctionDeclaration(s) && s.name && s.body) add(s.name.text, s);
      if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer) add(d.name.text, d);
      if (ts.isClassDeclaration(s) && s.name) for (const m of s.members) if (ts.isMethodDeclaration(m) && m.body) add(`${s.name.text}.${m.name.getText()}`, m);
    }
  }
  for (const [file, source] of parsed) {
    const tables = new Map<string, string>();
    const named = new Map<string, string>();
    for (const s of source.statements) {
      if (!ts.isImportDeclaration(s) || !s.importClause?.namedBindings || !ts.isNamedImports(s.importClause.namedBindings)) continue;
      const from = (s.moduleSpecifier as ts.StringLiteral).text;
      const path = from.startsWith(".") ? posix.join(posix.dirname(file), from) : from;
      for (const e of s.importClause.namedBindings.elements) {
        const name = (e.propertyName ?? e.name).text;
        if (path === "db/schema.ts") tables.set(e.name.text, name);
        else named.set(e.name.text, `${path}#${name}`);
      }
    }
    for (const fn of [...fns.values()].filter((f) => f.file === file)) {
      const visit = (n: ts.Node): void => {
        if (ts.isTemplateLiteral(n) && SQL_WRITE.test(n.getText())) fn.sites.push({ at: n.pos, what: `sql ${SQL_WRITE.exec(n.getText())![1]}` });
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ["insert", "update", "delete"].includes(n.expression.name.text)) {
          const [table] = n.arguments;
          const db = /(?:^|\.)(?:tx|db|t)$/.test(n.expression.expression.getText().trim());
          const name = table && ts.isIdentifier(table) ? tables.get(table.text) : undefined;
          if (name ? TABLES.has(name) : db) fn.sites.push({ at: n.pos, what: `${n.expression.name.text} ${name ?? "?"}` });
        }
        if (ts.isIdentifier(n) && callOf(n)) {
          const method = ts.isPropertyAccessExpression(n.parent) && n.parent.name === n;
          const on = method ? (n.parent as ts.PropertyAccessExpression).expression.getText() : "";
          const to = method
            ? on === "this"
              ? fns.get(`${file}#${fn.name.split(".")[0]}.${n.text}`)
              : /(?:^|\.)engine$/.test(on)
                ? fns.get(`engine/engine.ts#Engine.${n.text}`)
                : undefined
            : fns.get(named.get(n.text) ?? `${file}#${n.text}`);
          if (to && to !== fn) fn.calls.push({ at: n.pos, to });
        }
        n.forEachChild(visit);
      };
      visit(fn.node);
    }
  }
  return [...fns.values()];
}
/** Whether `node` is a procedure: built from one of `rpc/context.ts` (`memberProcedure.input(…).handler(…)`). */
function isProcedure({ node }: Fn): boolean {
  let n: ts.Node | undefined = ts.isVariableDeclaration(node) ? node.initializer : undefined;
  while (n && (ts.isCallExpression(n) || ts.isPropertyAccessExpression(n))) n = n.expression;
  return !!n && ts.isIdentifier(n) && n.text.endsWith("Procedure");
}

/** The functions that write there, themselves or through what they call; and whether each does so only once the agent is held. */
function writers(fns: Fn[]) {
  const reach = (from: Fn[], but = new Set<Fn>()) => {
    const all = new Set(from);
    for (let n = 0; n !== all.size;) {
      n = all.size;
      for (const f of fns) if (!but.has(f) && f.calls.some((c) => all.has(c.to))) all.add(f);
    }
    return all;
  };
  const writes = reach(fns.filter((f) => f.sites.length));
  // `holdAgent`, and what only holds: a file's own `hold`.
  const holds = reach(
    fns.filter((f) => f.id === "agents/hold.ts#holdAgent"),
    writes,
  );
  const known = new Map<Fn, boolean>();
  const held = (f: Fn): boolean => {
    const was = known.get(f);
    if (was !== undefined) return was;
    known.set(f, true);
    const before = (at: number) => f.calls.some((c) => holds.has(c.to) && c.at < at);
    const all = f.sites.every((s) => before(s.at)) && f.calls.every((c) => !writes.has(c.to) || before(c.at) || held(c.to));
    known.set(f, all);
    return all;
  };
  const does = (f: Fn) => [...new Set([...f.sites.map((s) => s.what), ...f.calls.filter((c) => writes.has(c.to)).map((c) => c.to.name)])].sort().join(", ");
  return { writes, held, does };
}

test("procedures › each that writes to an agent, or to what belongs to it, holds the agent first, or says why it needn't", () => {
  const fns = read();
  const { writes, held, does } = writers(fns);
  const found = fns.filter((f) => writes.has(f) && isProcedure(f));
  const listed = (of: Fn[]) => Object.fromEntries(of.map((f) => [f.id, does(f)]));
  expect(listed(found.filter(held))).toEqual(HELD);
  expect(listed(found.filter((f) => !held(f)))).toEqual(Object.assign({}, ...Object.values(FREE)));
  // What else writes in a file of procedures is reached by one of them.
  const reached = new Set(found);
  for (const f of reached) for (const c of f.calls) if (writes.has(c.to)) reached.add(c.to);
  expect(fns.filter((f) => writes.has(f) && f.file.endsWith("procedures.ts") && !reached.has(f)).map((f) => f.id)).toEqual([]);
});

test("procedures › a write before the agent is held, beside it, or through a function that doesn't hold it, isn't held", () => {
  const code = `
    import { agentTools } from "../db/schema.ts";
    import { setPermission } from "../agents/tool-ask.ts";
    import { holdAgent } from "../agents/hold.ts";
    const hold = (tx) => holdAgent(tx, {}, {});
    const first = memberProcedure.handler(({ context }) => context.db.transaction(async (tx) => { await hold(tx); await tx.delete(agentTools); }));
    const late = memberProcedure.handler(({ context }) => context.db.transaction(async (tx) => { await tx.delete(agentTools); await hold(tx); }));
    const never = memberProcedure.handler(({ context }) => context.db.transaction((tx) => setPermission(tx, "w", {})));
    const raw = memberProcedure.handler(({ context }) => context.db.execute(sql\`update agents set name = ''\`));
    const reads = memberProcedure.handler(({ context }) => context.db.select().from(agentTools));
  `;
  const fns = read({ "made/procedures.ts": code });
  const { writes, held } = writers(fns);
  const made = fns.filter((f) => f.file === "made/procedures.ts" && writes.has(f)).map((f) => [f.name, held(f)]);
  expect(made).toEqual([
    ["first", true],
    ["late", false],
    ["never", false],
    ["raw", false],
  ]);
});
