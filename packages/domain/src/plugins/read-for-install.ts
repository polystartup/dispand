import { join } from "node:path";
import { say } from "../messages/index.ts";
import { MAX_RUNNER_FILES, Notes, readRunnerFiles, withBudget } from "./fs.ts";
import { leavingOut } from "./left-out.ts";
import type { MarketplaceEntry } from "./marketplace.ts";
import { type PluginContents, readPlugin } from "./read-plugin.ts";

/**
 * What an install keeps of a plugin: `readPlugin`'s contents, and the files its stdio servers run
 * on a runner. The server's read of a checkout and `checkFolder`'s of a local folder are this one.
 * `links`, the plugin's own, are read as absent, as in a checkout, whether or not they are still there.
 */
export function readForInstall(
  root: string,
  entry: MarketplaceEntry,
  links: string[],
): Promise<{ contents: PluginContents; files: { path: string; content: Uint8Array }[] | null | undefined }> {
  return leavingOut(
    links.map((link) => join(root, link)),
    async () => {
      const contents = await readPlugin(root, entry, links);
      // A standard plugin's stdio servers run its own files on a runner: Dispand keeps them to send.
      const stdio = contents.layout === "standard" ? contents.mcpServers.filter((s) => s.type === "stdio") : [];
      const notes = new Notes();
      const files = stdio.length ? await withBudget(() => readRunnerFiles(root, notes)) : undefined;
      // Too large for a runner: the plugin installs all the same, keeping none (adding such a server is refused, `noFiles`).
      if (files === null)
        for (const s of stdio) notes.push({ component: "mcp-server", name: s.name, reason: say("notImported.runnerTooLarge", { max: MAX_RUNNER_FILES }) });
      return { contents: { ...contents, notImported: [...contents.notImported, ...notes.list()] }, files };
    },
  );
}
