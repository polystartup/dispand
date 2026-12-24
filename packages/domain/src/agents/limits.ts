import { z } from "zod";
import { StorableText } from "../text.ts";

// The limits a person sets on one action of an agent's tool: what lets a call of it run unasked ("run when"), and what
// refuses one ("never when"). Pure: `agents/tool-ask.ts` says which are saved and still hold; the web app shows them.

/** The most rules in each list, and values in one rule. */
export const MAX_LIMIT_RULES = 3;
export const MAX_LIMIT_VALUES = 20;

const argument = z.string().min(1).max(200);
const words = StorableText(500).min(1);

/** One rule, on one top-level argument of the action's input. */
export const LimitRule = z.discriminatedUnion("operator", [
  z.strictObject({ argument, operator: z.literal("atMost"), value: z.number() }),
  z.strictObject({ argument, operator: z.literal("atLeast"), value: z.number() }),
  z.strictObject({ argument, operator: z.literal("oneOf"), value: z.array(words).min(1).max(MAX_LIMIT_VALUES) }),
  z.strictObject({ argument, operator: z.literal("notOneOf"), value: z.array(words).min(1).max(MAX_LIMIT_VALUES) }),
  z.strictObject({ argument, operator: z.literal("endsWith"), value: words }),
]);
export type LimitRule = z.infer<typeof LimitRule>;

export const LimitRules = z.array(LimitRule).max(MAX_LIMIT_RULES);

export type Limits = {
  /** All must hold for a call to run unasked. */
  runWhen: LimitRule[];
  /** Any refuses the call. */
  neverWhen: LimitRule[];
};

/** Why limits ended: the tool (lost, pointed elsewhere, the action no longer listed), the action's input, or, under strict permissions, what was reviewed. */
export type LimitsEnded = "tool" | "input" | "strict";
export type LimitsNow = Limits & { ended: LimitsEnded | null };

/** Why a call with limits asked: the first rule that didn't hold and why, or the call or the limits themselves. */
export type LimitAsked =
  { why: "ended" | "extra" } | { kind: "run-when" | "never-when"; index: number; why: "fails" | "missing" | "type" | "address"; rule: LimitRule };

/** What a Job's steps say of a call its limits let run, or refused. */
export type LimitNote = { kind: "limit"; outcome: "allowed" | "refused"; rule?: LimitRule };

type Verdict = { do: "refuse"; index: number; rule: LimitRule } | { do: "run"; limited: boolean } | { do: "ask"; because?: LimitAsked };

export type LimitArgument = { name: string; description: string; type: "number" | "text" };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const propertiesOf = (schema: Record<string, unknown>) => (isObject(schema) && isObject(schema.properties) ? schema.properties : {});

/** The arguments a rule may be on: the input's top-level numbers and texts. */
export function limitArguments(schema: Record<string, unknown>): LimitArgument[] {
  return Object.entries(propertiesOf(schema)).flatMap(([name, property]) => {
    if (!isObject(property)) return [];
    const type = property.type === "number" || property.type === "integer" ? "number" : property.type === "string" ? "text" : null;
    return type ? [{ name, type, description: typeof property.description === "string" ? property.description : "" }] : [];
  });
}

const typeOf = (rule: LimitRule) => (rule.operator === "atMost" || rule.operator === "atLeast" ? "number" : "text");

/** Whether each rule is on an argument of that input, of the rule's type. */
export function fitsInput(rules: LimitRule[], schema: Record<string, unknown>): boolean {
  const known = limitArguments(schema);
  return rules.every((r) => known.some((a) => a.name === r.argument && a.type === typeOf(r)));
}

