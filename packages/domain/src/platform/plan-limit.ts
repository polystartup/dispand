import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import { subscriptionEnrollments } from "../db/schema.ts";
import { addresseeOf } from "../engine/addressee.ts";
import { liveEnrollments } from "../runners/enrollments.ts";
import { changePlanLimit, PlanLimitInput } from "../spending/procedures.ts";
import { emitLog, recordError, tracer } from "../telemetry/index.ts";
import { placeOfRun } from "../workspace/authorize.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "./call.ts";
import { NEEDS_PROPOSAL, type PlatformTool } from "./tools.ts";

// A person's limit on their own subscription, as an agent with `configure` proposes it. The limit and the windows it is on
// are its subscriber's alone, so only they approve it: whether someone manages the workspace gives them nothing here. That is
// checked when it is proposed, and again in the write's transaction, which runs `spending.setPlanLimit`'s own write as them.

const SUBSCRIPTION = { "claude-code": "Claude", codex: "ChatGPT" } as const;

const Input = z.object({
  harness: z.enum(["claude-code", "codex"]).describe("The CLI the subscription is on: claude-code (Claude) or codex (ChatGPT)"),
  // A refine, not the procedure's pattern: a model's provider may refuse a schema with Unicode properties.
  window: z
    .string()
    .refine((window) => PlanLimitInput.shape.window.safeParse(window).success, "a window's length in minutes, with a model's name for one model's own")
    .describe('The usage window: "300" for 5 hours, "10080" for the week, "10080:<model>" for one model\'s weekly window, the model as the provider names it'),
  percent: PlanLimitInput.shape.percent.describe("The share of the window, 1 to 99, at which Dispand stops using it; null removes the limit"),
});

const NOT_THEIRS =
  "Only the person whose own subscription it is can approve a limit on it, while it is enrolled in this workspace: it sets nothing on anyone else's approval, a manager's included.";

const traces = tracer("platform");

/** One live enrollment of each account `userId` has on the CLI in the Job's workspace: an account's enrollments share its limit. */
async function accountsOf(db: Db | Tx, job: JobIdentity, userId: string, harness: z.infer<typeof Input>["harness"]): Promise<string[]> {
  const place = await placeOfRun(db, job.runId);
  if (!place) return [];
  const live = await liveEnrollments(db, place, and(eq(subscriptionEnrollments.userId, userId), eq(subscriptionEnrollments.harness, harness)));
  return [...new Map(live.map((e) => [e.identity, e.id])).values()];
}

/** Refused unless its Approval goes to the Job's own person, who has a subscription on that CLI. Nothing of it is shown. */
async function shown(app: PlatformApp, job: JobIdentity, input: unknown): Promise<string | undefined> {
  const { harness } = input as z.infer<typeof Input>;
  const person = await addresseeOf(app.db, job.runId);
  const theirs = person === job.ownerId;
  if (!theirs)
    return "only the person whose subscription it is can approve a limit on it, and an approval you ask for goes to someone else than this Job's person. They can ask an agent for it in a chat of their own.";
  if ((await accountsOf(app.db, job, person, harness)).length === 0)
    return `only the person whose subscription it is can approve a limit on it, and the person you would ask has no ${SUBSCRIPTION[harness]} subscription of their own in this workspace.`;
  return undefined;
}

/** Sets it on every account the approver has on that CLI here, as them: all or none, and none for anyone but the Job's person. */
function applied(app: PlatformApp, job: JobIdentity, { harness, window, percent }: z.infer<typeof Input>, by: string | undefined): Promise<ToolResult> {
  return traces.startActiveSpan(
    "platform.plan_limit",
    { attributes: { "dispand.job.id": job.runId, "dispand.harness.kind": harness } },
    async (span): Promise<ToolResult> => {
      let result = "error";
      try {
        const subscriber = by === job.ownerId ? by : null;
        const set =
          subscriber !== null &&
          (await app.db.transaction(async (tx) => {
            const accounts = await accountsOf(tx, job, subscriber, harness);
            for (const enrollmentId of accounts) await changePlanLimit(tx, { workspaceId: job.workspaceId, by: subscriber }, { enrollmentId, window, percent });
            return accounts.length > 0;
          }));
        result = set ? "ok" : "refused";
        if (set) return { ok: true, output: { harness, window, percent } };
        recordError(span, result);
        emitLog("platform", "info", "plan limit refused", { "dispand.job.id": job.runId, "dispand.harness.kind": harness });
        return { ok: false, error: NOT_THEIRS };
      } finally {
        span.setAttribute("dispand.result", result);
        span.end();
      }
    },
  );
}

/** `spending_set_plan_limit`: no `manager` mark, since it is a member's own setting, nor `spending`, since the workspace spends nothing by it. */
export const PLAN_LIMIT: PlatformTool = {
  path: "",
  name: "spending_set_plan_limit",
  bundle: "configure",
  description: `Sets a limit on the person's own Claude or ChatGPT subscription in this workspace: Dispand stops using it once that window's use, which the provider counts everywhere and not only in Dispand, reaches the share you give. Off by default. It holds for every account they have on that CLI here. Only the subscriber can approve it, not a manager; you read no figure of their use. ${NEEDS_PROPOSAL}`,
  input: Input,
  tables: async () => [],
  grant: true,
  shown,
  run: (app, job, input, _rights, approved) => applied(app, job, input as z.infer<typeof Input>, approved?.by),
};
