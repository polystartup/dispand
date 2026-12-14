import { ORPCError } from "@orpc/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import { agents, harnesses } from "../db/schema.ts";
import { withoutCredentials } from "../harnesses/model.ts";
import { english } from "../messages/index.ts";
import { canonicalHash } from "./approvals.ts";
import { addresseeOf } from "../engine/addressee.ts";
import { jobsPast } from "../spending/past.ts";
import {
  BudgetInput,
  Cents,
  changeBudget,
  changeJobLimit,
  changePrice,
  changeTimeZone,
  JobLimitInput,
  OwnBudget,
  PriceInput,
  PriceOf,
  TimeZoneInput,
  type Writer,
} from "../spending/procedures.ts";
import { budgetRow } from "../spending/rows.ts";
import { agentLimitsOf, limitsOf } from "../spending/limits.ts";
import { type Change, harnessPrices } from "../spending/settings.ts";
import { privateViewer, readableRun } from "../workspace/access.ts";
import { manages } from "../workspace/authorize.ts";
import { canonical } from "./approvals.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "./call.ts";
import type { PlatformTool } from "./tools.ts";

// What the workspace may spend is changed by the people who manage it: from Settings › Spending, or
// by approving what an agent with `configure` proposes. Each tool needs an item of a proposal (a
// grant), refused when proposed unless its Approval goes to someone who manages the workspace
// (`createProposal`), and runs Settings › Spending's own writes as whoever approved it, never the
// router's procedures, which refuse every Job. At apply, that person must manage the workspace,
// whoever started the Job, and the setting must still be what they read ("before"), all read in the
// write's transaction.

const MOVED_ENDPOINT = "The harness's provider or address changed since this price was approved: propose it again.";
const MOVED_INHERITED = (cents: number) => `The limit per Job it inherits is ${cents} cents now, not the one approved: propose it again.`;
const UNSEEN = "Only a model you see on that harness can be priced by a proposal: its own model, or one an agent you see uses.";

/** A Settings › Spending change, with `before`, the setting as it is now (as `propose` says if it isn't). */
const proposal = <T extends z.ZodType, B extends z.ZodType>(change: T, before: B) =>
  z.object({ change: change.describe("The change, as Settings › Spending takes it"), before: before.describe("The setting as it is now") });

/** A change's write, as `w` makes it, at `at`. */
type Write = (w: Writer, change: unknown, at: Date) => Promise<Change>;
type Name = "spending_set_budget" | "spending_set_job_limit" | "spending_set_price" | "spending_set_time_zone";

/** Each tool: what it changes, what its `before` is, and its write. */
const KINDS: Record<Name, { input: z.ZodType; write: Write; description: string }> = {
  spending_set_budget: {
    input: proposal(BudgetInput, OwnBudget),
    write: (w, change) => changeBudget(w, change as z.infer<typeof BudgetInput>),
    description:
      'Proposes a budget: the workspace\'s monthly one (scope "workspace", cents, null for none), Stem\'s budget for each person (scope "stem", per day or month, never none), or an agent\'s or a trigger\'s (scope "agent" or "trigger", budget null for none). Give before, the budget now: { period, cents } or null.',
  },
  spending_set_job_limit: {
    input: proposal(JobLimitInput, Cents.nullable()),
    write: (w, change) => changeJobLimit(w, change as z.infer<typeof JobLimitInput>),
    description:
      "Proposes a limit per Job, in cents: the workspace's (scope \"workspace\"), or an agent's or a trigger's own (null: it inherits). Give before, the limit now (null when it inherits).",
  },
  spending_set_price: {
    input: proposal(PriceInput, PriceOf),
    write: (w, change) => changePrice(w, change as z.infer<typeof PriceInput>),
    description:
      "Proposes a model's prices on a cloud harness, in millionths of a dollar per million tokens: its four rates, { free: true } for an OpenAI-compatible endpoint that doesn't charge, or null for the list price. Give before, the price a manager set now (null: the list price).",
  },
  spending_set_time_zone: {
    input: proposal(TimeZoneInput, z.string().max(64)),
    write: (w, change, at) => changeTimeZone(w, change as z.infer<typeof TimeZoneInput>, at),
    description: "Proposes the time zone the budgets' days and months are counted in: a named zone. Give before, the zone now.",
  },
};

/** A proposed change's write, made then undone: it holds what applying it would find. */
class Undone extends Error {
  constructor(readonly change: Change) {
    super("undone");
  }
}

/** A change refused at apply: its words, for the agent, as a tool's result. */
class Refusal extends Error {}

/** What a change's `before` reads when it no longer is the setting. */
const moved = (before: unknown) => `It is ${JSON.stringify(before)} now: propose it again with before: ${JSON.stringify(before)}`;