/** One address and nothing else, quotes, brackets, `mailto:` or a query included: such a text may go elsewhere than it ends, or to the address it holds. */
const ONE_ADDRESS = /^[^\s@,;:<>"()[\]\\]+@[^\s!-,/:-@[-^`{-~]*[^\s!-,./:-@[-^`{-~]$/;
/** Holds an address, however written. */
const ADDRESS_IN = /\S@\S/;
/** In other characters, two domains that differ can be one (a wide letter, one that is ignored). */
const PLAIN = /^[!-~]*$/;

/** A text as compared where a match keeps the call from running: not avoided by capitals, spaces around it or wide letters. */
const loose = (text: string) => text.normalize("NFKC").trim().toLowerCase();

/** Whether the rule's condition is true of the call, or why it can't be judged. `never`: the rule refuses when it holds. */
function test(rule: LimitRule, args: Record<string, unknown>, never: boolean): boolean | "missing" | "type" | "address" {
  const value = Object.hasOwn(args, rule.argument) ? args[rule.argument] : undefined;
  if (value === undefined) return "missing";
  if (rule.operator === "atMost" || rule.operator === "atLeast") {
    if (typeof value !== "number" || !Number.isFinite(value)) return "type";
    return rule.operator === "atMost" ? value <= rule.value : value >= rule.value;
  }
  if (typeof value !== "string") return "type";
  const ending = rule.operator === "endsWith";
  const values = ending ? [rule.value] : rule.value;
  // Whether a match keeps the call from running; what lets one run is compared exactly.
  const keepsOut = (rule.operator === "notOneOf") !== never;
  const as = keepsOut ? loose : (text: string) => text;
  const matches = values.some((v) => (ending ? as(value).endsWith(as(v)) : as(value) === as(v)));
  // A match that keeps it out is enough, whatever else the text holds. Without one, the text may still be, or hold, the address kept out.
  const unsure = keepsOut ? !matches : ending;
  if (unsure && (ending ? `${rule.value}${value}`.includes("@") : values.some((v) => ADDRESS_IN.test(v)))) {
    if (!ONE_ADDRESS.test(value.trim()) || (keepsOut && !PLAIN.test([value.trim(), ...values].join("")))) return "address";
  }
  return rule.operator === "notOneOf" ? !matches : matches;
}

/**
 * What becomes of a call with exactly these arguments. `unasked`: the action runs without asking (Run, or an allow remembered
 * for the run). Any "never when" refuses; what can't be judged asks, on Run too; "run when" lets a call run only if all of
 * it holds and the call has nothing its input doesn't name.
 */
export function judge(limits: LimitsNow | undefined, unasked: boolean, schema: Record<string, unknown>, args: unknown): Verdict {
  const { runWhen, neverWhen, ended } = limits ?? { runWhen: [], neverWhen: [], ended: null };
  // What decides whether it asks: on Run, only what could refuse it.
  if (!(unasked ? neverWhen : [...runWhen, ...neverWhen]).length) return unasked ? { do: "run", limited: false } : { do: "ask" };
  const asks = (because: LimitAsked): Verdict => (unasked || runWhen.length ? { do: "ask", because } : { do: "ask" });
  if (ended) return asks({ why: "ended" });
  if (!isObject(args)) return asks({ why: "extra" });
  const never = neverWhen.map((rule, index) => ({ kind: "never-when" as const, rule, index, held: test(rule, args, true) }));
  const refused = never.find((r) => r.held === true);
  if (refused) return { do: "refuse", index: refused.index, rule: refused.rule };
  const run = unasked ? [] : runWhen.map((rule, index) => ({ kind: "run-when" as const, rule, index, held: test(rule, args, false) }));
  const unmet = never.find((r) => r.held !== false) ?? run.find((r) => r.held !== true);
  if (unmet) {
    const { kind, index, rule, held } = unmet;
    return asks({ kind, index, why: typeof held === "string" ? held : "fails", rule });
  }
  const known = propertiesOf(schema);
  if (Object.keys(args).some((name) => !Object.hasOwn(known, name))) return asks({ why: "extra" });
  return unasked || runWhen.length ? { do: "run", limited: !unasked } : { do: "ask" };
}

/** What a session is told of a call its limits refused: a rule as a person set it, in the action's own names. */
export function refusedText(rule: LimitRule): string {
  const value = JSON.stringify(rule.value);
  const says = { atMost: `is at most ${value}`, atLeast: `is at least ${value}`, oneOf: `is one of ${value}`, notOneOf: `is not one of ${value}` };
  const condition = rule.operator === "endsWith" ? `ends with ${value}` : says[rule.operator];
  return `This call was refused by a limit a person set on this action: never when "${rule.argument}" ${condition}. Nobody was asked. Don't retry it or work around it: tell the person if it matters.`;
}

/** What a session that can't ask is told of a call on Run that a "never when" can't judge. */
export function unjudgedText(because: LimitAsked): string {
  const why =
    "rule" in because
      ? `the argument "${because.rule.argument}" is missing or isn't one plain value of its type`
      : because.why === "ended"
        ? "the limits ended because the tool or the action's input changed, and a person must set them again on the agent's page"
        : "the call has an argument the action's input doesn't list";
  return `This call wasn't made: a person set limits on this action, and they can't be checked on it, as ${why}. This session can't ask for it.`;
}
