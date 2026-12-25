import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db, Tx } from "../db/client.ts";
import { subscriptionEnrollments } from "../db/schema.ts";
import { liveEnrollments } from "../runners/enrollments.ts";
import { planAccounts, windowKey } from "../spending/plan-holds.ts";
import { changePlanLimit, PlanLimitInput } from "../spending/procedures.ts";
import { emitLog, recordError, tracer } from "../telemetry/index.ts";
import { privacyOf } from "../workspace/access.ts";
import { placeOfRun } from "../workspace/authorize.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "./call.ts";
import { strictInput } from "./strict-input.ts";
import { NEEDS_PROPOSAL, type PlatformTool } from "./tools.ts";

// A person's limit on their own subscription, as an agent with `configure` proposes it. The limit and the windows it is on
// are its subscriber's alone, so it is proposed only where nobody else reads it, and only they approve it: whether someone
// manages the workspace gives them nothing here. That is checked when it is proposed, and again in the write's transaction,
// which runs `spending.setPlanLimit`'s own write as them.

const SUBSCRIPTION = { "claude-code": "Claude", codex: "ChatGPT" } as const;

const Input = z.object({
  harness: z.enum(["claude-code", "codex"]).describe("The CLI the subscription is on: claude-code (Claude) or codex (ChatGPT)"),
  // A refine, not the procedure's pattern: a model's provider may refuse a schema with Unicode properties.
  window: z
    .string()
    .refine((window) => PlanLimitInput.shape.window.safeParse(window).success, "a window's length in minutes, with a model's name for one model's own")
    .describe(
      'The usage window: "300" for 5 hours, "10080" for the week, "10080:<model>" for one model\'s weekly window, the model as the provider names it. One their accounts didn\'t report is refused, with the names of those they did',
    ),
  percent: PlanLimitInput.shape.percent.describe("The share of the window, 1 to 99, at which Dispand stops using it; null removes the limit"),
});

type Input = z.infer<typeof Input>;

const NOT_THEIRS =
  "Only the person whose own subscription it is can approve a limit on it, while it is enrolled in this workspace: it sets nothing on anyone else's approval, a manager's included.";

const NOT_PRIVATE =
  "a limit on a person's own subscription is proposed only in a chat private to them, since it tells of their subscription: ask them to ask for it in a private chat, one they haven't shared.";

const traces = tracer("platform");

/** The live enrollments `userId` has on the CLI in the Job's workspace: their limit is one per person and CLI. */
async function accountsOf(db: Db | Tx, job: JobIdentity, userId: string, harness: Input["harness"]) {
  const place = await placeOfRun(db, job.runId);
  if (!place) return [];
  return liveEnrollments(db, place, and(eq(subscriptionEnrollments.userId, userId), eq(subscriptionEnrollments.harness, harness)));
}

/** Why `window` can't be limited: a limit on one that `live`, the person's enrollments, didn't report never holds. Names only, no figure. Removing one always can. */
async function windowProblem(
  db: Db | Tx,
  job: JobIdentity,
  userId: string,
  live: Awaited<ReturnType<typeof accountsOf>>,
  { window, percent }: Input,
): Promise<string | undefined> {
  if (percent === null) return undefined;
  const account = await planAccounts(db, job.workspaceId, userId, live);
  const names = [...new Set(live.flatMap((e) => account(e).limits?.windows.map(windowKey) ?? []))].sort();
  if (names.includes(window)) return undefined;
  return names.length
    ? `their subscription has no such usage window. Name one of these exactly: ${names.map((n) => JSON.stringify(n)).join(", ")}.`
    : "their subscription has reported no usage window yet, so there is none to limit. It reports them once an agent has worked on it.";
}

/** Whether others may read the Job: it is in no conversation, or in a shared one. A private one's Approvals go to its person, the Job's own. */
const readByOthers = async (db: Db | Tx, job: JobIdentity) => (await privacyOf(db, job.runId)).kind === "workspace";

/** Refused unless the Job is in its person's private conversation, and they have a subscription on that CLI. Nothing of it is shown. */
async function shown(app: PlatformApp, job: JobIdentity, input: unknown): Promise<string | undefined> {
  const asked = input as Input;
  if (await readByOthers(app.db, job)) return NOT_PRIVATE;
  const person = job.ownerId;
  const live = await accountsOf(app.db, job, person, asked.harness);
  if (live.length === 0)
    return `only the person whose subscription it is can approve a limit on it, and the person you would ask has no ${SUBSCRIPTION[asked.harness]} subscription of their own in this workspace.`;
  return windowProblem(app.db, job, person, live, asked);
}

/** Sets the approver's limit on that CLI here, as them, through one live enrollment of theirs; none for anyone but the Job's person. */
function applied(app: PlatformApp, job: JobIdentity, asked: Input, by: string | undefined): Promise<ToolResult> {
  const { harness, window, percent } = asked;
  return traces.startActiveSpan(
    "platform.plan_limit",
    { attributes: { "dispand.job.id": job.runId, "dispand.harness.kind": harness } },
    async (span): Promise<ToolResult> => {
      let result = "error";
      try {
        const subscriber = by === job.ownerId ? by : null;
        const problem =
          subscriber === null
            ? NOT_THEIRS
            : await app.db.transaction(async (tx) => {
                if (await readByOthers(tx, job)) return NOT_PRIVATE;
                const live = await accountsOf(tx, job, subscriber, harness);
                if (!live[0]) return NOT_THEIRS;
                const wrong = await windowProblem(tx, job, subscriber, live, asked);
                if (!wrong) await changePlanLimit(tx, { workspaceId: job.workspaceId, by: subscriber }, { enrollmentId: live[0].id, window, percent });
                return wrong;
              });
        result = problem ? "refused" : "ok";
        if (!problem) return { ok: true, output: { harness, window, percent } };
        recordError(span, result);
        emitLog("platform", "info", "plan limit refused", { "dispand.job.id": job.runId, "dispand.harness.kind": harness });
        return { ok: false, error: problem };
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
  description: `Sets a limit on the person's own Claude or ChatGPT subscription in this workspace: Dispand stops using it once that window's use, which the provider counts everywhere and not only in Dispand, reaches the share you give. Off by default. It holds on every runner and account they have on that CLI here. Only the subscriber can approve it, not a manager; you read no figure of their use. Proposed only in a chat private to them, or a Job it consults: anywhere else it is refused, so ask them to ask for it in a private chat. ${NEEDS_PROPOSAL}`,
  input: strictInput(Input),
  tables: async () => [],
  grant: true,
  shown,
  run: (app, job, input, _rights, approved) => applied(app, job, input as Input, approved?.by),
};
