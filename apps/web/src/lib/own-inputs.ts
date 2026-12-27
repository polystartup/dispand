// The app's own clicks and keys, apart from a page's: `clickedOnly` (`page-calls.ts`) refuses a page's change of Dispand
// while the app's own input is the recent one, as it activates the window too.

/**
 * What activates a window: a press, and a release too, as a touch or a pen activates it when it lifts. And the app's own way
 * back or forward (`popstate`, `pageshow`): a page come back to through history waits for a click in it, as the activation
 * that was left may be another frame's.
 */
const ACTIVATING = ["pointerdown", "pointerup", "mousedown", "mouseup", "touchend", "keydown", "keyup", "click", "popstate", "pageshow"];

let ownInput = 0;
/** The time of the app's own last click or key press (`trackOwnInputs`). */
export const lastOwnInput = () => ownInput;

/**
 * Keeps the time of the app's own last click or key press, from its first render (`__root.tsx`): the click that opens a page,
 * which leaves the window activated, comes before the page does. Returns what stops it.
 */
export function trackOwnInputs(target: Window = window) {
  const mark = () => {
    ownInput = Date.now();
  };
  for (const type of ACTIVATING) target.addEventListener(type, mark, true);
  return () => {
    for (const type of ACTIVATING) target.removeEventListener(type, mark, true);
  };
}