type Input = { change: Record<string, unknown>; before: unknown };

/**
 * What the person must read of a proposed change, beyond its input: its subject's name, and what a
 * lowering would pause now (among the runs they may read). Refused, with the reason, when they
 * couldn't make it, or when `before` isn't the setting now.
 */
async function shown(app: PlatformApp, job: JobIdentity, name: Name, input: Input): Promise<unknown> {
  // Whom its Approval goes to, who approves it as their own change (`createProposal` checked that they may).
  const person = await addresseeOf(app.db, job.runId);
  let made: Change;
  // The write itself, undone: it reads the before and refuses what applying would, with the same code.
  // shortcut: `dispand.audit.rows` counts the undone `budget.set` row, as for any write rolled back; count after commit if it matters.
  try {
    await KINDS[name].write(
      {
        ...app,
        at: { workspaceId: job.workspaceId, by: person },
        ...(name === "spending_set_price" ? { first: (tx: Tx) => seen(tx, job, input.change) } : {}),
        check: (_tx, change) => Promise.reject(new Undone(change)),
      },
      input.change,
      app.now?.() ?? new Date(),
    );
    throw new Error("a proposed change was kept");
  } catch (err) {
    if (err instanceof ORPCError || err instanceof Refusal) return err.message;
    if (!(err instanceof Undone)) throw err;
    made = err.change;
  }
  if (canonical(made.before) !== canonical(input.before)) return moved(made.before);
  if (made.setting === "price") return { ...(await endpointOf(app.db, made.harnessId)) };
  const named = "agentName" in made ? made.agentName : "triggerName" in made ? made.triggerName : null;
  // A trigger is named with its agent, as every other item names one: two agents' triggers may share a name.
  const agent = "triggerName" in made ? (await app.db.select({ name: agents.name }).from(agents).where(eq(agents.id, made.agentId)))[0]?.name : undefined;
  const inherits = await inheritedOf(app.db, job.workspaceId, made);
  const pauses = await pausesOf(app.db, job.workspaceId, person, made, inherits);
  return {
    ...(named ? { name: named } : {}),
    ...(agent ? { agent } : {}),
    ...(inherits === undefined ? {} : { inherits }),
    ...(pauses ? { pauses } : {}),
  };
}

/**
 * Refuses a price on a model the Job doesn't see (`harnessPrices`, read as `privateViewer`:
 * the harness's own model, those of the agents it sees, and for a person's Stem the prices they set), the same whether a
 * price is set or not: its write would tell the price before it, maybe one only another person's Stem
 * uses. Read in the write's transaction, before the write, which would make it seen.
 */
async function seen(tx: Tx, job: JobIdentity, change: Record<string, unknown>): Promise<void> {
  const { harnessId, model } = change as { harnessId: string; model: string };
  const sees = await privateViewer({ db: tx, job, ownerId: job.ownerId });
  if (!(await harnessPrices(tx, job.workspaceId, sees)).some((h) => h.id === harnessId && h.models.some((m) => m.model === model))) throw new Refusal(UNSEEN);
}

/**
 * The limit per Job, in cents, an agent's or a trigger's Jobs inherit when it sets none of its own
 * (a trigger's agent's, else the workspace's), read now: what a change from or to none holds them
 * to. Undefined for every other change.
 */
async function inheritedOf(db: Db | Tx, workspaceId: string, made: Change): Promise<number | undefined> {
  if ((made.setting !== "agentJobLimit" && made.setting !== "triggerJobLimit") || (made.before !== null && made.after !== null)) return undefined;
  const agent = made.setting === "triggerJobLimit" ? (await agentLimitsOf(db, workspaceId, made.agentId)).jobLimitCents : null;
  return agent ?? (await limitsOf(db, workspaceId)).jobLimitCents;
}

/**
 * A harness's name, and its provider and address (without any user name and password an older save
 * kept in it) as one opaque hash: a price applies only to the endpoint it was approved for,
 * whatever the harness is pointed at by then. Shared-locked in `tx`, so a change of its address
 * waits for the price, and drops it.
 */
async function endpointOf(db: Db | Tx, harnessId: string, lock = false) {
  const query = db.select({ name: harnesses.name, kind: harnesses.kind, baseUrl: harnesses.baseUrl }).from(harnesses).where(eq(harnesses.id, harnessId));
  const [row] = lock ? await query.for("share") : await query;
  if (!row) return null;
  const address = row.baseUrl ? withoutCredentials(row.baseUrl) : null;
  // What the person reads of it, kept with the proposal: its provider, and its address without a query or fragment, which may hold a token.
  const url = address ? new URL(address) : null;
  const at = url ? `${row.kind}, ${url.origin}${url.pathname}` : row.kind;
  // `endpoint`: what the apply compares, the whole address; never shown.
  return { name: row.name, at, endpoint: canonicalHash({ kind: row.kind, baseUrl: address }) };
}

