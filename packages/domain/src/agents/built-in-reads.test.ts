import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "@typescript/typescript6";
import { expect, test } from "vitest";
import { eachParsed, owner, parse, statementOf, tokens, where } from "../test-support-source.ts";

// Stem is an agent like the others: it can't be deleted or renamed, it is the one `/assistant` opens, and it never opens a table
// only managers open. Nothing else depends on its marker (`agents.built_in`), and nothing pairs it with a person. So every read of a `builtIn` is listed
// here with why it is there, the skills' and the marketplaces' own columns of that name included; a new one fails until
// whoever adds it says why it is no rule of Stem's alone.

const ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const DIRS = ["packages/domain/src", "apps/web/src"];

/** [file, the declaration it is in, how many reads there, why]. */
const LISTED: [string, string, number, string][] = [
  [
    "packages/domain/src/access/check.ts",
    "stemAlone",
    1,
    "with nobody chatting with it, it reads nothing Custom: it works in everyone's workspace, so it reads what everyone may",
  ],
  [
    "packages/domain/src/access/check.ts",
    "stemChatting",
    1,
    "in its person's own chat it reads all they may: any other agent's Job reaches a restricted item only as its conversation reached it",
  ],
  ["apps/web/src/components/agents/AgentTemplate.tsx", "Duplicate", 1, "never duplicated: it has no such action"],
  [
    "apps/web/src/components/agents/TriggerSheet.tsx",
    "useOwnOnStem",
    1,
    "a trigger made on it, by someone without Change workspace settings, starts as theirs alone: opening one to others takes that permission",
  ],
  ["apps/web/src/components/agents/NewAgentStart.tsx", "ExistingStart", 1, "never offered to start from: it is no agent to copy"],
  ["apps/web/src/components/agents/PrivateCopy.tsx", "PrivateCopy", 1, "never copied: it has no such action"],
  ["apps/web/src/components/settings/AgentEditor.tsx", "AgentEditor", 1, "its name can't be typed over, and it has no Delete"],
  ["apps/web/src/components/settings/AgentEditor.tsx", "WhoHasAccess", 1, "not told of Stem, the workspace's"],
  ["apps/web/src/components/settings/SkillAccess.tsx", "SkillAccess", 1, "a skill's"],
  ["apps/web/src/routes/_app.settings.agents.index.tsx", "Agents", 1, "shown: its row wears Stem's mark"],
  ["apps/web/src/routes/_app.settings.plugins.index.tsx", "Marketplaces", 2, "a marketplace's"],
  ["apps/web/src/routes/_app.settings.skills.tsx", "Skills", 2, "a skill's"],
  [
    "packages/domain/src/access/procedures.ts",
    "settingsOf",
    3,
    "Stem stays the workspace's: it is offered no Private, nor is a skill it carries, as it works for everyone; and a skill's own",
  ],
  ["packages/domain/src/agents/access.ts", "mayBePrivate", 1, "Stem stays the workspace's: it is never made Private"],
  [
    "packages/domain/src/agents/consults.ts",
    "consultRights",
    1,
    "on Auto, it may consult every agent its person's chat may open: any other agent gets a restricted one only by name",
  ],
  ["packages/domain/src/agents/builtin.ts", "assistantGuard", 2, "neither deleted nor renamed"],
  ["packages/domain/src/agents/builtin.ts", "findAssistant", 1, "the one `/assistant` opens"],
  [
    "packages/domain/src/agents/builtin.ts",
    "stemChange",
    2,
    "changing it takes Change workspace settings: it works in everyone's chats, with each one's rights",
  ],
  ["packages/domain/src/agents/copy.ts", "copyAgent", 1, "never copied"],
  ["packages/domain/src/agents/procedures.ts", "toAgent", 1, "shown: its page says why it has no Delete"],
  ["packages/domain/src/archive/checks.ts", "ONE.agents.builtIn", 1, "an archive holds one, as a workspace does"],
  ["packages/domain/src/archive/checks.ts", "ONE.skills.builtIn", 1, "a skill's"],
  ["packages/domain/src/archive/setup.ts", "filesAsMade", 1, "a skill's"],
  ["packages/domain/src/archive/setup.ts", "workspaceIfShipped", 1, "a skill's"],
  [
    "packages/domain/src/agents/procedures.ts",
    "update",
    3,
    "it names no table only managers open: every member's agent, and every connected app's; as the one `/assistant` opens for everyone, it goes only on a harness that serves everyone's work; and what it knows being everyone's, changing its skills takes Change workspace settings",
  ],
  ["packages/domain/src/assistant/skill.ts", "syncPlatformSkill", 1, "a skill's"],
  ["packages/domain/src/data/table-access.ts", "opened", 1, "nor opens one it named before"],
  ["packages/domain/src/db/schema.ts", "agents", 2, "one per workspace"],
  ["packages/domain/src/db/schema.ts", "skillPackages", 1, "a skill's"],
  ["packages/domain/src/exports/setup.ts", "skillsOf", 1, "a skill's"],
  ["packages/domain/src/imports/start.ts", "MADE_WITH.skill", 1, "a skill's: an empty workspace has the built-in one"],
  ["packages/domain/src/imports/start.ts", "MADE_WITH.marketplace", 1, "a marketplace's, alike"],
  ["packages/domain/src/imports/write.ts", "Writer.#agents", 1, "written as the archive has it: a workspace has one"],
  ["packages/domain/src/imports/write.ts", "Writer.#toolsAndSkills", 1, "a skill's"],
  ["packages/domain/src/pages/agent-acts.ts", "manageable", 1, "a page never manages it, as it manages no plugin's agent"],
  [
    "packages/domain/src/platform/rights.ts",
    "agentRights",
    1,
    "its tools, which a connected AI app holds too, leave out files_read: no model call of ours carries the file",
  ],
  [
    "packages/domain/src/platform/rights.ts",
    "rightsOf",
    2,
    "its tools, which a connected AI app holds too, leave out files_read: no model call of ours carries the file",
  ],
  ["packages/domain/src/plugins/marketplace-procedures.ts", "listMarketplaces", 1, "a marketplace's"],
  ["packages/domain/src/plugins/marketplace-procedures.ts", "marketplaceView", 1, "a marketplace's"],
  ["packages/domain/src/plugins/marketplace-procedures.ts", "removeMarketplace", 1, "a marketplace's"],
  ["packages/domain/src/plugins/setup-export.ts", "draftOf", 1, "left out of an exported setup: each workspace has its own Stem"],
  ["packages/domain/src/plugins/setup-export.ts", "readSetup", 1, "a skill's"],
  ["packages/domain/src/plugins/setup-export.ts", "staying", 1, "listed as staying behind: each workspace has its own Stem"],
  ["packages/domain/src/runners/serves.ts", "ofStem", 2, "it works for everyone: on no harness that serves one person's work alone"],
  ["packages/domain/src/access/procedures.ts", "refuseMismatch", 1, "it works for everyone: its harness and runner are never made Private under it"],
  ["packages/domain/src/skills/procedures.ts", "pluginPackage", 1, "a skill's"],
  ["packages/domain/src/skills/procedures.ts", "refuseReadOnly", 1, "a skill's"],
  ["packages/domain/src/skills/procedures.ts", "views", 1, "a skill's"],
  ["packages/domain/src/skills/access.ts", "savedSkills", 1, "it works for everyone: it carries no skill only some may open"],
  ["packages/domain/src/skills/proposed.ts", "ownSkill", 1, "a skill's"],
  ["packages/domain/src/skills/stem.ts", "onStem", 1, "a skill it carries is everyone's: it stays Workspace, and changing it takes Change workspace settings"],
  ["packages/domain/src/tools/access.ts", "usableBy", 2, "uses an account open to everyone alone, until it acts with the rights of the person chatting"],
];
/** Where a read stands beside the row's person and decides nothing by it: the table's definition, and the row as it is shown. */
const WHOLE_ROW = ["packages/domain/src/db/schema.ts", "packages/domain/src/agents/procedures.ts"];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(path);
    return /\.tsx?$/.test(e.name) && !/\.(?:test|spec|eval)\.tsx?$/.test(e.name) && !/^(?:test-support|upgrade-fixture)/.test(e.name) ? [path] : [];
  });
}

