import { powerOf, reads } from "@dispand/domain/pages/powers";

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
