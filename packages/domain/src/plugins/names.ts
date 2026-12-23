/** A plugin's element reads under its plugin's name: `law-firm/Drafting`. */
export const qualifiedName = (plugin: string | null, name: string): string => (plugin === null ? name : `${plugin}/${name}`);

/** A tool's action as a session's trace line reads: `law-firm/Browser take_screenshot`. */
export const actionLabel = (plugin: string | null, tool: string, action: string): string => `${qualifiedName(plugin, tool)} ${action}`;

/** A marketplace as the owner types it: a Git URL, or GitHub's `owner/repo`. The page fills its form with the same. */
export function marketplaceUrl(input: string): string {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input) ? `https://github.com/${input.replace(/\.git$/, "")}.git` : input;
}
