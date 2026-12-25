// The check of `npx dispand plugin check` (and `plugin new`, in `new.ts`), bundled on its own (`dist/plugin/check.mjs`, see `build.ts`) and
// loaded only by that command: the server's own reader of a plugin and its messages, no server.
import { basename, resolve } from "node:path";
import { SayError, sentence } from "@dispand/domain/messages/index.ts";
import { checkFolder, UnreadableFolder } from "@dispand/domain/plugins/check";

export { create } from "./new.ts";

/** What an install would make of the plugin at `folder`, in words; `ok` when it leaves nothing out. */
export async function check(folder: string): Promise<{ ok: boolean; text: string }> {
  const name = basename(resolve(folder));
  let read: Awaited<ReturnType<typeof checkFolder>>;
  try {
    read = await checkFolder(folder);
  } catch (err) {
    if (err instanceof UnreadableFolder) return { ok: false, text: err.message };
    if (!(err instanceof SayError)) throw err;
    return { ok: false, text: `${name} can't be installed: ${err.message}` };
  }
  if (!read) return { ok: false, text: `${folder} has no plugin.json or .claude-plugin/plugin.json: it isn't a plugin folder.` };
  const { components, notImported, skillsRefused } = read;
  const names = (items: { name: string }[]) => items.map((i) => i.name);
  const kinds: [kind: string, names: string[]][] = [
    ["table", components.definitions?.primitives ?? []],
    ["agent", [...names(components.agents), ...(components.definitions?.agents ?? [])]],
    ["trigger", components.definitions?.triggers ?? []],
    ["skill", names(components.skills)],
    ["MCP server", names(components.mcpServers)],
  ];
  const made = kinds.filter(([, of]) => of.length > 0).map(([kind, of]) => `  ${of.length} ${kind}${of.length === 1 ? "" : "s"}: ${of.join(", ")}`);
  const lines = [`${name}: Set up would make${made.length ? "" : " nothing."}`, ...made];
  if (notImported.length === 0 && !skillsRefused) return { ok: true, text: [...lines, "Everything would be imported."].join("\n") };
  // Past the reader's limit, a note counts the rest: it is no file, and the files it stands for aren't known.
  const listed = notImported.filter((n) => n.reason.key !== "notImported.more");
  const more = notImported.reduce((sum, n) => sum + (n.reason.key === "notImported.more" ? Number(n.reason.values?.count) : 0), 0);
  const files = new Set(listed.map((n) => n.file)).size;
  const atLeast = more > 0 ? "At least " : "";
  return {
    ok: false,
    text: [
      ...lines,
      "Not imported:",
      ...listed.map((n) => `  ${n.file}: ${n.what === undefined ? "" : `${n.what}: `}${sentence(n.reason)}`),
      ...(skillsRefused ? [`  skills: Too large all together. ${sentence(skillsRefused)}`] : []),
      ...(more > 0 ? [`  and ${more} more problem${more === 1 ? "" : "s"}, not listed`] : []),
      ...(files === 0
        ? []
        : files === 1
          ? [`${atLeast}1 file wouldn't be imported. Fix it and run the check again.`]
          : [`${atLeast}${files} files wouldn't be imported. Fix them and run the check again.`]),
      ...(skillsRefused ? ["The skills can't be installed together. Make them smaller or remove some, and run the check again."] : []),
    ].join("\n"),
  };
}
