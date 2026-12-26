/** A plugin's element reads under its plugin's name: `law-firm/Drafting`. */
export const qualifiedName = (plugin: string | null, name: string): string => (plugin === null ? name : `${plugin}/${name}`);

/** A tool's action as a session's trace line reads: `law-firm/Browser take_screenshot`. */
export const actionLabel = (plugin: string | null, tool: string, action: string): string => `${qualifiedName(plugin, tool)} ${action}`;

/** A marketplace as the owner types it: a Git URL, or GitHub's `owner/repo`. The page fills its form with the same. */
export function marketplaceUrl(input: string): string {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input) ? `https://github.com/${input.replace(/\.git$/, "")}.git` : input;
}

/** A name among the workspace's own (`own`, lower case): `name`, else `<name> (<plugin>)`, then with 2, 3… after it, cut so the whole fits a name. */
export function freeName(own: Set<string>, name: string, plugin: string): string {
  let free = name;
  for (let n = 1; own.has(free.toLowerCase()); n++) {
    const suffix = ` (${plugin})${n > 1 ? ` ${n}` : ""}`.slice(-60);
    free = `${name.slice(0, 100 - suffix.length)}${suffix}`;
  }
  own.add(free.toLowerCase());
  return free;
}
