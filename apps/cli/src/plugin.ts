// `npx dispand plugin check <folder>`: what Dispand would import from a plugin folder on this computer.
// `npx dispand plugin new <name>`: a folder to start a plugin from, copied from the example.
// Both (`plugin/check.ts`, `plugin/new.ts`) are in one bundle next to this one, loaded only here.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Run } from "./io.ts";

/** Exit status 0 when done and all of the folder would be imported, 1 when not all would be, 2 when misused or `new` refuses the name. */
export const run: Run = async (args, io) => {
  const [command, target, ...more] = args;
  if ((command !== "check" && command !== "new") || !target || target.startsWith("-") || more.length > 0) {
    io.say("Usage: npx dispand plugin check <folder> | plugin new <name>");
    process.exitCode = 2;
    return;
  }
  const load = async () => (await import(new URL("./plugin/check.mjs", import.meta.url).href)) as typeof import("./plugin/check.ts");
  if (command === "new") {
    const { create } = await load();
    const { ok, text } = create(target, fileURLToPath(new URL("./plugin/law-firm", import.meta.url)));
    io.say(text);
    if (!ok) process.exitCode = 2;
    return;
  }
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  io.say(`Checked against Dispand ${version}.`);
  const { check } = await load();
  const { ok, text } = await check(target);
  io.say(text);
  if (!ok) process.exitCode = 1;
};
