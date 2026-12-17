const KEY = "dispand-chunk-reload";
const WINDOW_MS = 60_000;
const LEAVING_MS = 5_000;

// Firefox and Safari stop a page's loads as soon as a navigation away starts, while the page still runs: a
// module import cut short there fails like a missing file, and reloading for it would cancel the navigation.
let leftAt = Number.NEGATIVE_INFINITY;
if (typeof window !== "undefined") window.addEventListener("beforeunload", () => (leftAt = Date.now()));
const leaving = () => Date.now() - leftAt < LEAVING_MS;

/**
 * Rejects with a failed import's error, a few seconds late when the page is being left: it is gone by then, or
 * the navigation never left it (a download, a cancelled prompt) and the failure goes on to reload it.
 */
export async function failUnlessLeaving(error: unknown): Promise<never> {
  if (leaving()) await new Promise((resolve) => setTimeout(resolve, leftAt + LEAVING_MS - Date.now()));
  throw error;
}

/** Reloads the page, once a minute at most: a file that is really gone would reload it forever. Whether it does. */
export function reloadOncePerMinute(): boolean {
  if (leaving()) return false;
  try {
    if (Date.now() - Number(sessionStorage.getItem(KEY)) < WINDOW_MS) return false;
    sessionStorage.setItem(KEY, String(Date.now()));
  } catch {
    return false; // No storage to remember it in: never loop.
  }
  location.reload();
  return true;
}

/**
 * Loads a part of the page no route brings (`React.lazy`). The router reloads the page for a route's file a deploy
 * removed, not for this one: it does, and stays loading meanwhile.
 */
export const loadPart = <M>(importer: () => Promise<M>): Promise<M> =>
  importer()
    .catch(failUnlessLeaving)
    .catch((error: unknown) => {
      if (reloadOncePerMinute()) return new Promise<never>(() => {});
      throw error;
    });

/**
 * A tab that stays open across a deploy asks for files the new build no longer has. The router
 * reloads the page when a route's script is gone, but not when its stylesheet is, which Vite loads
 * first and reports as `vite:preloadError`: the page reloads then too (`reloadOncePerMinute`).
 * Otherwise the error goes on to the route's error boundary. Returns the listener's removal.
 */
export function reloadOnStyleError(): () => void {
  const onError = (event: Event) => {
    if (!(event as Event & { payload?: Error }).payload?.message.startsWith("Unable to preload CSS")) return;
    if (reloadOncePerMinute()) event.preventDefault();
  };
  window.addEventListener("vite:preloadError", onError);
  return () => window.removeEventListener("vite:preloadError", onError);
}
