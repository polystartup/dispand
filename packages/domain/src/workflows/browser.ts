// A run's Browser, live (`runs.browser`): what the browser of its running session shows, a frame at a time, for whoever
// may open the run, as `runs.stream` decides. The frames come from the runner through the hub's `BrowserViews`, never
// through the database, and nothing of one reaches a log or telemetry.
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { runs, stepRuns } from "../db/schema.ts";
import { inStreamScope, notJob, signedInProcedure } from "../rpc/context.ts";
import type { BrowserView } from "../runners/browser-views.ts";
import { authorize, placeOfRun } from "../workspace/authorize.ts";
import { readableRun, runNotFound, stillReadable } from "../workspace/access.ts";

/**
 * How often an open view with no frame coming checks again that its person may still open the run, and which session
 * runs; a frame is checked before it goes.
 */
export const BROWSER_RECHECK_MS = 5000;

/**
 * What the view shows: the browser's frame (`jpeg` and `origin` null while it shows no page); `idle` while no session
 * of the run runs; `unavailable` while this server can't show it (its runner is connected to another process that
 * carries no frames here, or runs a version before live view).
 */
export type BrowserEvent = { type: "frame"; jpeg: string | null; origin: string | null } | { type: "idle" } | { type: "unavailable" };

type Live = { runnerId: string; sessionId: string };

export const browser = signedInProcedure
  .use(notJob)
  // `stepRunId`: the step whose session to watch (a chat's), when the run may run several at once.
  .input(z.object({ runId: z.string(), stepRunId: z.string().optional() }))
  .handler(async function* ({ input, context, signal }): AsyncGenerator<BrowserEvent> {
    const admit = async () => {
      const placed = await placeOfRun(context.db, input.runId);
      if (!placed || !(await authorize(context.db, context.ownerId, placed.organizationId, placed.workspaceId))) throw runNotFound();
      return placed;
    };
    // Its running session (a waiting one still has its browser), once its person may still open the run. A session that
    // began before its conversation was last shared or stopped may hold what was private then: only its person watches it.
    const live = () =>
      inStreamScope(context, admit, () =>
        stillReadable(context, input.runId, async (): Promise<Live | "over" | undefined> => {
          const [run] = await context.db
            .select({ conversationId: runs.conversationId, status: runs.status })
            .from(runs)
            .where(and(eq(runs.id, input.runId), readableRun(context)));
          if (!run) throw runNotFound();
          if (run.status === "succeeded" || run.status === "failed") return "over";
          const [conversation] = run.conversationId
            ? await context.db.select({ ownerId: runs.ownerId, shareVersion: runs.shareVersion }).from(runs).where(eq(runs.id, run.conversationId))
            : [];
          const [step] = await context.db
            .select({ runnerId: stepRuns.runnerId, sessionId: stepRuns.sessionId, shareVersion: stepRuns.shareVersion })
            .from(stepRuns)
            .where(
              and(
                eq(stepRuns.runId, input.runId),
                input.stepRunId === undefined ? undefined : eq(stepRuns.id, input.stepRunId),
                inArray(stepRuns.status, ["running", "waiting"]),
                isNotNull(stepRuns.sessionId),
                isNotNull(stepRuns.runnerId),
              ),
            )
            .orderBy(desc(stepRuns.startedAt))
            .limit(1);
          if (!step || (conversation && conversation.ownerId !== context.ownerId && step.shareVersion !== conversation.shareVersion)) return undefined;
          return { runnerId: step.runnerId!, sessionId: step.sessionId! };
        }),
      );
    let latest: BrowserView | null | undefined;
    let wake: (() => void) | undefined;
    const watcher = (view: BrowserView | null) => {
      latest = view;
      wake?.();
    };
    let watching: { key: string; stop?: () => void } | undefined;
    // Aborted, its watch stops at once, not when the generator is next resumed.
    const stopOnAbort = () => (watching?.stop?.(), wake?.());
    signal?.addEventListener("abort", stopOnAbort);
    let said: BrowserEvent["type"] | undefined;
    try {
      while (!signal?.aborted) {
        const now = await live();
        // A run that ended runs no browser again: the view says idle and the stream ends.
        if (now === "over") {
          if (said !== "idle") yield { type: "idle" };
          return;
        }
        const session = now;
        const key = session ? `${session.runnerId} ${session.sessionId}` : undefined;
        // A new session, a watch that couldn't start or one ended on the runner's side (`null`): watched again, at most
        // once a recheck.
        if (watching?.key !== key || !watching?.stop || latest === null) {
          watching?.stop?.();
          latest = undefined;
          watching = session ? { key: key!, stop: context.hub.browserViews.watch(session.runnerId, session.sessionId, watcher) } : undefined;
          // A watch that started shows its first frame when it comes.
          const now: BrowserEvent["type"] | undefined = !session ? "idle" : watching?.stop ? undefined : "unavailable";
          if (now && now !== said) yield { type: now };
          said = now;
        }
        const until = Date.now() + BROWSER_RECHECK_MS;
        while (!signal?.aborted && Date.now() < until) {
          const view = latest;
          if (view) {
            latest = undefined;
            // Checked before each frame: one who lost access, or a session that changed, gets none past it.
            const still = await live();
            if (!still || still === "over" || `${still.runnerId} ${still.sessionId}` !== watching?.key) break;
            said = "frame";
            yield { type: "frame", jpeg: view.jpeg ?? null, origin: view.origin ?? null };
            continue;
          }
          if (view === null && said !== "unavailable") {
            said = "unavailable";
            yield { type: "unavailable" };
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
            setTimeout(resolve, Math.max(0, until - Date.now())).unref();
          });
          wake = undefined;
        }
      }
    } finally {
      watching?.stop?.();
      signal?.removeEventListener("abort", stopOnAbort);
    }
  });
