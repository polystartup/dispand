import { expect, test } from "vitest";
import { CONSULT_CONFIRM, type QuestionRow, questionView } from "./views.ts";

// "Needs recovery": a session's answer recorded but not delivered, its step paused before taking it.
const answered = (sessionId: string | null) =>
  ({
    id: "q_1",
    runId: "r_1",
    stepRunId: "s_1",
    placement: "chat",
    kind: "approval",
    payload: { kind: "permission", toolName: CONSULT_CONFIRM, input: {}, canAlwaysAllow: false },
    status: "answered",
    answer: { kind: "permission", decision: "allow" },
    createdAt: new Date(0),
    sessionId,
    deliveredAt: null,
  }) as unknown as QuestionRow;
const atBudget = { status: "running", pendingAction: { kind: "deliver", paused: "budget" }, working: false, queuedAt: null } as never;

test("an answered consult Approval is never shown as needing recovery while its step is paused at a budget", () => {
  expect(questionView(answered(null), atBudget)).not.toHaveProperty("recovery");
  // A session's answer, under the same pause, waits for recovery.
  expect(questionView(answered("sess_1"), atBudget)).toMatchObject({ recovery: true });
});
