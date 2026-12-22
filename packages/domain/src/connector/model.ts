// What a connector grant is: shared by the schema, the end path and the Audit.

/**
 * Why a grant ended, the one end path's reason (`endGrant`): by its person, by a manager, a reused
 * refresh token, its refresh tokens expired or gone, ended by the client, a code never exchanged, its
 * person's access to the workspace lost.
 */
export const GRANT_END_REASONS = ["person", "manager", "reuse", "expired", "client", "never-exchanged", "access-lost"] as const;
export type GrantEndReason = (typeof GRANT_END_REASONS)[number];

/** The labels Dispand knows a client by; any other client is labelled by its host, which it chose. */
export const KNOWN_LABELS = ["Claude", "Claude Code", "ChatGPT"] as const;

/** A label as a metric attribute: a known one, else `other`, never what a client chose. */
export const labelKind = (label: string): string => ((KNOWN_LABELS as readonly string[]).includes(label) ? label : "other");
