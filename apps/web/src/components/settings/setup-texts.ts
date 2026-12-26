import type { api } from "../../lib/api.ts";

export type SetupExport = Awaited<ReturnType<typeof api.plugins.exportSetup>>;
type Draft = SetupExport["draft"];

/** One text of the draft: its path there, the item it is of, a path a person reads, and whether it is an id the app made. */
export type SetupText = { path: string; of: string; label: string; text: string; id: boolean };

/** What names an item, or one of the values Dispand offers: the ticked items already say the first, and no one writes the second. */
const NAMES = new Set(["agent", "agentId", "table", "tableId", "tables", "tools", "toolId", "server", "catalog", "references", "wroteIn", "powers"]);
const CHOSEN = new Set([
  ...["type", "kind", "op", "operations", "transport", "placement", "concurrency", "branch"],
  ...["consultMode", "escalateMode", "harness", "bundles", "selfLearning"],
]);
const IDS = new Set(["id", "key", "from", "to", "nodeId", "loopId"]);
/** Levels of the draft that say nothing to a person. */
const PLAIN = new Set(["def", "steps", "field"]);

const nameOf = (value: unknown): string | undefined => {
  const { name, title, label, param } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  return [name, title, label, param].find((n): n is string => typeof n === "string" && n !== "");
};

/**
 * Every text of the draft but the names of its items and the values Dispand offers: what a person reads before they hand the
 * file on. It walks the draft, as the server does to flag what looks like a key, so a new field shows without being added here;
 * a flagged text always shows, whatever it is. `word`: what a key of the draft is called.
 */
export function textsOf(draft: Draft, flagged: ReadonlySet<string>, word: (key: string) => string): SetupText[] {
  const walk = (value: unknown, path: string[], crumbs: string[], parent: unknown): SetupText[] => {
    // A poll's arguments are a person's own, under names of the tool's.
    const own = path[2] === "config" && path[3] === "arguments";
    // A number, a yes or no, or null among them goes out too, as JSON.
    if (own && path.length > 4 && (value === null || (typeof value !== "object" && typeof value !== "string")))
      return walk(JSON.stringify(value), path, crumbs, parent);
    if (typeof value === "string") {
      const at = path.join(".");
      const key = path.findLast((k) => !/^\d+$/.test(k))!;
      const itemName = path.length === 3 && (key === "name" || key === "title");
      const step = key === "action" && (parent as { type?: unknown }).type === "data";
      const left = at === "business" || itemName || step || NAMES.has(key) || path.includes("powers") || CHOSEN.has(key);
      if (value === "" || (left && !own && !flagged.has(at))) return [];
      return [
        {
          path: at,
          of: path.slice(0, path[0] === "notes" ? 1 : 2).join("."),
          label: crumbs.join(" › "),
          text: value,
          id: IDS.has(key) && !own && !flagged.has(at),
        },
      ];
    }
    if (typeof value !== "object" || value === null) return [];
    return Object.entries(value).flatMap(([key, inner]) => {
      let crumb = [word(key)];
      if (Array.isArray(value)) crumb = [nameOf(inner) ?? String(Number(key) + 1)];
      else if (own) crumb = [key];
      // A trigger's settings go by what starts it.
      else if (key === "config") crumb = [word(String((inner as { kind?: unknown }).kind))];
      else if (PLAIN.has(key) && typeof inner === "object") crumb = [];
      return walk(inner, [...path, key], [...crumbs, ...crumb], value);
    });
  };
  return Object.entries(draft).flatMap(([key, value]) => walk(value, [key], key === "notes" || key === "business" ? [word(key)] : [], draft));
}