/** What a lowered limit would pause now: the running Jobs past a limit per Job, or a budget's work once its spend reaches it. */
async function pausesOf(
  db: Db,
  workspaceId: string,
  person: string,
  made: Change,
  inherits: number | undefined,
): Promise<{ jobs: number } | { spentMicros: number; resetsAt: Date } | null> {
  const readable = readableRun({ db, ownerId: person });
  switch (made.setting) {
    case "jobLimit":
    case "agentJobLimit":
    case "triggerJobLimit": {
      // Its override taken back, its Jobs are held to the limit they inherit.
      const cents = made.after ?? inherits;
      if (cents === undefined) return null;
      const subject =
        made.setting === "jobLimit"
          ? { scope: "workspace" as const }
          : made.setting === "agentJobLimit"
            ? { scope: "agent" as const, agentId: made.agentId }
            : { scope: "trigger" as const, triggerId: made.triggerId };
      const jobs = await jobsPast(db, workspaceId, subject, cents, readable);
      return jobs > 0 ? { jobs } : null;
    }
    case "budget":
    case "agentBudget":
    case "triggerBudget": {
      if (!made.after) return null;
      const subject =
        made.setting === "budget"
          ? { scope: "workspace" as const }
          : made.setting === "agentBudget"
            ? { scope: "agent" as const, agentId: made.agentId }
            : { scope: "trigger" as const, triggerId: made.triggerId, name: made.triggerName };
      const { timeZone } = await limitsOf(db, workspaceId);
      const row = await budgetRow(db, workspaceId, { ...subject, budget: made.after }, timeZone, new Date());
      return row.reached ? { spentMicros: row.spend.estimatedMicros + row.spend.subscriptionMicros, resetsAt: row.resetsAt } : null;
    }
    default:
      return null;
  }
}

/**
 * Applies an approved item as its approver's change, while they manage the workspace and the setting
 * is still its `before`, checked in the write's transaction, which a refusal undoes. Its `budget.set`
 * names them; the call's own `platform.call` row names the Job and the proposal.
 */
async function applied(
  app: PlatformApp,
  job: JobIdentity,
  name: Name,
  input: Input,
  approved: { by: string | undefined; shown: unknown } | undefined,
): Promise<ToolResult> {
  const approvedBy = approved?.by;
  // No person approved it (an approval with no answerer).
  if (!approvedBy) return { ok: false, error: english("workspace.approverOnly") };
  let change: Change;
  try {
    change = await KINDS[name].write(
      {
        ...app,
        at: { workspaceId: job.workspaceId, by: approvedBy },
        // A price's harness is share-locked before its price row is written, and checked against the
        // endpoint its approver read: a repoint, which locks it before dropping its prices, comes wholly before or after.
        ...(name === "spending_set_price"
          ? {
              first: async (tx: Tx) => {
                const harnessId = (input.change as { harnessId: string }).harnessId;
                if ((await endpointOf(tx, harnessId, true))?.endpoint !== (approved?.shown as { endpoint?: string } | undefined)?.endpoint)
                  throw new Refusal(MOVED_ENDPOINT);
                await seen(tx, job, input.change);
              },
            }
          : {}),
        check: async (tx, made) => {
          if (!(await manages(tx, job.workspaceId, approvedBy))) throw new Refusal(english("workspace.approverOnly"));
          if (canonical(made.before) !== canonical(input.before)) throw new Refusal(moved(made.before));
          // What its Jobs inherit, as the approver read it: they approved that limit, not whatever it is by now.
          const inherits = await inheritedOf(tx, job.workspaceId, made);
          if (inherits !== (approved?.shown as { inherits?: number } | undefined)?.inherits) throw new Refusal(MOVED_INHERITED(inherits ?? 0));
        },
      },
      input.change,
      app.now?.() ?? new Date(),
    );
  } catch (err) {
    // The write's own refusals too, as at propose.
    if (err instanceof Refusal || err instanceof ORPCError) return { ok: false, error: err.message };
    throw err;
  }
  return { ok: true, output: change };
}

const none = async () => [];

/** The changes of what the workspace may spend that an agent with `configure` proposes. */
export const SPENDING_PROPOSALS: PlatformTool[] = (Object.keys(KINDS) as Name[]).map((name) => ({
  path: "",
  name,
  bundle: "configure",
  description: `${KINDS[name].description} It runs only as an item of a proposal that a person who manages the workspace approved.`,
  input: KINDS[name].input,
  tables: none,
  grant: true,
  spending: true,
  shown: (app, job, input) => shown(app, job, name, input as Input),
  run: (app, job, input, _rights, approved) => applied(app, job, name, input as Input, approved),
}));
