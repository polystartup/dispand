import type { MergeView } from "./MergeCard.tsx";
import type { PublishView } from "./PublishCard.tsx";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const only = (o: Obj, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));
// GitHub names a repository whatever its case; the server keys it in lower case.
const sameRepo = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

type Layer = Exclude<PublishView, { stack: unknown } | { gone: true }>;

function layerShown(call: Obj, layer: Layer): boolean {
  if (!only(call, ["branch", "staged", "pull_request"]) || call.branch !== layer.branch) return false;
  // `staged` names the staged row the card was read from (`git/card.ts`): its commits and files are what the card lists.
  const pr = call.pull_request;
  if (pr === undefined) return layer.pullRequest === null;
  if (!isObj(pr) || !layer.pullRequest || !only(pr, ["base", "title", "body", "draft"])) return false;
  const shown = layer.pullRequest;
  return (pr.base === undefined || pr.base === shown.base) && pr.title === shown.title && (pr.body ?? "") === shown.body && (pr.draft ?? false) === shown.draft;
}

/**
 * Whether the card's own summary shows every value of the call: then the call itself can fold away, a click from view.
 * Any value the summary doesn't show (an unknown key, a value that differs) keeps the call open.
 */
export function callShown(input: unknown, publish: PublishView | null, merge: MergeView | null): boolean {
  if (!isObj(input)) return false;
  if (merge)
    return (
      only(input, ["repository", "pull_request", "head", "base"]) &&
      sameRepo(input.repository, merge.repository) &&
      input.pull_request === merge.pullRequest &&
      input.head === merge.head &&
      input.base === merge.base
    );
  if (!publish || "gone" in publish) return false;
  const layers = "stack" in publish ? publish.stack : [publish];
  const calls =
    "stack" in publish
      ? input.stack
      : [{ branch: input.branch, staged: input.staged, ...(input.pull_request === undefined ? {} : { pull_request: input.pull_request }) }];
  const top = "stack" in publish ? ["repository", "stack"] : ["repository", "branch", "staged", "pull_request"];
  return (
    only(input, top) &&
    layers.every((l) => sameRepo(input.repository, l.repository)) &&
    Array.isArray(calls) &&
    calls.length === layers.length &&
    calls.every((c, i) => isObj(c) && layerShown(c, layers[i]!))
  );
}
