import { expect, test } from "vitest";
import { previewDraft } from "../plugins/setup-draft.ts";
import { setupView, stemPrompt } from "./preview-view.ts";

test("the view says where each agent runs, each kind of trigger in words, and what each setup needs", () => {
  const draft = {
    business: "Acme Billing",
    tables: [{ name: "Invoices", primitive: true, fields: [{ name: "Status", type: "text" }] }],
    agents: [
      { name: "Chaser", systemPrompt: "Chase overdue invoices.", harness: "cli", tables: "all", tools: ["catalog:gmail"] },
      { name: "Planner", systemPrompt: "Plan the week." },
    ],
    triggers: [
      { name: "Daily", agent: "Planner", config: { kind: "schedule", cron: "0 9 * * *", timezone: "Europe/Paris" } },
      { name: "Ask", agent: "Planner", config: { kind: "manual", placement: "chat" } },
      { name: "Changed", agent: "Chaser", config: { kind: "primitive", table: "Invoices", operations: ["created", "updated"], fields: ["Status"] } },
      { name: "Deleted", agent: "Chaser", config: { kind: "primitive", table: "Invoices", operations: ["deleted"] } },
      { name: "Mail", agent: "Chaser", config: { kind: "poll", catalog: "gmail", action: "search_threads", idPath: "id" } },
    ],
  };
  const preview = previewDraft(draft, () => "");
  if ("problems" in preview) throw new Error(JSON.stringify(preview.problems));
  const view = setupView(preview.draft, preview.items, "https://dispand.test/login");
  expect(view.agents).toEqual([
    { name: "Chaser", runs: "Runs on your computer through Claude Code or Codex", tables: "all tables", tools: ["Gmail"] },
    { name: "Planner", runs: "Needs an AI model", tables: "all tables", tools: [] },
  ]);
  expect(view.triggers).toEqual([
    "Daily starts Planner on the schedule “0 9 * * *” (Europe/Paris).",
    "Ask starts Planner when someone asks for it.",
    "Changed starts Chaser when a row of Invoices is created or updated; an update counts only when it changes Status.",
    "Deleted starts Chaser when a row of Invoices is deleted.",
    "Mail starts Chaser when Gmail has something new.",
  ]);
  expect(view.needs).toEqual([
    "A Dispand workspace: hosted, or your own install.",
    "An AI model for Planner.",
    "Claude Code or Codex on a computer with Dispand's runner, for Chaser.",
    "Your Gmail account.",
  ]);
  expect(view.consequences.find((c) => c.title === "What starts running, and when")?.subjects).toEqual(["Daily", "Changed", "Deleted", "Mail"]);
  expect(view.prompt).toBe(stemPrompt(preview.draft));
});
