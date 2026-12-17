const KEY = "dispand-build-reloads";
/** How many reloaded-for ids a tab remembers: a deploy changes the id once, so only a rollout flapping between servers needs more than one. */
const KEPT = 5;
/**
 * Text fields a person types in; not the checkboxes, buttons and the like, whose value is never typed,
 * nor the hidden field the chat's composer measures its height with, which holds an "x" for the tab's life.
 */
const TYPED = "textarea:not([tabindex='-1']), input:not([type]), input[type=text], input[type=search], input[type=email], input[type=url], input[type=tel]";

const hasUnsentText = () => [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(TYPED)].some((field) => field.value.trim());

/**
 * A tab that stays open across a deploy calls procedures whose inputs changed, which fails before any
 * file goes missing (`chunk-reload.ts` handles that one). The server says which build it is (`dispand-build`
 * on every API response, and in the page's context, read again on each navigation); the page knows
 * the build it was served by. Once they differ the tab is behind, and it reloads at the next safe
 * moment (`atSafeMoment`: a navigation, or the tab coming back into view), never while text is typed in
 * it, since nothing keeps a draft. It reloads at most once per server build id: a deploy under way can
 * answer with two ids in turn. Where it won't reload (text typed, an id it already reloaded for, no
 * storage to remember that in) it shows a notice instead, with a button to reload.
 */
export function createBuildWatch(reload: () => void = () => location.reload()) {
  let own: string | null = null;
  let newer: string | null = null;
  let noticed = false;
  const listeners = new Set<() => void>();

  /** True the first time it is asked for an id, and remembers it; false for one it already reloaded for, or without storage. */
  const firstTime = (id: string) => {
    try {
      const ids = JSON.parse(sessionStorage.getItem(KEY) ?? "[]") as string[];
      if (ids.includes(id)) return false;
      sessionStorage.setItem(KEY, JSON.stringify([...ids, id].slice(-KEPT)));
      return true;
    } catch {
      return false;
    }
  };

  /** Reloads if the tab is behind and nothing is typed in it, else shows the notice. */
  const atSafeMoment = () => {
    if (!newer) return;
    if (hasUnsentText() || !firstTime(newer)) {
      noticed = true;
      for (const listener of listeners) listener();
      return;
    }
    reload();
  };

  return {
    atSafeMoment,
    /** The build that served this page: the first one named stays. */
    own(id: string) {
      own ??= id;
    },
    /** A build id the server answered with: none (a proxy's error, a server that sends none) says nothing, and neither does the page's own. */
    seen(id: string | null | undefined) {
      if (id && own && id !== own) newer = id;
    },
    /** Reloads when the tab comes back into view. Returns its removal. */
    listen() {
      const onVisible = () => document.visibilityState === "visible" && atSafeMoment();
      document.addEventListener("visibilitychange", onVisible);
      return () => document.removeEventListener("visibilitychange", onVisible);
    },
    /** For `useSyncExternalStore`: whether the notice shows. */
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    noticed: () => noticed,
  };
}

export const buildWatch = createBuildWatch();
