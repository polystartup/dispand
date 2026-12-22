// `npx dispand`'s first file, built for any Node (`build.ts`): on a Node too old for the rest, it says so
// and how to update, before loading anything that Node couldn't parse.
import { format, stopped } from "./check.ts";
import { nodeCheck } from "./node.ts";

const node = nodeCheck(process.versions.node, process.platform, process.env);
if (node.status === "problem") {
  console.log(`Checking what Dispand needs:\n${format(node, Math.min(process.stdout.columns || 80, 80))}`);
  console.error(stopped(1));
  process.exitCode = 1;
} else {
  // The rest, bundled apart (`build.ts`); named by a variable so this file's own build and typecheck leave it alone.
  const main = "./main.mjs";
  void import(main);
}
