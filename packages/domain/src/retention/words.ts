import type { Answer, QuestionPayload } from "@dispand/runner-protocol";

// What a question of a run whose content retention removed keeps (`docs/architecture/retention.md`):
// its kind, and the names and decisions that make it a record, never anyone's words. One definition
// for the sweep and for an answer given after it (`QuestionFlow.recordAnswer`).

/** A payload's kind, a permission's tool and whether it could be always allowed, a consult's agent. */
export function payloadWithoutWords(p: QuestionPayload): QuestionPayload {
  switch (p.kind) {
    case "choice":
      return { kind: "choice", questions: [] };
    case "permission":
      return { kind: "permission", toolName: p.toolName, input: {}, canAlwaysAllow: p.canAlwaysAllow };
    case "confirm-outputs":
      return { kind: "confirm-outputs", values: {} };
    case "consult":
      return { kind: "consult", agentId: p.agentId, question: "" };
  }
}

/** An answer's kind, and its decision and remembered scope, confirmation or outcome. */
export function answerWithoutWords(a: Answer): Answer {
  switch (a.kind) {
    case "choice":
      return { kind: "choice", answers: {} };
    case "permission":
      return { kind: "permission", decision: a.decision, ...(a.remember ? { remember: a.remember } : {}) };
    case "confirm-outputs":
      return { kind: "confirm-outputs", confirmed: a.confirmed };
    case "consult":
      return { kind: "consult", outcome: a.outcome, text: "" };
  }
}

/**
 * The items of a proposal that hold content: a row's values, a memory's entry. Any other item sets
 * the workspace up or names rows by id, and stays whole (`runs.test.ts` places every proposable tool).
 */
export const CONTENT_ITEMS = ["rows_create", "rows_update", "memory_add", "memory_update", "memory_remove"];
/** What such an item keeps of its input: where it wrote, by id, and the memory's scope; never an entry's path or name. */
export const CONTENT_ITEM_KEPT = ["id", "tableId", "scope"];
