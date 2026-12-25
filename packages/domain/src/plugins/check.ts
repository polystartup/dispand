import { access, constants, readdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Message } from "../messages/index.ts";
import { instructionsProblem, tableProblem } from "../triggers/procedures.ts";
import { PackageError, validatePackage } from "../skills/package.ts";
import { holdsProblem } from "../tools/pollable.ts";
import { cronProblem } from "../workflows/schedule.ts";
import { type AgentDefinition, TriggerDefinition } from "./definitions.ts";
import { FOLDER, kindAt, type NotImported, pluginPath, readJson } from "./fs.ts";
import { readForInstall } from "./read-for-install.ts";
import { componentsOf, type PluginComponents, type PluginContents, serverMap } from "./read-plugin.ts";

/** The rule `npx dispand plugin new` holds a name to. */
export { PluginName } from "./standard.ts";

// What an install would make of a plugin folder on this computer (`npx dispand plugin check`): the
// server's own read and summary, with no server, database or network.

/** What a read left out, with where to fix it: `file` from the plugin's root, and `what` in it when it holds more than that. */
export type Problem = NotImported & { file: string; what?: string };

const MANIFEST = { standard: "plugin.json", claude: ".claude-plugin/plugin.json" };
/** The notes that name a skill's file from the `skills` folder (`skillFiles`); every other one names it from the plugin's root. */
const IN_SKILLS = new Set(["notImported.skillPath", "notImported.notRegular", "notImported.larger"]);

/** A folder of the plugin its reader has no permission to list or to enter, or a file it has none to read; an install's checkout never has one. */
export class UnreadableFolder extends Error {
  constructor(path: string) {
    super(`${path} can't be read: check its permissions.`);
  }
}

/** Throws `UnreadableFolder` when the file or folder at `path` (the root: empty) can't be read. */
async function checkReadable(root: string, path: string, folder: boolean): Promise<void> {
  await access(join(root, path), folder ? constants.R_OK | constants.X_OK : constants.R_OK).catch((err: NodeJS.ErrnoException) => {
    throw err.code === "EACCES" || err.code === "EPERM" ? new UnreadableFolder(path || basename(root)) : err;
  });
}

/** The symbolic links under `root`, as `fetchGit` lists a checkout's; its `.git` aside. Throws `UnreadableFolder`. */
async function linksIn(root: string): Promise<string[]> {
  const links: string[] = [];
  // Folder by folder: `readdir`'s own `recursive` goes through links.
  const walk = async (prefix: string) => {
    await checkReadable(root, prefix.slice(0, -1), true);
    for (const d of await readdir(join(root, prefix), { withFileTypes: true })) {
      const path = `${prefix}${d.name}`;
      if (d.isSymbolicLink()) links.push(path);
      else if (path === ".git") continue;
      else if (d.isDirectory()) await walk(`${path}/`);
      else await checkReadable(root, path, false);
    }
  };
  await walk("");
  return links.sort();
}

/** The file of a Claude layout that gives the server `name`: the first to, in the reader's order (`readServers`). */
async function serverFile(root: string, name: string): Promise<string> {
  const holds = (value: unknown) => Object.hasOwn(serverMap(value) ?? {}, name);
  if (holds(await readJson(root, ".mcp.json"))) return ".mcp.json";
  const manifest = await readJson(root, MANIFEST.claude);
  for (const item of [(manifest as { mcpServers?: unknown } | null | undefined)?.mcpServers].flat()) {
    if (typeof item !== "string") {
      if (holds(item)) break;
      continue;
    }
    const file = pluginPath(root, item);
    if (file !== null && holds(await readJson(root, file))) return file;
  }
  return MANIFEST.claude;
}

/** Where a person fixes what a note is about. */
async function placeOf(root: string, layout: PluginContents["layout"], { component, name, reason }: NotImported): Promise<{ file: string; what?: string }> {
  switch (component) {
    case "manifest":
      return { file: MANIFEST[layout], what: name };
    case "mcp-server": {
      if (layout === "standard") return name === "mcp.json" ? { file: name } : { file: "mcp.json", what: name };
      return { file: await serverFile(root, name), what: name };
    }
    case "skill":
      return { file: reason.key === "notImported.skillsNotFolder" || name.startsWith("skills/") ? name : `skills/${name}` };
    case "hook":
      return (await kindAt(root, "hooks")) === "absent" ? { file: MANIFEST.claude, what: name } : { file: name };
    case "command":
      return (await kindAt(root, "commands")) === "dir" ? { file: `commands/${name}.md` } : { file: MANIFEST.claude, what: name };
    case "bin":
      return { file: "bin" };
    default:
      return { file: IN_SKILLS.has(reason.key) ? `skills/${name}` : name };
  }
}

