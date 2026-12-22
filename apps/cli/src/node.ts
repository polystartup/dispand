// The Node.js the CLI runs on. `package.json`'s `engines` only makes npx warn, so `bin.ts` checks it
// before the rest loads, and each command's list shows it.
import { command, type Result } from "./check.ts";

export const MIN_NODE = 26;

/** How to get Node.js MIN_NODE here: the version manager this shell uses, else the system's own way. */
export function updateNode(platform: string, env: Record<string, string | undefined>): string {
  if (env.NVM_DIR) return `nvm install ${MIN_NODE}`;
  // nvm for Windows, which needs `use` too; `;` chains commands in PowerShell.
  if (env.NVM_HOME) return "nvm install lts; nvm use lts";
  // `fnm install` alone doesn't switch the shell to it; one command, so it runs in PowerShell too.
  if (env.FNM_DIR || env.FNM_MULTISHELL_PATH) return `fnm use --install-if-missing ${MIN_NODE}`;
  if (env.VOLTA_HOME) return `volta install node@${MIN_NODE}`;
  if (env.MISE_SHELL) return `mise use -g node@${MIN_NODE}`;
  if (platform === "win32") return "winget install OpenJS.NodeJS";
  if (platform === "darwin") return "brew install node, or the installer from https://nodejs.org/en/download";
  return "https://nodejs.org/en/download";
}

export function nodeCheck(version: string, platform: string, env: Record<string, string | undefined>): Result {
  if (Number(version.split(".")[0]) >= MIN_NODE) return { status: "ok", found: `Node.js ${version}` };
  return {
    status: "problem",
    found: `Node.js ${version}: Dispand needs Node.js ${MIN_NODE} or later.`,
    fix: `Update Node.js: ${command(updateNode(platform, env))}`,
  };
}
