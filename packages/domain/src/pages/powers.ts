import { z } from "zod";
import { MAX_AGENT_TABLES } from "../platform/bundles.ts";

// Pure: what a page an agent builds may do, for its approval, the server and the web app.

/**
 * Every power a page may declare, with the calls it gives: each an existing platform tool
 * (`platform/tools.ts`), run as the person who has the page open. A power here needs its line on
 * the approval card, in each language (`questions:proposal.page.powers`): a test fails without it.
 */
export const PAGE_POWERS = {
  read: { calls: ["tables_list", "tables_get", "rows_list", "rows_get"] },
} as const satisfies Record<string, { calls: readonly string[] }>;

export type PagePower = keyof typeof PAGE_POWERS;

const Tables = z.union([z.literal("all"), z.array(z.string().min(1).max(64)).min(1).max(MAX_AGENT_TABLES)]);

/** What a version of a page may do, as a person approved it. A power left out is one it doesn't have. */
export const Powers = z.strictObject({
  read: Tables.optional().describe('The tables it reads, by id, or "all": every table of the workspace, those made later included'),
} satisfies Record<PagePower, z.ZodType>);
export type Powers = z.infer<typeof Powers>;

/** The power that gives a call, if any does. */
export const powerOf = (call: string): PagePower | undefined =>
  (Object.keys(PAGE_POWERS) as PagePower[]).find((power) => (PAGE_POWERS[power].calls as readonly string[]).includes(call));
