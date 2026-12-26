// What an access token may read and how long it lasts: shared by the schema, the procedures and the lookup.

/** What a token reads, by group: every one its maker chose. */
export const TOKEN_GROUPS = ["jobs", "rows", "audit", "usage"] as const;
export type TokenGroup = (typeof TOKEN_GROUPS)[number];

/** The groups only a manager may choose, and a token gives only while its person is one. */
export const MANAGER_GROUPS: readonly TokenGroup[] = ["audit", "usage"];

/** How many days after it is made a token ends. */
export const TOKEN_DAYS = [30, 90, 365] as const;