/** Why its agent, made as defined, couldn't have what the trigger watches or calls, or null. Tables go by name in any case, as Set up finds them. */
function agentRefusal(config: TriggerDefinition["config"], { bundles = [], tables = "all", tools }: AgentDefinition): Message | null {
  if (config.kind === "primitive") return tableProblem(bundles, tables === "all" ? tables : tables.map((t) => t.toLowerCase()), config.table.toLowerCase());
  if (config.kind === "poll") return holdsProblem(tools.includes(config.server ?? `catalog:${config.catalog}`));
  return null;
}

/** Why Set up would refuse a trigger the install registers, as `triggers.create` says it, or null. What needs a workspace is left to it. */
function setupRefusal({ agent, config, instructions }: TriggerDefinition, agents: AgentDefinition[]): Message | null {
  // The reader keeps no trigger whose agent it didn't keep.
  const its = agents.find((a) => a.name.toLowerCase() === agent.toLowerCase())!;
  return (config.kind === "schedule" ? cronProblem(config.cron, config.timezone) : agentRefusal(config, its)) ?? instructionsProblem(config, instructions);
}

/** Why an install would refuse the plugin's skills chosen all together, as the install sheet has them: they are stored as one package (`chosenSkills`). */
function skillsRefusal(skills: PluginContents["skills"]): Message | null {
  if (skills.length === 0) return null;
  try {
    validatePackage(skills.flatMap((s) => s.files));
    return null;
  } catch (err) {
    if (!(err instanceof PackageError)) throw err;
    return err.say;
  }
}

/** The file the reader took the trigger `name` from: the first, in its order, that reads as one of that name. */
async function triggerFile(root: string, name: string): Promise<string> {
  const folder = `${FOLDER}/triggers`;
  for (const file of (await readdir(join(root, folder))).filter((f) => f.endsWith(".json")).sort()) {
    const read = TriggerDefinition.safeParse(await readJson(root, `${folder}/${file}`));
    if (read.success && read.data.name === name) return `${folder}/${file}`;
  }
  return folder;
}

/**
 * What installing the plugin at `folder` would offer and leave out, a trigger Set up would refuse
 * included, and why its skills can't be installed together (`skillsRefused`), or null when it has no manifest. Throws `PluginError` when an install would refuse the plugin whole, `UnreadableFolder` when something in it can't be read.
 */
export async function checkFolder(folder: string): Promise<{ components: PluginComponents; notImported: Problem[]; skillsRefused: Message | null } | null> {
  const root = await realpath(folder).catch(() => null);
  if (root === null) return null;
  // Before looking for a manifest: one in a folder that can't be read would look missing.
  for (const path of ["", ".claude-plugin"]) if ((await kindAt(root, path)) === "dir") await checkReadable(root, path, true);
  if ((await kindAt(root, MANIFEST.standard)) === "absent" && (await kindAt(root, MANIFEST.claude)) === "absent") return null;
  const { contents } = await readForInstall(root, { name: "", source: { type: "path", path: "." } }, await linksIn(root));
  const notImported: Problem[] = [];
  const triggers: TriggerDefinition[] = [];
  const refused: NotImported[] = [];
  for (const t of contents.definitions.triggers) {
    const reason = setupRefusal(t, contents.definitions.agents);
    if (reason) refused.push({ component: "definition", name: await triggerFile(root, t.name), reason });
    else triggers.push(t);
  }
  for (const note of [...contents.notImported, ...refused]) notImported.push({ ...note, ...(await placeOf(root, contents.layout, note)) });
  const skillsRefused = skillsRefusal(contents.skills);
  const skills = skillsRefused ? [] : contents.skills;
  return { components: componentsOf({ ...contents, skills, definitions: { ...contents.definitions, triggers } }), notImported, skillsRefused };
}