/** Each read of a `builtIn` in `source`: off a row (`row.builtIn`, `{ builtIn } = row`), or in SQL text. Writing one is none. */
function reads(source: ts.SourceFile): ts.Node[] {
  return tokens(source).filter((t) => {
    if (/\bbuilt_in\b/.test(t.getText()) && !ts.isIdentifier(t)) return !ts.isCallExpression(t.parent) || t.parent.expression.getText() === "sql";
    if (!/^["']?builtIn["']?$/.test(t.getText())) return false;
    const at = t.parent;
    return (
      (ts.isPropertyAccessExpression(at) && at.name === t) ||
      (ts.isElementAccessExpression(at) && at.argumentExpression === t) ||
      (ts.isBindingElement(at) && (at.propertyName ?? at.name) === t)
    );
  });
}
const namesPerson = (read: ts.Node) => /\b(?:owner_?id|actor_?id|user_?id|creator)\b/i.test(statementOf(read).getText());

const found = await eachParsed(
  DIRS.flatMap((d) => sources(join(ROOT, d))),
  (source, path) => reads(source).map((read) => ({ file: relative(ROOT, path), read })),
);

test("every read of the built-in agent's marker is listed with why it is no rule of Stem's alone", () => {
  const counted = new Map<string, number>();
  for (const { file, read } of found) {
    const key = `${file} ${owner(read)?.path}`;
    counted.set(key, (counted.get(key) ?? 0) + 1);
  }
  expect([...counted].sort()).toEqual(LISTED.map(([file, path, n]) => [`${file} ${path}`, n]).sort());
});

test("no statement pairs the marker with a person: Stem is nobody's", () => {
  expect(found.filter(({ file, read }) => !WHOLE_ROW.includes(file) && namesPerson(read)).map(({ read }) => where(read))).toEqual([]);
});

test("the check finds a read off a row, taken apart or in SQL, and the person beside it; a write is none", () => {
  const of = (code: string) => reads(parse("probe.ts", code));
  expect(of(`const a = await db.select({ kind: agents.builtIn }).from(agents);`)).toHaveLength(1);
  expect(of(`const { builtIn: kind } = row;`)).toHaveLength(1);
  expect(of(`const a = row["builtIn"];`)).toHaveLength(1);
  expect(of("const a = sql`select 1 from agents where built_in = ${kind}`;")).toHaveLength(1);
  expect(of(`await db.insert(agents).values({ builtIn: "assistant" });`)).toHaveLength(0);
  expect(namesPerson(of(`const a = and(eq(agents.builtIn, "assistant"), eq(agents.ownerId, me));`)[0]!)).toBe(true);
  expect(namesPerson(of("const a = sql`built_in is null or field_agent.owner_id = ${me}`;")[0]!)).toBe(true);
  expect(namesPerson(of(`const a = eq(agents.builtIn, "assistant");`)[0]!)).toBe(false);
});
