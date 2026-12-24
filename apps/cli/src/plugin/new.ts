// What `npx dispand plugin new` writes: the example plugin, under its new name.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PluginName } from "@dispand/domain/plugins/check";

const GUIDE = "https://github.com/polystartup/dispand/blob/main/docs/user/tools/write-a-plugin.md";

/** Copies the plugin at `example` to `./<name>`, named `name`; not `ok`, with nothing written, when the name is wrong or taken. */
export function create(name: string, example: string): { ok: boolean; text: string } {
  if (!PluginName.safeParse(name).success) {
    return {
      ok: false,
      text: `${name} isn't a plugin name: use 1 to 64 lowercase letters, digits, dots and dashes, starting and ending with a letter or a digit, never two dots or two dashes in a row.`,
    };
  }
  try {
    // Fails on anything of that name, a broken link included.
    mkdirSync(name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return { ok: false, text: `${name} already exists: choose another name or remove it.` };
  }
  cpSync(example, name, { recursive: true });
  const manifest = join(name, "plugin.json");
  writeFileSync(manifest, `${JSON.stringify({ ...(JSON.parse(readFileSync(manifest, "utf8")) as object), name }, null, 2)}\n`);
  return { ok: true, text: `Made ${name}/ from the law-firm example.\nNext: edit it, then run npx dispand plugin check ./${name}\nGuide: ${GUIDE}` };
}
