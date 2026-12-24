// `npx dispand plugin check <folder>`: what Dispand would import from a plugin folder on this computer.
// The check (`plugin/check.ts`) is a bundle of its own next to this one, loaded only here.
import { readFileSync } from "node:fs";
import type { Run } from "./io.ts";

/** `npx dispand plugin check <folder>`: exit status 0 when all of it would be imported, 1 when not, 2 when misused. */
export const run: Run = async (args, io) => {
  const [command, folder, ...more] = args;
  if (command !== "check" || !folder || folder.startsWith("-") || more.length > 0) {
    io.say("Usage: npx dispand plugin check <folder>");
    process.exitCode = 2;
    return;
  }
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  io.say(`Checked against Dispand ${version}.`);
  const { check } = (await import(new URL("./plugin/check.mjs", import.meta.url).href)) as typeof import("./plugin/check.ts");
  const { ok, text } = await check(folder);
  io.say(text);
  if (!ok) process.exitCode = 1;
};
