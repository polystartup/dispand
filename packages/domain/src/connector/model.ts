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

/** The clients known by their `client_id` (their CIMD document's URL), exactly. */
const KNOWN_CLIENTS: Readonly<Record<string, (typeof KNOWN_LABELS)[number]>> = {
  // The hosted Claude apps: claude.ai, Desktop and mobile share it.
  "https://claude.ai/oauth/mcp-oauth-client-metadata": "Claude",
  "https://claude.ai/oauth/claude-code-client-metadata": "Claude Code",
};

/**
 * A client's label, derived from its `client_id` and never from its document, which is the
 * client's own claim: a known client's name, else the URL's host.
 */
export const clientLabel = (clientId: string): string => (Object.hasOwn(KNOWN_CLIENTS, clientId) ? KNOWN_CLIENTS[clientId]! : new URL(clientId).host);
