import { z } from "zod";
import { EFFORTS } from "../harnesses/model.ts";
import { CATALOG, classOf, MODEL_CLASSES } from "./catalog.ts";
import { widensWhenAbsent } from "../platform/strict-input.ts";

// An agent's "Match tags" model rule, and which connections it matches for one requester. Pure: the caller reads
// the facts (harnesses, the requester's enrollments, free slots, budget holds) at use and passes them in.

const PROVIDERS = ["anthropic", "openai"] as const;
/** Who pays: the requester's own enrolled subscription (`user`), or a metered model key of the workspace (`workspace`). */
const BILLINGS = ["user", "workspace"] as const;
type Billing = (typeof BILLINGS)[number];

/**
 * The stored rule. OR inside a group, AND across groups, an empty group puts no constraint; a rule with every group
 * empty is refused. Versioned: a version this server doesn't know fails to parse, so it matches nothing.
 */
export const ModelRule = z
  .object({
    v: z.literal(1),
    class: widensWhenAbsent(z.array(z.enum(MODEL_CLASSES)).max(MODEL_CLASSES.length).default([])),
    provider: widensWhenAbsent(z.array(z.enum(PROVIDERS)).max(PROVIDERS.length).default([])),
    billing: widensWhenAbsent(z.array(z.enum(BILLINGS)).max(BILLINGS.length).default([])),
    /** Harness ids: a rename keeps the tag. */
    harness: widensWhenAbsent(z.array(z.string().min(1).max(100)).max(100).default([])),
    effort: z.enum(EFFORTS).nullable().default(null),
  })
  .refine((r) => r.class.length + r.provider.length + r.billing.length + r.harness.length > 0, { error: "empty" });
export type ModelRule = z.infer<typeof ModelRule>;

/** A workspace harness as the match needs it, read at use. */
export type HarnessFacts = {
  id: string;
  name: string;
  kind: "claude-code" | "codex" | "anthropic" | "openai" | "openai-compatible";
  /** Its runner as read with the rest (none for a cloud harness): a harness moved since is no longer what was matched (`availableNow`). Absent: not asked. */
  runnerId?: string | null;
  /** A CLI in `bypassPermissions` mode: it skips approvals, so only a rule naming it matches it. */
  bypass: boolean;
  /** Its default model; null: the CLI's own. */
  model: string | null;
  /** A CLI's runner is connected (always true for a cloud harness). */
  online: boolean;
  /** It has a free slot now. */
  free: boolean;
  /** A metered key serves it: a cloud harness's key, or its runner's model key for its provider. An OpenAI-compatible endpoint is the workspace's, with a key or none. */
  key: boolean;
  /** Who pays for its key (`payerOf`): its owner's own Private model key is theirs, as their subscription is. Absent: the workspace. */
  keyPayer?: Billing;
  /** A budget holds this Job's metered work now: never on a model its endpoint doesn't charge for (`freeModels`). */
  held: boolean;
  /** The models its endpoint charges nothing for; absent: none. */
  freeModels?: readonly string[];
  /** Its runner's own login is at the manager's limit on it, for this work nobody waits for. */
  loginHeld: boolean;
  /** The requester's live enrollment on this CLI's runner: `ok`, `signIn` when it must be signed in again, or `planLimit` when their own limit on it holds; null: none. */
  enrollment: "ok" | "signIn" | "planLimit" | null;
};

export type Candidate = {
  harnessId: string;
  /** Null: the harness's own default, unnamed. */
  model: string | null;
  billing: Billing;
  /** Why it can't take the work now; absent: available. */
  blocked?: "busy" | "offline" | "signIn" | "planLimit" | "budget";
};

const providerOf = (kind: HarnessFacts["kind"]) =>
  kind === "claude-code" || kind === "anthropic" ? "anthropic" : kind === "codex" || kind === "openai" ? "openai" : null;

const cli = (kind: HarnessFacts["kind"]) => kind === "claude-code" || kind === "codex";

/** Who may pay for work on a harness of its kind: a CLI the requester's subscription or a key, any other its key's payer (`payerOf`). */
const mayBill = (h: Pick<HarnessFacts, "kind" | "keyPayer">): Billing[] => (cli(h.kind) ? ["user", "workspace"] : [h.keyPayer ?? "workspace"]);

