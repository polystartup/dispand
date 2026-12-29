import type { Permission } from "../db/schema.ts";
// What an access token may read and how long it lasts: shared by the schema, the procedures and the lookup.

/** What a token reads, by group: every one its maker chose. */
export const TOKEN_GROUPS = ["jobs", "rows", "audit", "usage"] as const;
export type TokenGroup = (typeof TOKEN_GROUPS)[number];

/** The groups that take a permission: chosen only by who holds it, and given by a token only while its person does. */
export const GROUP_PERMISSION: Partial<Record<TokenGroup, Permission>> = { audit: "audit", usage: "budgets" };

/** How many days after it is made a token ends. */
export const TOKEN_DAYS = [30, 90, 365] as const;
