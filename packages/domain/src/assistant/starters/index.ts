import { clientFollowUp } from "./client-follow-up.ts";
import { githubIssueTriage } from "./github-issue-triage.ts";
import { inboxTriage } from "./inbox-triage.ts";
import { invoiceChaser } from "./invoice-chaser.ts";
import type { Starter } from "./model.ts";
import { weeklySummary } from "./weekly-summary.ts";

export type { Starter } from "./model.ts";

/** The ready-made setups, in the order Stem's first page shows them. */
export const STARTERS: readonly Starter[] = [inboxTriage, invoiceChaser, weeklySummary, clientFollowUp, githubIssueTriage];
