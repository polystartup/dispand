import { ownersAloneAt } from "../access/kinds.ts";
import { ownersAlone } from "../access/settings.ts";
import { eq, or, sql } from "drizzle-orm";
import { harnesses, spendingCalls } from "../db/schema.ts";

/**
 * Who pays a call on a harness: its owner on their own Private model key, as with their own subscription, else the
 * workspace. A Private CLI harness may run on a Workspace runner's credentials, so only a cloud one is its owner's, and
 * only with a key they typed: a keyless endpoint may be one the workspace pays for, so budgets hold it. The
 * one answer to it: holds, rules choosing among harnesses, trigger holds and the gate all read it, per harness.
 */
export type Payer = { kind: "owner"; userId: string | null } | { kind: "workspace" };
export const payerOf = (h: { type: string; access: string; ownerId?: string | null; apiKeySealed: string | null }): Payer =>
  h.type === "cloud" && ownersAlone(h) && h.apiKeySealed !== null ? { kind: "owner", userId: h.ownerId ?? null } : { kind: "workspace" };
export type Payable = Parameters<typeof payerOf>[0];
/** `payerOf` as a candidate's billing (`models/match.ts`): its owner's own key is theirs, as their subscription is. */
export const billingOf = (h: Payable): "user" | "workspace" => (payerOf(h).kind === "owner" ? "user" : "workspace");
/**
 * The one check, at use, that a cloud harness is still paid for as its candidate was chosen (`billing`): a key added,
 * removed or made Private or Workspace since, and it isn't, and nothing is spent on it so.
 */
export const paysAsChosen = (h: Payable, billing: "user" | "workspace") => billingOf(h) === billing;

/** `payerOf` in SQL, of the harness joined: whether its owner pays. */
export const ownerPays = sql<boolean>`coalesce(${harnesses.type} = 'cloud' and ${ownersAloneAt(harnesses.access)} and ${harnesses.apiKeySealed} is not null, false)`;

// Calls on a person's own Private model key (`ledger.ts`): personal, with no enrollment, and a value. Every call on a
// subscription has its enrollment, kept once its person is deleted; calls from before Dispand recorded enrollments have
// no value either. So it stays one after its owner is deleted.
export const ownKeyCall = sql`${spendingCalls.personal} and ${spendingCalls.enrollmentId} is null and ${spendingCalls.valueMicros} is not null`;

/** What a call spent toward a limit per Job: its cost, or on its owner's Private model key its value, their money. */
export const callSpend = sql`case when ${ownKeyCall} then ${spendingCalls.valueMicros} else ${spendingCalls.costMicros} end`;

/** A Job's spend as its limit per Job counts it (`spendColumns`, its owner's Private model key's calls at their value), of the calls `countsToJob` keeps: never a subscription's. */
export const jobSpend = {
  estimated: sql<string>`coalesce(sum(${callSpend}) filter (where not ${spendingCalls.planLogin}), 0)`,
  subscription: sql<string>`coalesce(sum(${spendingCalls.costMicros}) filter (where ${spendingCalls.planLogin}), 0)`,
};
export const countsToJob = or(eq(spendingCalls.personal, false), ownKeyCall);
