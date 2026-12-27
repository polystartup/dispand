import { clicked, powerOf, reads } from "@dispand/domain/pages/powers";

/** A call a page's code makes: `genframe.callTool(name, args)`. */
export type PageCall = { name: string; arguments?: Record<string, unknown> };

/** The most calls one open page makes in a minute: a page that asks in a loop waits, and the workspace's other people don't. */
export const CALLS_A_MINUTE = 60;

/** `run` for one open page, refused past `CALLS_A_MINUTE` with `refusal`, which its reader is told too (`onRefused`). */
export function limitedCalls(run: (call: PageCall) => Promise<unknown>, refusal: string, onRefused: (refused: boolean) => void) {
  let made: number[] = [];
  return async (call: PageCall): Promise<unknown> => {
    const now = Date.now();
    made = made.filter((at) => at > now - 60_000);
    onRefused(made.length >= CALLS_A_MINUTE);
    if (made.length >= CALLS_A_MINUTE) throw new Error(refusal);
    made.push(now);
    // As JSON: what the examples hold, a date as its text included.
    return JSON.parse(JSON.stringify((await run(call)) ?? null));
  };
}

/**
 * The answers a page gets before anyone approved it, from the examples in its own code and never from
 * the workspace: `<script type="application/json" id="examples">`, by call, then by the id the call
 * names (`tableId`, else `id`, else "all"). A change with no example goes through, changes nothing and
 * answers an id, as the real one does, so the page can be tried without one for each.
 */
export function exampleCalls(code: string) {
  const text = new DOMParser().parseFromString(code, "text/html").getElementById("examples")?.textContent;
  return async (call: PageCall): Promise<unknown> => {
    const examples = JSON.parse(text ?? "{}") as Record<string, Record<string, unknown> | undefined>;
    const { tableId, id } = (call.arguments ?? {}) as { tableId?: string; id?: string };
    const key = tableId ?? id ?? "all";
    const example = examples[call.name]?.[key];
    const power = powerOf(call.name);
    if (!power) throw new Error(`A page has no call named ${call.name}`);
    if (example === undefined && !reads(power)) return call.name === "rows_delete" ? {} : { id: id ?? "example" };
    if (example === undefined) throw new Error(`The examples hold no ${call.name} for ${key}`);
    return example;
  };
}

/** How long one click on a page lets its changes of Dispand itself through, about as long as the browser's activation lasts. */
export const CLICK_WINDOW = 5_000;
/** The most such changes in that time. */
export const CLICK_CHANGES = 10;

/**
 * Lets a call of a `clicked` power through only on its person's click or key press in the page, and refuses it with `refusal`
 * otherwise. A click in the frame activates the app's window too (`active`), whatever the frame's origin, and a script can make
 * none; the app's own clicks and keys activate it as well, and the frame's never reach the app's document, so a call while the
 * app's own input (`ownInput`, its time) is the recent one is refused. Up to `CLICK_CHANGES` in `CLICK_WINDOW`.
 */
export function clickedOnly(active: () => boolean, ownInput: () => number, refusal: string) {
  let made: number[] = [];
  return (call: PageCall) => {
    const power = powerOf(call.name);
    if (!power || !clicked(power)) return;
    const now = Date.now();
    made = made.filter((at) => at > now - CLICK_WINDOW);
    if (!active() || now - ownInput() < CLICK_WINDOW || made.length >= CLICK_CHANGES) throw new Error(refusal);
    made.push(now);
  };
}

/** The time of the app's own last click or key press, kept from now until `stop`. */
export function ownInputs(target: Window = window) {
  let at = 0;
  const mark = () => {
    at = Date.now();
  };
  for (const type of ["pointerdown", "keydown"]) target.addEventListener(type, mark, true);
  return {
    at: () => at,
    stop: () => {
      for (const type of ["pointerdown", "keydown"]) target.removeEventListener(type, mark, true);
    },
  };
}