/** Who pays for work on it now, which is its billing: the requester's subscription on a CLI they enrolled; its key, paid by whoever `payerOf` says. */
const billingsOf = (h: HarnessFacts): Billing[] => [
  ...new Set<Billing>([...(cli(h.kind) && h.enrollment ? ["user" as const] : []), ...(h.key || !providerOf(h.kind) ? [h.keyPayer ?? "workspace"] : [])]),
];

/** The models a harness may run: its default, then its provider's in the catalog's order. */
const modelsOf = (h: Pick<HarnessFacts, "kind" | "model">) => {
  const provider = providerOf(h.kind);
  return [h.model, ...(provider ? CATALOG.entries.filter((e) => e.provider === provider).map((e) => e.model) : [])].filter((m, i, all) => all.indexOf(m) === i);
};

/**
 * Whether `rule` could ever match this harness, whatever is free, signed in or paid for now: named, of a provider and a
 * class it allows, and, for an endpoint with no provider or a harness that skips approvals, named.
 */
export function mayMatch(rule: ModelRule, h: Pick<HarnessFacts, "id" | "kind" | "bypass" | "model" | "keyPayer">): boolean {
  const provider = providerOf(h.kind);
  const named = rule.harness.includes(h.id);
  if (rule.harness.length && !named) return false;
  // An OpenAI-compatible endpoint has no provider and no class, and a harness that skips approvals is chosen on
  // purpose: only naming them matches them.
  if ((!provider || h.bypass) && !named) return false;
  if (rule.provider.length && (!provider || !rule.provider.includes(provider))) return false;
  // Who pays is its billing: a subscription is a CLI's, an own key its owner's, any other key the workspace's.
  if (rule.billing.length && !mayBill(h).some((b) => rule.billing.includes(b))) return false;
  // An OpenAI-compatible endpoint takes no effort level: a rule that names one never runs there.
  if (rule.effort && h.kind === "openai-compatible") return false;
  // Only a provider's own models have a class: an endpoint's model id that happens to match one doesn't.
  return !rule.class.length || (!!provider && modelsOf(h).some((m) => rule.class.includes(classOf(m ?? "") as never)));
}

/**
 * Every connection `rule` matches, in the order it prefers them: the requester's subscriptions, then their own
 * Private keys, then workspace keys; then the harness's default model, then the catalog's order (class, then its order in it); then harness name.
 * The first one without `blocked` is the one to take.
 */
export function matches(rule: ModelRule, harnesses: readonly HarnessFacts[]): Candidate[] {
  const ranked: { c: Candidate; rank: [number, number, number, string] }[] = [];
  for (const h of harnesses) {
    if (!mayMatch(rule, h)) continue;
    const provider = providerOf(h.kind);
    const models = modelsOf(h);
    const billings = billingsOf(h);
    for (const model of models) {
      // Only a provider's own models have a class: an endpoint's model id that happens to match one doesn't.
      if (rule.class.length && (!provider || !rule.class.includes(classOf(model ?? "") as never))) continue;
      for (const billing of billings) {
        if (rule.billing.length && !rule.billing.includes(billing)) continue;
        // The sign-in before the runner: once connected, it still couldn't take the work.
        const blocked =
          billing === "workspace" && h.held && !h.freeModels?.includes(model ?? h.model ?? "")
            ? "budget"
            : billing === "workspace" && h.loginHeld
              ? "planLimit"
              : billing === "user" && (h.enrollment === "signIn" || h.enrollment === "planLimit")
                ? h.enrollment
                : !h.online
                  ? "offline"
                  : !h.free
                    ? "busy"
                    : undefined;
        const at = CATALOG.entries.findIndex((e) => e.model === model);
        ranked.push({
          c: { harnessId: h.id, model, billing, ...(blocked ? { blocked } : {}) },
          // A subscription the requester enrolled costs them nothing more: it goes before their own paid key.
          rank: [billing === "workspace" ? 2 : cli(h.kind) && h.enrollment ? 0 : 1, model === h.model ? 0 : 1, at < 0 ? CATALOG.entries.length : at, h.name],
        });
      }
    }
  }
  const order = (a: (typeof ranked)[number], b: (typeof ranked)[number]) =>
    a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2] || a.rank[3].localeCompare(b.rank[3]);
  return ranked.sort(order).map((r) => r.c);
}
