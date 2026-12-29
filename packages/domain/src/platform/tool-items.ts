// The agents and triggers a Job's call names, in its input or its answer, nested anywhere: as the call is told, so a
// tool that adds one (a field, an item of a proposal, a list) needs nothing here (`access/limit-writes.ts` `limitUsed`).

/** Longer than any id: a string past it is text, never one. */
const ID_MAX = 100;

/** Every distinct string of `values` short enough to be an id, object keys aside. */
export function idsIn(...values: unknown[]): string[] {
  const found = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      if (value.length <= ID_MAX) found.add(value);
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  values.forEach(walk);
  return [...found];
}
