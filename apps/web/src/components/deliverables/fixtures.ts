import type { Outputs } from "../../test/fake-api.ts";

export type Draft = Outputs["deliverables"]["get"];
export type Summary = Outputs["deliverables"]["ofRun"][number];

export const content = (given: Partial<NonNullable<Draft["versions"][number]["content"]>> = {}) => ({
  to: ["client@example.com"],
  cc: [],
  bcc: [],
  subject: "Re: Invoice 2026-114 overdue",
  body: "Hello,\n\nThe invoice is on its way.\n\nAcme",
  html: false,
  attachments: [],
  ...given,
});

/** A draft as `deliverables.get` answers: version 1 by the agent, the caller its signer, no review. */
export const draft = (given: Partial<Draft> = {}): Draft => ({
  id: "dlv_1",
  runId: "run_1",
  state: "draft",
  sentAt: null,
  account: "office@firm.example",
  editable: true,
  versions: [{ version: 1, madeBy: "job", userId: null, createdAt: new Date("2026-12-05T10:31:00Z"), content: content() }],
  review: null,
  signer: { name: "Ana" },
  isSigner: true,
  isAddressee: true,
  names: { user_ana: "Ana", user_mia: "Mia" },
  ...given,
});

export const summary = (given: Partial<Summary> = {}): Summary => ({
  id: "dlv_1",
  state: "draft",
  sentAt: null,
  version: 1,
  subject: "Re: Invoice 2026-114 overdue",
  firstLines: "Hello,\n\nThe invoice is on its way.",
  review: null,
  editable: true,
  ...given,
});

/** The run's snapshot as far as the cards read it. */
export const run = { run: { id: "run_1", status: "running", agentId: "agent_1" }, messages: [], questions: [] } as never;
