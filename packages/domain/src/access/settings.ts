// What an item's setting says, with no list read, for a row already in hand, here and in the web app. Each says what it asks, so
// that no door compares a setting by hand (`direct-comparisons.test.ts`): Custom is restricted to all of them, whatever its list says.

/** Open to everyone in the workspace by its setting: Workspace. */
export const openToAll = (item: { access: string }): boolean => item.access === "workspace";
/** Not open to everyone by its setting: Private or Custom. */
export const isRestricted = (item: { access: string }): boolean => !openToAll(item);
/** Its owner's alone: Private. */
export const ownersAlone = (item: { access: string }): boolean => item.access === "private";
/** Its owner's and its list's: Custom. */
export const byList = (item: { access: string }): boolean => item.access === "custom";
/** Whether a change leaves an item's private period: Private, it becomes another's to open too, Workspace or Custom. */
export const opensFrom = (from: string, to: string): boolean => ownersAlone({ access: from }) && !ownersAlone({ access: to });

/** The kinds a Read-only person may view, at most: they use no agent, trigger, runner or harness (tables keep their own check). */
export const READ_ONLY_VIEWS: readonly string[] = ["page"];
