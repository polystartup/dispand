import { expect, test } from "vitest";
import { type QuestionRow, questionView } from "./views.ts";

// "Needs recovery": a session's answer recorded but not delivered, its step paused before taking it.
const answered = (sessionId: string | null) =>
  ({
    id: "q_1",
    runId: "r_1",
    stepRunId: "s_1",
    placement: "chat",
    kind: "approval",
    payload: { kind: "permission", toolName: "plugin_update", input: {}, canAlwaysAllow: false },
    status: "answered",
    answer: { kind: "permission", decision: "allow" },
    createdAt: new Date(0),
    sessionId,
    deliveredAt: null,
  }) as unknown as QuestionRow;
const atBudget = { status: "running", pendingAction: { kind: "deliver", paused: "budget" }, working: false, queuedAt: null } as never;

test("an answered Approval no session waits on is never shown as needing recovery while its step is paused at a budget", () => {
  expect(questionView(answered(null), atBudget)).not.toHaveProperty("recovery");
  // A session's answer, under the same pause, waits for recovery.
  expect(questionView(answered("sess_1"), atBudget)).toMatchObject({ recovery: true });
});

test("a draft's review request is marked, so no generic form is offered for it", () => {
  expect(questionView({ ...answered(null), deliverableVersionId: "dv_1" } as QuestionRow)).toMatchObject({ draftReview: true });
  expect(questionView(answered(null))).not.toHaveProperty("draftReview");
});
