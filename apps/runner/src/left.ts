import { join } from "node:path";
import { CodexCopies } from "./codex/standalone.ts";
import { ownStateDir } from "./config.ts";
import { sweepNativePlugins } from "./sandbox/native-plugins.ts";
import { clearSessions } from "./skills.ts";

/**
 * Removes the files of sessions a crash left behind in this runner's own folder (`ownStateDir`), none running yet, and
 * what a runner from before each had its own left in the one they share. That folder, and where this run's copies of Codex go.
 */
export async function clearLeft(shared: string, configDir: string): Promise<{ ownState: string; codexCopies: CodexCopies }> {
  const ownState = ownStateDir(shared, configDir);
  const failed = (what: string) => (err: unknown) => console.error(`dispand-runner: can't clear old ${what}:`, (err as Error).message);
  const copies = (state: string) => new CodexCopies(join(state, "codex"));
  for (const state of [shared, ownState]) {
    await clearSessions(state).catch(failed("skill files"));
    await copies(state).clear().catch(failed("copies of Codex"));
    await sweepNativePlugins(state).catch(failed("native plugin files"));
  }
  return { ownState, codexCopies: copies(ownState) };
}
