import type { RememberedPermissions, RememberOffer } from "../agents/remember.ts";
import type {
  Answer,
  HelperStatus,
  ModelUsage,
  PlanLimits,
  PlanWindow,
  QuestionPayload,
  RunnerDiskMessage,
  RunnerDrainingMessage,
  SessionToolPermissions,
  ToolArg,
} from "@dispand/runner-protocol";
import type { NoticeAnswer, NoticePayload } from "../spending/items.ts";
import type { LimitAsked, Limits } from "../agents/limits.ts";
import type { CloudEvent, RecordToolResult, ToolMessageResult } from "../messages/record-result.ts";
import type { ChatItem } from "../cloud/model-client.ts";
import { getTableName, relations, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  type ExtraConfigColumn,
  bigint,
  boolean,
  pgSequence,
  check,
  customType,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type { Harness, StartParams } from "../engine/harness.ts";
import { CLOUD_KINDS, EFFORTS, type ChatSelection } from "../harnesses/model.ts";
import { type Cell, type Choice, FIELD_TYPES } from "../data/fields.ts";
import type { MemoryTarget } from "../memory/model.ts";
import type { PullSeen } from "../git/pull-wait.ts";
import type { PushSummary } from "../git/stage.ts";
import type { Bundle } from "../platform/bundles.ts";
import type { DoneWhen, TriggerConfig } from "../triggers/model.ts";
import type { KeptInput } from "../engine/kept-input.ts";
import type { Message } from "../messages/index.ts";
import type { WidgetConfig } from "../pages/config.ts";
import type { WidgetLayout } from "../pages/layout.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { type MemoryAuthor, MEMORY_TYPES } from "../memory/model.ts";
import type { MarketplaceEntry } from "../plugins/marketplace.ts";
import type { PluginDefinitions, PrimitiveDefinition } from "../plugins/definitions.ts";
import type { NotImported, PluginComponents } from "../plugins/read-plugin.ts";
import type { ToolAction } from "../tools/mcp.ts";
import { AUDIT_ACTIONS, AUDIT_RESOURCES, AUDIT_RESULTS, type AuditActor, type AuditDetails } from "../audit/model.ts";
import { GRANT_END_REASONS } from "../connector/model.ts";
import { TOKEN_GROUPS } from "../tokens/model.ts";
import type { Powers } from "../pages/powers.ts";
import type { AgentSnapshot, Paused, PendingAction } from "./jsonb.ts";
import type { ModelRule } from "../models/match.ts";
import type { Matched, Waiting } from "../models/resolve.ts";
import type { Filter } from "../data/query.ts";

/** Their schemas are in `jsonb.ts`. */
export type { AgentSnapshot, PendingAction };

/**
 * A text column's check: one of `values`, the column's `enum` list (which also types it), or a
 * `legacy` value that rows written before may still hold. Migration 0137 added them `NOT VALID`.
 */
/** A transaction's id (`pg_current_xact_id()`): which transaction wrote a change, read against a wait's snapshot. */
const xid8 = customType<{ data: string }>({ dataType: () => "xid8" });

function oneOf(column: ExtraConfigColumn, values: readonly string[], legacy: readonly string[] = []) {
  const list = [...values, ...legacy].map((v) => `'${v}'`).join(", ");
  return check(`${getTableName(column.table)}_${column.name}_check`, sql`${column} in (${sql.raw(list)})`);
}

// Better Auth tables (email + password, one owner).
export const user = pgTable(
  "user",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: boolean("email_verified").notNull().default(false),
    /** Whether a sign-in asks for a code after the password: on once a code of the person's authenticator (`two_factor`) was confirmed. */
    twoFactorEnabled: boolean("two_factor_enabled").notNull().default(false),
    image: text("image"),
    /** The page language the user chose ("en" or "fr"); null follows the browser's. */
    language: text("language"),
    /** The workspace the person last worked in, opened at their next sign-in. Only ever looked up among those they can open, so one that is gone means nothing. */
    lastWorkspaceId: text("last_workspace_id"),
    /** What the person does and knows, in their words; null until they write it. */
    description: text("description"),
    /** When the person was deleted: archived, they can't sign in and every check counts them as gone. */
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /** The organization that archived them: its retention period decides when the purge deletes them. */
    archivedBy: text("archived_by").references((): AnyPgColumn => organizations.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("user_description_length", sql`char_length(${t.description}) <= 1000`)],
);

export const organizations = pgTable(
  "organizations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull().default("My organization"),
    // The bytes of files every workspace of the organization may keep (null: no limit), and those kept,
    // counted by the `dispand_files_usage()` trigger on `attachments`, which refuses an insert past the limit (P0D02).
    filesQuotaBytes: bigint("files_quota_bytes", { mode: "number" }).default(10_737_418_240),
    filesUsedBytes: bigint("files_used_bytes", { mode: "number" }).notNull().default(0),
    // Data retention, set by the organization's owner: days a deleted (archived) person is kept before the nightly purge.
    personRetentionDays: integer("person_retention_days").notNull().default(90),
    // Days Audit rows are kept in every workspace of the organization (`audit/sweep.ts`).
    auditRetentionDays: integer("audit_retention_days").notNull().default(730),
    // Days the content of runs, row change events and polled items is kept before retention removes it, their records staying.
    contentRetentionDays: integer("content_retention_days").notNull().default(90),
  },
  (t) => [
    check("organizations_person_retention_range", sql`${t.personRetentionDays} between 1 and 3650`),
    check("organizations_audit_retention_range", sql`${t.auditRetentionDays} between 1 and 3650`),
    check("organizations_content_retention_range", sql`${t.contentRetentionDays} between 1 and 3650`),
  ],
);

const ORGANIZATION_ROLES = ["owner", "member"] as const;
export const organizationMembers = pgTable(
  "organization_members",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role", { enum: ORGANIZATION_ROLES }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId] }),
    // One owner per organization: ownership moves only by a transfer (demote, then promote, in one transaction).
    uniqueIndex("organization_members_one_owner_idx")
      .on(t.organizationId)
      .where(sql`${t.role} = 'owner'`),
    oneOf(t.role, ORGANIZATION_ROLES),
  ],
);

// A BEFORE INSERT trigger (`dispand_workspace_limit()`, P0D01) refuses a workspace past the install's limit.
export const workspaces = pgTable("workspaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull().default("Main workspace"),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  // When its budgets started counting, for a workspace that existed when budgets came; null for one made since.
  budgetsSince: timestamp("budgets_since", { withTimezone: true }),
  // Since when the workspace is held (`workspace/gate.ts`): its work waits and nobody changes it; null while it isn't.
  heldAt: timestamp("held_at", { withTimezone: true }),
  // When its last hold ended, until the scheduler has handed on what waited (`Engine.redrainReleased`); null after.
  releasedAt: timestamp("released_at", { withTimezone: true }),
  // Since when it gets ready to be held (`workspace/readying.ts`): no new Job starts, what runs goes on; null while it doesn't.
  readyingAt: timestamp("readying_at", { withTimezone: true }),
  // When it was last exported to move (`exports/start.ts`), which is why it is held; null once released.
  exportedAt: timestamp("exported_at", { withTimezone: true }),
  // Since when its automations are on hold, and who put them there: only work nobody starts waits (`automationsHeld` in `engine/discovery.ts`); null while they aren't.
  automationsHeldAt: timestamp("automations_held_at", { withTimezone: true }),
  automationsHeldBy: text("automations_held_by").references(() => user.id, { onDelete: "set null" }),
});

/** The roles a person is given in a workspace; `reader` ("Read-only") opens tables and built pages and does nothing else (`workspace/authorize.ts`). */
export const WORKSPACE_ROLES = ["manager", "member", "reader"] as const;
export const workspaceMembers = pgTable(
  "workspace_members",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role", { enum: WORKSPACE_ROLES }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] }), oneOf(t.role, WORKSPACE_ROLES)],
);

/**
 * The teams every workspace has (`workspace/permissions.ts`): Admins, who hold every permission (the organization's owner
 * read from their role, others its `team_members`), and Managers and Members, whose people are the workspace role's.
 */
export const BUILTIN_TEAMS = ["admins", "managers", "members"] as const;
export type BuiltinTeam = (typeof BUILTIN_TEAMS)[number];

/** A workspace team: a named list of the workspace's people, which gives the permissions it holds (`team_permissions`). */
export const teams = pgTable(
  "teams",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    builtin: text("builtin", { enum: BUILTIN_TEAMS }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("teams_workspace_name_idx").on(t.workspaceId, sql`lower(${t.name})`),
    uniqueIndex("teams_workspace_builtin_idx").on(t.workspaceId, t.builtin),
    oneOf(t.builtin, BUILTIN_TEAMS),
  ],
);

/** What a team's people may do in its workspace beyond the floor every member has (`workspace/permissions.ts`). */
export const PERMISSIONS = ["people", "teams", "audit", "budgets", "settings", "tools", "plugins", "runners", "harnesses", "oversee"] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** The permissions each team holds; Admins hold them all in code, with no rows. */
export const teamPermissions = pgTable(
  "team_permissions",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    permission: text("permission", { enum: PERMISSIONS }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.permission] }), oneOf(t.permission, PERMISSIONS)],
);

/** Who is in a team. No key to `workspace_members`: the organization's owner may have no row there, so what ends a person's access ends these too (`leaveTeams`). */
export const teamMembers = pgTable(
  "team_members",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.userId] })],
);

/** The kinds of item that say who has access to them (`access/check.ts`). */
export const ACCESS_KINDS = ["agent", "trigger", "workflow", "table", "page", "skill", "account", "runner", "harness", "conversation"] as const;
export type AccessKind = (typeof ACCESS_KINDS)[number];
/** What someone may do with an item, each level including the ones before it: open or use it, change or delete it, change who has access. */
export const ACCESS_LEVELS = ["view", "edit", "manage"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

/**
 * A Custom item's list (`access/check.ts`): who may view, edit or manage access to it, by name (`user_id`), through a team
 * (`team_id`) or as everyone who can open the workspace (`everyone`), one of the three per row. Membership and roles are read
 * when used, never copied. A team a list names can't be deleted (no action, checked at the statement's end, so a workspace's
 * deletion still takes both).
 */
export const accessGrants = pgTable(
  "access_grants",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    itemType: text("item_type", { enum: ACCESS_KINDS }).notNull(),
    itemId: text("item_id").notNull(),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    teamId: text("team_id").references(() => teams.id),
    everyone: boolean("everyone").notNull().default(false),
    level: text("level", { enum: ACCESS_LEVELS }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    oneOf(t.itemType, ACCESS_KINDS),
    oneOf(t.level, ACCESS_LEVELS),
    check("access_grants_one_subject", sql`num_nonnulls(${t.userId}, ${t.teamId}, nullif(${t.everyone}, false)) = 1`),
    unique("access_grants_subject_key").on(t.itemType, t.itemId, t.userId, t.teamId, t.everyone).nullsNotDistinct(),
    index("access_grants_item_idx").on(t.workspaceId, t.itemType, t.itemId),
    index("access_grants_team_idx").on(t.teamId),
  ],
);

export const workspaceInvitations = pgTable(
  "workspace_invitations",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    inviterId: text("inviter_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role", { enum: WORKSPACE_ROLES }).notNull(),
    // An invitation to several workspaces is one row per workspace, all with the same token.
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    // On each row of an invitation to several workspaces: all of them as issued, so a workspace deleted since is still named.
    invited: jsonb("invited").$type<InvitedWorkspace[]>(),
    /** Made by a page (`pages/invite-acts.ts`): never the organization owner's own handoff, so it enrolls no new account. */
    fromPage: boolean("from_page").notNull().default(false),
  },
  (t) => [unique().on(t.workspaceId, t.email), unique().on(t.tokenHash, t.workspaceId), oneOf(t.role, WORKSPACE_ROLES)],
);

/** One workspace of an invitation as its owner issued it. */
export type InvitedWorkspace = { workspaceId: string; workspaceName: string; role: (typeof WORKSPACE_ROLES)[number] };

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  token: text("token").notNull().unique(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Better Auth's joins (`advanced.database.joins` in `auth.ts`) read these: a session is looked up
// with its person in one statement, and a sign-in reads a person with their accounts in one.
export const sessionRelations = relations(session, ({ one }) => ({ user: one(user, { fields: [session.userId], references: [user.id] }) }));
export const accountRelations = relations(account, ({ one }) => ({ user: one(user, { fields: [account.userId], references: [user.id] }) }));
export const userRelations = relations(user, ({ many }) => ({ sessions: many(session), accounts: many(account) }));

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Better Auth's two-factor plugin: a person's authenticator secret and unused backup codes, both encrypted under the
 * auth secret; `verified` once a code confirmed them. The plugin counts wrong codes in a row and locks for a while.
 */
export const twoFactor = pgTable("two_factor", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .unique()
    .references(() => user.id, { onDelete: "cascade" }),
  secret: text("secret").notNull(),
  backupCodes: text("backup_codes").notNull(),
  verified: boolean("verified").notNull().default(true),
  failedVerificationCount: integer("failed_verification_count").notNull().default(0),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
});

// The tables of Better Auth's OAuth provider plugin (`@better-auth/oauth-provider`), the authorization
// server AI hosts sign in through (`connector/`): its seven models, field for field (`connector/tables.test.ts`).
// Its tokens are stored hashed; `reference_id` names the connector grant they were issued for. A
// person's rows go with them.
const createdUpdated = () => ({
  createdAt: timestamp("created_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }),
});
// The plugin stores a token as its hash (`storeTokens: "hashed"`), never in clear.
const hashedToken = (required: boolean) => ({ token: required ? text("token").notNull().unique() : text("token").unique() });
// An access token dies with the browser session it was issued in (the host refreshes); a refresh token
// for `offline_access` outlives it, losing only its session.
const issued = (onSessionDelete: "cascade" | "set null") => ({
  clientId: text("client_id")
    .notNull()
    .references(() => oauthClient.clientId, { onDelete: "cascade" }),
  sessionId: text("session_id").references(() => session.id, { onDelete: onSessionDelete }),
  referenceId: text("reference_id"),
  authorizationCodeId: text("authorization_code_id"),
  resources: text("resources").array(),
  requestedUserInfoClaims: text("requested_user_info_claims").array(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }),
  revoked: timestamp("revoked", { withTimezone: true }),
  confirmation: jsonb("confirmation"),
  scopes: text("scopes").array().notNull(),
});

export const oauthClient = pgTable("oauth_client", {
  id: text("id").primaryKey(),
  clientId: text("client_id").notNull().unique(),
  clientSecret: text("client_secret"),
  clientDiscoveryId: text("client_discovery_id"),
  disabled: boolean("disabled").default(false),
  skipConsent: boolean("skip_consent"),
  enableEndSession: boolean("enable_end_session"),
  subjectType: text("subject_type"),
  scopes: text("scopes").array(),
  clientCredentialsScopes: text("client_credentials_scopes").array().default([]),
  // A client is shared by everyone who connects it: the person who made one doesn't take it with them.
  userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
  ...createdUpdated(),
  name: text("name"),
  uri: text("uri"),
  icon: text("icon"),
  contacts: text("contacts").array(),
  tos: text("tos"),
  policy: text("policy"),
  softwareId: text("software_id"),
  softwareVersion: text("software_version"),
  softwareStatement: text("software_statement"),
  redirectUris: text("redirect_uris").array().notNull(),
  postLogoutRedirectUris: text("post_logout_redirect_uris").array(),
  backchannelLogoutUri: text("backchannel_logout_uri"),
  backchannelLogoutSessionRequired: boolean("backchannel_logout_session_required"),
  tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
  applicationType: text("application_type"),
  jwks: text("jwks"),
  jwksUri: text("jwks_uri"),
  grantTypes: text("grant_types").array(),
  responseTypes: text("response_types").array(),
  requirePKCE: boolean("require_pkce"),
  dpopBoundAccessTokens: boolean("dpop_bound_access_tokens").default(false),
  referenceId: text("reference_id"),
  metadata: jsonb("metadata"),
});

export const oauthResource = pgTable("oauth_resource", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: text("allowed_scopes").array(),
  customClaims: jsonb("custom_claims"),
  dpopBoundAccessTokensRequired: boolean("dpop_bound_access_tokens_required").default(false),
  disabled: boolean("disabled").default(false),
  ...createdUpdated(),
  policyVersion: integer("policy_version").default(1),
  metadata: jsonb("metadata"),
});

export const oauthClientResource = pgTable("oauth_client_resource", {
  id: text("id").primaryKey(),
  clientId: text("client_id")
    .notNull()
    .references(() => oauthClient.clientId, { onDelete: "cascade" }),
  resourceId: text("resource_id")
    .notNull()
    .references(() => oauthResource.identifier, { onDelete: "cascade" }),
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at", { withTimezone: true }),
});

export const oauthRefreshToken = pgTable(
  "oauth_refresh_token",
  {
    id: text("id").primaryKey(),
    ...hashedToken(true),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    ...issued("set null"),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: timestamp("rotation_replay_expires_at", { withTimezone: true }),
    authTime: timestamp("auth_time", { withTimezone: true }),
  },
  (t) => [index("oauth_refresh_token_reference_idx").on(t.referenceId), index("oauth_refresh_token_client_user_idx").on(t.clientId, t.userId)],
);

export const oauthAccessToken = pgTable(
  "oauth_access_token",
  {
    id: text("id").primaryKey(),
    ...hashedToken(false),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    ...issued("cascade"),
    refreshId: text("refresh_id").references(() => oauthRefreshToken.id, { onDelete: "cascade" }),
  },
  (t) => [index("oauth_access_token_reference_idx").on(t.referenceId), index("oauth_access_token_client_user_idx").on(t.clientId, t.userId)],
);

export const oauthConsent = pgTable("oauth_consent", {
  id: text("id").primaryKey(),
  clientId: text("client_id")
    .notNull()
    .references(() => oauthClient.clientId, { onDelete: "cascade" }),
  userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
  referenceId: text("reference_id"),
  resources: text("resources").array(),
  requestedUserInfoClaims: text("requested_user_info_claims").array(),
  scopes: text("scopes").array().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }),
});

export const oauthClientAssertion = pgTable("oauth_client_assertion", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

// Runners: machines that run CLI harnesses and dial out to the hub.
/** Who may have work run on a runner (`access/kinds.ts`): whoever registered it alone, or everyone who may open its workspace. */
export const RUNNER_ACCESS = ["private", "workspace"] as const;

export const runners = pgTable(
  "runners",
  {
    id: text("id").primaryKey(),
    // An already revoked legacy runner can have no identifiable workspace.
    workspaceId: text("workspace_id").references(() => workspaces.id),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    access: text("access", { enum: RUNNER_ACCESS }).notNull().default("workspace"),
    name: text("name").notNull(),
    // SHA-256 (hex) of the runner's token; null until paired and after revocation.
    tokenHash: text("token_hash").unique(),
    clis: jsonb("clis")
      .$type<{ claude?: string; codex?: { version: string; signedIn: boolean }; modelKeys?: ("anthropic" | "openai")[]; sandboxed?: boolean }>()
      .notNull()
      .default({}),
    // The MCP servers in the runner's own config, by name, from its last `hello`.
    tools: jsonb("tools").$type<string[]>().notNull().default([]),
    // Each CLI's plan limits as the runner last reported them (`plan.limits`), with when they came: the machine's own login's.
    planLimits: jsonb("plan_limits").$type<Partial<Record<"claude-code" | "codex", PlanLimits & { reportedAt: string }>>>().notNull().default({}),
    // The share of each of those windows at which a manager has Dispand stop the work nobody waits for, by CLI then window key (`spending/plan-holds.ts`).
    planCaps: jsonb("plan_caps").$type<Partial<Record<"claude-code" | "codex", Record<string, number>>>>().notNull().default({}),
    // Its disk as it last reported it (`runner.disk`), with when that came; null until it does.
    disk: jsonb("disk").$type<Omit<RunnerDiskMessage, "type"> & { reportedAt: string }>(),
    // While it stops (protocol 63): until when it lets its turns end, and what it still waits for, as it last said; cleared at its next hello.
    // Read by every process's placement (`CliHarness.start`), as the runner's socket may be on another one.
    drain: jsonb("drain").$type<{ until: string; sessions: RunnerDrainingMessage["sessions"] }>(),
    // The runner protocol it last connected with (or was refused for); null if it never connected.
    protocolVersion: integer("protocol_version"),
    // Highest event seq the hub has handled and acked.
    lastSeq: bigint("last_seq", { mode: "number" }).notNull().default(0),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    // The sessions it has, by id: for which run, and whether one started something in the background (`workspace/open-sessions.ts`).
    // Null: unknown, until its next hello lists them.
    openSessions: jsonb("open_sessions").$type<Record<string, { runId?: string; background?: true }>>(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("runners_live_workspace", sql`${t.workspaceId} IS NOT NULL OR (${t.revokedAt} IS NOT NULL AND ${t.tokenHash} IS NULL)`),
    oneOf(t.access, RUNNER_ACCESS),
  ],
);

// A machine's request to be paired (`runners/pairing.ts`): found by its short code, collected only with
// the machine's own secret. Belongs to no workspace until a manager approves it.
export const runnerPairRequests = pgTable("runner_pair_requests", {
  id: text("id").primaryKey(),
  // SHA-256 (hex) of the short code, which only finds the request, and of the machine's secret, which alone collects it.
  codeHash: text("code_hash").notNull().unique(),
  secretHash: text("secret_hash").notNull().unique(),
  // What the machine says about itself, and the address the request came from.
  machine: jsonb("machine").$type<{ name: string; os: string; arch: string; version: string }>().notNull(),
  address: text("address"),
  // What the pending requests are counted by: the IPv4 address, or the IPv6 /64 (`runners/pairing.ts` `addressKey`).
  addressKey: text("address_key"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  // Set by the approval, together.
  workspaceId: text("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
  runnerId: text("runner_id").references(() => runners.id, { onDelete: "cascade" }),
  approvedBy: text("approved_by").references(() => user.id, { onDelete: "set null" }),
  // The approver asked to enroll their own subscription: the collect hands the runner a challenge of theirs.
  enroll: boolean("enroll").notNull().default(false),
  refusedAt: timestamp("refused_at", { withTimezone: true }),
  collectedAt: timestamp("collected_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

const SUBSCRIPTION_HARNESSES = ["claude-code", "codex"] as const;
// A person's own CLI subscription on a runner (`runners/subscriptions.ts`): who enrolled it, where,
// and the digest of the provider identity the runner signed in as. One per harness per runner.
// Deleted when the binding ends; every reader checks the person's access and the runner again.
export const subscriptionEnrollments = pgTable(
  "subscription_enrollments",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    runnerId: text("runner_id")
      .notNull()
      .references(() => runners.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    harness: text("harness", { enum: SUBSCRIPTION_HARNESSES }).notNull(),
    identity: text("identity").notNull(),
    // Its id in the install it came from, for one an import wrote (`imports/`): the one its runner keeps the sign-in by. Null: its own.
    enrolledAs: text("enrolled_as"),
    // The runner's last report: the login can no longer renew, its subscriber must sign in again there.
    signInNeeded: boolean("sign_in_needed").notNull().default(false),
    // Written by an import, which activates no enrollment: it stays waiting whatever its runner reports, until its person enrolls again.
    connectAgain: boolean("connect_again").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.runnerId, t.harness), oneOf(t.harness, SUBSCRIPTION_HARNESSES)],
);

// A personal subscription's plan limits, as a session on its enrollment last learned them (`plan.limits` with its
// enrollment, protocol 53): its subscriber's alone, as they can count use outside Dispand (`spending/usage.ts`).
// Kept only while it is that runner's CLI's enrollment, and gone with it.
export const subscriptionLimits = pgTable("subscription_limits", {
  enrollmentId: text("enrollment_id")
    .primaryKey()
    .references(() => subscriptionEnrollments.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  // A window with its own `reportedAt` came in an earlier report than the row's (`RunnerHub.personalLimits` kept it).
  limits: jsonb("limits").$type<{ windows: (PlanWindow & { reportedAt?: string })[]; reached: boolean }>().notNull(),
  reportedAt: timestamp("reported_at", { withTimezone: true }).notNull(),
});

// The share of each plan window at which a person has Dispand stop using their own subscription (`spending/plan-holds.ts`):
// its subscriber's alone, as its limits above. One per person and CLI, whatever the account: it holds on every runner of
// theirs and after a new sign-in, and two accounts of one CLI share it.
export const subscriptionPlanCaps = pgTable(
  "subscription_plan_caps",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    harness: text("harness", { enum: SUBSCRIPTION_HARNESSES }).notNull(),
    // Window key (`windowKey`) to share, 1 to 99.
    caps: jsonb("caps").$type<Record<string, number>>().notNull().default({}),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId, t.harness] }), oneOf(t.harness, SUBSCRIPTION_HARNESSES)],
);

// A personal action's grant (`runners/grants.ts`): the step it runs, on whose enrollment, for whom,
// until when. Deleted when it ends; an expired one is never renewed. The enrollment id is no foreign
// key: a replacement enrollment must find nothing here.
export const personalGrants = pgTable(
  "personal_grants",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    stepRunId: text("step_run_id")
      .notNull()
      .references(() => stepRuns.id, { onDelete: "cascade" }),
    runnerId: text("runner_id")
      .notNull()
      .references(() => runners.id, { onDelete: "cascade" }),
    enrollmentId: text("enrollment_id").notNull(),
    actorId: text("actor_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("personal_grants_step_idx").on(t.stepRunId)],
);

// A one-time enrollment challenge: started by the person in Dispand, typed on the signed-in runner.
export const subscriptionChallenges = pgTable("subscription_challenges", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  runnerId: text("runner_id")
    .notNull()
    .references(() => runners.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  // SHA-256 (hex) of the challenge.
  codeHash: text("code_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

const HARNESS_TYPES = ["cli", "cloud"] as const;
const HARNESS_KINDS = ["claude-code", "codex", ...CLOUD_KINDS] as const;
const PERMISSION_MODES = ["default", "acceptEdits", "plan", "bypassPermissions"] as const;
/** Who may have work run on a harness, a model key's included (`access/kinds.ts`): its owner alone, or everyone who may open its workspace. */
export const HARNESS_ACCESS = ["private", "workspace"] as const;

// Harnesses: a CLI on a runner (`cli`), or a provider's API with a key (`cloud`).
export const harnesses = pgTable(
  "harnesses",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    access: text("access", { enum: HARNESS_ACCESS }).notNull().default("workspace"),
    name: text("name").notNull(),
    type: text("type", { enum: HARNESS_TYPES }).notNull().default("cli"),
    // CLI only.
    runnerId: text("runner_id").references(() => runners.id),
    kind: text("kind", { enum: HARNESS_KINDS }).notNull(),
    // CLI only.
    permissionMode: text("permission_mode", { enum: PERMISSION_MODES }),
    model: text("model"),
    // Cloud only. The API key is sealed (`secrets.ts`, AAD `apiKeyAad(id)`) and never leaves the server.
    baseUrl: text("base_url"),
    // When an edit last changed its provider or address: a conversation not continued since says so (`engine/moved.ts`).
    addressChangedAt: timestamp("address_changed_at", { withTimezone: true }),
    apiKeySealed: text("api_key_sealed"),
    systemPrompt: text("system_prompt"),
    maxTokens: integer("max_tokens"),
    effort: text("effort", { enum: EFFORTS }),
    temperature: doublePrecision("temperature"),
    // How many of its sessions may work on a turn at once (`engine/slots.ts`); the rest queue.
    maxWorking: integer("max_working").notNull().default(5),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("harnesses_max_working_range", sql`${t.maxWorking} between 1 and 100`),
    oneOf(t.access, HARNESS_ACCESS),
    oneOf(t.type, HARNESS_TYPES),
    oneOf(t.kind, HARNESS_KINDS),
    oneOf(t.permissionMode, PERMISSION_MODES),
    oneOf(t.effort, EFFORTS),
  ],
);

/** Who an agent is open to (`openAgent`, `triggers/access.ts`): its owner alone, everyone who may open its workspace, or whom its list names (`access_grants`). */
export const AGENT_ACCESS = ["private", "workspace", "custom"] as const;
export type AgentAccess = (typeof AGENT_ACCESS)[number];

/** Who an agent may ask: nobody, everyone the rules allow, or those picked. Reused for people (`agents/consults.ts`). */
export const ROUTING_MODES = ["disabled", "auto", "whitelist"] as const;
export type RoutingMode = (typeof ROUTING_MODES)[number];
const BUILT_IN_AGENTS = ["assistant"] as const;
export const agents = pgTable(
  "agents",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    // Who made it, and whose it is while it is private; null once they are deleted.
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    // Who sees, reads, edits, consults and runs it: read through `openAgent` only. A private one's triggers are private.
    access: text("access", { enum: AGENT_ACCESS }).notNull().default("workspace"),
    name: text("name").notNull(),
    harnessId: text("harness_id")
      .notNull()
      .references(() => harnesses.id),
    systemPrompt: text("system_prompt").notNull(),
    // What it is for and when to consult it: other agents read it in their `ask` tool.
    description: text("description").notNull().default(""),
    // Override the harness defaults when set.
    model: text("model"),
    effort: text("effort", { enum: EFFORTS }),
    // "Match tags": each Job's first step picks a connection that matches it (`models/resolve.ts`); null: Fixed, on the columns above.
    modelRule: jsonb("model_rule").$type<ModelRule>(),
    // What its Jobs may do through Dispand's own tools, and on which tables (`platform/`).
    bundles: jsonb("bundles").$type<Bundle[]>().notNull().default([]),
    // Every table of the workspace, or only those `agent_tables` lists.
    allTables: boolean("all_tables").notNull().default(true),
    // Where its Jobs may write memory (`memory/model.ts`); empty, they learn nothing.
    selfLearning: jsonb("self_learning").$type<MemoryTarget[]>().notNull().default([]),
    // Which agents its Jobs may consult (`agents/consults.ts`): none, every one they may, or those `agent_consults` lists.
    consultMode: text("consult_mode", { enum: ROUTING_MODES }).notNull().default("disabled"),
    // Which people its Jobs may ask outside a chat (`agents/escalations.ts`): none, every member with a profile, or those `agent_escalations` lists.
    escalateMode: text("escalate_mode", { enum: ROUTING_MODES }).notNull().default("disabled"),
    // Its `ask` tool says to ask an agent before a person: read only while neither mode is disabled.
    preferAgents: boolean("prefer_agents").notNull().default(false),
    // "Can wait before going on": its Jobs and chats are offered `jobs_wait` (`platform/jobs-wait.ts`). Only a manager sets it (`agents.setCanWait`).
    canWait: boolean("can_wait").notNull().default(true),
    // "Can push to the default branch": its pushes may land there, each through publish_branch's permission (`git/push.ts`). A person sets it (`agents.setPushDefaultBranch`).
    pushDefaultBranch: boolean("push_default_branch").notNull().default(false),
    // After a consult steers its Job (`engine/steering.ts`), its tools keep their own settings instead of asking before every action.
    // Read only while it has `configure`; only a person sets it on its page (`agents.setConsultSteering`), nothing else carries it.
    keepsOwnSettings: boolean("keeps_own_settings").notNull().default(false),
    cliRules: jsonb("cli_rules").$type<{ cli: "claude-code" | "codex"; rule: string; decision: "allow" | "deny" }[]>().notNull().default([]),
    // The plugin whose template it follows, and the template's definition name there (`plugins/`): while set, the plugin alone writes
    // its instructions and the skills it brings (`agents.update` refuses them), until `agents.unlink`.
    pluginId: text("plugin_id").references((): AnyPgColumn => plugins.id, { onDelete: "set null" }),
    pluginComponent: text("plugin_component"),
    // Its owner's, sent after its instructions under their own heading (`withAdditional`); no update of its plugin touches them.
    extraInstructions: text("extra_instructions").notNull().default(""),
    // `"assistant"`: Stem (`agents/builtin.ts`), one per workspace. No input sets it.
    builtIn: text("built_in", { enum: BUILT_IN_AGENTS }),
    // Raised by every configuration write (`agents.update`): strict permissions bind remembered choices to it.
    revision: integer("revision").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("agents_one_assistant_idx")
      .on(t.workspaceId)
      .where(sql`${t.builtIn} = 'assistant'`),
    oneOf(t.access, AGENT_ACCESS),
    oneOf(t.consultMode, ROUTING_MODES),
    oneOf(t.escalateMode, ROUTING_MODES),
    oneOf(t.builtIn, BUILT_IN_AGENTS),
    oneOf(t.effort, EFFORTS),
  ],
);

// Workflows: the trigger and steps live in versions; a run keeps the version it started on.
/** Who a workflow is open to (`access/kinds.ts`): its owner alone, everyone who may open its workspace, or its owner and a list. */
export const WORKFLOW_ACCESS = ["private", "workspace", "custom"] as const;
export type WorkflowAccess = (typeof WORKFLOW_ACCESS)[number];

export const workflows = pgTable(
  "workflows",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    // Private: its owner alone views, runs and changes it. Workspace: everyone edits, Read-only people view and run it. Custom:
    // its owner and its list, at each one's level (`access_grants`).
    access: text("access", { enum: WORKFLOW_ACCESS }).notNull().default("workspace"),
    currentVersion: integer("current_version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** When its owner deleted it: it no longer lists, opens or runs, and its runs stay as history. */
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (t) => [oneOf(t.access, WORKFLOW_ACCESS)],
);

export const workflowVersions = pgTable(
  "workflow_versions",
  {
    workflowId: text("workflow_id")
      .notNull()
      .references(() => workflows.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    def: jsonb("def").$type<WorkflowDef>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.workflowId, t.version] })],
);

export const RUN_SOURCES = ["workflow", "agent"] as const;
export type RunSource = (typeof RUN_SOURCES)[number];
export const RUN_STATUSES = ["running", "waiting", "succeeded", "failed"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
/**
 * What started a run: the owner (from a browser, in its `timezone`), or a schedule's fire for `scheduledFor` (ISO 8601, UTC).
 * A workflow run its person started themselves, not a page's code or a Job, has `own` (`runners/grants.ts`).
 */
/** `case`: a saved case's id, on a trial that runs the case (`jobs/case-runs.ts`). */
type CaseMark = { trial?: true; case?: string };
/** `byOther`: a failed Job someone other than its person ran again (`jobs/rerun.ts`): on the workspace's credential, never their subscription. */
type OthersRerun = { byOther?: true };
export type RunTrigger =
  /** `own`: a workflow run its person started themselves or from a page; `job`: one the Job `job` started, which it follows (`ownActor`). */
  (
    | ({ type: "manual"; timezone?: string; own?: true; job?: string } & OthersRerun)
    /** `trial`: a person tried the trigger (`Engine.startFromInput`); it runs steered, on that person's subscription or the workspace's credential (`ownActor`). */
    | ({ type: "schedule"; scheduledFor: string; trial?: true } & OthersRerun)
    /** A primitive trigger's event, with what the trigger node gives the Job: the change. */
    | ({ type: "event"; eventId: string; outputs: Record<string, string> } & CaseMark & OthersRerun)
    /**
     * A poll trigger's new item, with the action that found it and what the trigger node gives the Job: the item. `source`:
     * the call that read it, as one hash (`pollSource`); absent on Jobs made before it was kept.
     */
    | ({
        type: "poll";
        triggerId: string;
        itemId: string;
        toolId: string;
        action: string;
        source?: string;
        outputs: Record<string, string>;
      } & CaseMark &
        OthersRerun)
    /** A webhook trigger's delivery (`triggers/webhooks.ts`), with what the trigger node gives the Job: what was sent. */
    | ({ type: "webhook"; triggerId: string; itemId: string; outputs: Record<string, string> } & CaseMark & OthersRerun)
    /** Another Job's consult (`engine/consults.ts`): its question row, and what the trigger node gives the Job (the question, who asks). */
    | {
        type: "consult";
        questionId: string;
        outputs: Record<string, string>;
        /** A decision's (`engine/check-decider.ts`): told to decide with `decide_check`. */ decides?: true;
      }
    /** An update's conflicts the owner handed to Stem (`plugins/resolve.ts`), as the trigger node gives them to the Job. */
    | { type: "stem"; pluginId: string; outputs: Record<string, string> }
    /**
     * A person's Stem conversation from an AI host (`connector/conversations.ts`), under one connector grant: made without
     * steps, as the host's model does the thinking. Nothing starts a session for it.
     */
    | { type: "connector"; grantId: string }
    /** A plugin's newer version for Stem to read (`plugins/release-notes-job.ts`): its reading, and what the trigger node gives the Job. */
    | { type: "notes"; pluginId: string; readingId: string; outputs: Record<string, string> }
  ) & {
    /** The check of its trigger it started with (`engine/done-when.ts`): a later change of the trigger's isn't this Job's. */
    doneWhen?: DoneWhen;
  };
/**
 * What a case run asked for when it was stopped: the changes, each a tool with its input as an Approval shows them
 * (`action`: which of an outside tool's), or the text of its questions.
 */
export type WouldHave = { kind: "change"; items: { tool: string; action?: string; input: unknown }[] } | { kind: "question"; questions: string[] };
/**
 * What was checked of a Job's result (`jobs/proof.ts`), in the order it was recorded: the server's own checks of its
 * trigger's "Done when" as it ended (`wrote`: it wrote in that table; `row`: the row that started it met the conditions,
 * at that row's version: null once it was deleted, none when it came from another workspace), and what its agent says it
 * checked (`claim`), which nothing counts.
 */
export type JobProof =
  | { kind: "wrote"; tableId: string; passed: boolean; at: string }
  | { kind: "row"; version?: number | null; passed: boolean; at: string }
  | { kind: "claim"; text: string; at: string }
  | JobPublishedProof
  | JobCheckProof;
/**
 * A branch its `publish_branch` pushed (`git/publish.ts`): the commit it sent, and whether the host, read back once the push
 * landed, has the branch there (`confirmed`); GitHub's checks and the publish card are about that commit. Never a check.
 */
export type JobPublishedProof = {
  kind: "published";
  repository: string;
  branch: string;
  sha: string;
  confirmed: boolean;
  at: string;
  /** From an imported workspace: what its file says was pushed, which this install never saw. */
  imported?: true;
};
/**
 * A runner's check on the Job's commit (`engine/runner-check.ts`), by its request: `passed` null while it runs (`at` null)
 * or when it couldn't run (`error`, nobody's failure). `output`, the end of what it wrote, is content.
 */
export type JobCheckProof = {
  kind: "check";
  requestId: string;
  /** Null when the Job ran on none. */
  runnerId: string | null;
  repository: string;
  branch: string;
  sha: string | null;
  /** A check of the branch the Job publishes: the commit its `publish_branch` recorded, which the runner must find (`check-branch.ts`). */
  expected?: string;
  passed: boolean | null;
  exitCode?: number;
  timedOut?: boolean;
  error?: string;
  output?: string;
  startedAt: string;
  at: string | null;
  /** A failed check (`passed` false) whose agent was sent its correction turn: its next finish runs a new check. */
  corrected?: true;
  /** The end-of-tries Question about this failed check, while it waits for its person. */
  asking?: string;
  /** A check that couldn't run whose person had it run again (Run the check again): a new check follows it. */
  retried?: true;
  /** Tries its person gave after it (Give it 2 more tries), each answer adding `MORE_TRIES`. */
  more?: number;
  /**
   * Each time the agent its trigger names sent it back at the end of its tries (`engine/check-decider.ts`), adding to `more` as a
   * person's Give it more tries does: which agent and Job, when, the commit and exit code it decided on, and its guidance (content,
   * which retention removes with the claims).
   */
  sentBack?: { agentId: string; runId: string; name: string; at: string; sha: string | null; exitCode?: number; guidance: string }[];
  /** What its person decided at the end of the tries: the Job succeeds, accepted without proof (never counted as proof), or fails. */
  decided?: { outcome: "accepted" | "failed"; by: string; at: string };
  /** Its agent's own check while it works (`check_now`): it only tells it, and its end goes by none (`jobs/check-proof.ts`). */
  early?: true;
  /** From an imported workspace: what its file says a runner found, which this install never saw (never "checked by Dispand"). */
  imported?: true;
  /**
   * GitHub's checks on the commit the command passed on (`passes.github`), read by the server, not a runner (`runnerId` null):
   * waited for until `until`. `output` names the checks that failed, or that were still running: the repository's words.
   * `imported`: from an imported workspace, whose file says what GitHub said, which this install never read.
   */
  github?: { until: string; imported?: true };
};
export const STEP_STATUSES = ["pending", "running", "waiting", "succeeded", "failed", "skipped"] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];
export const TURN_STATUSES = ["unknown", "idle", "running"] as const;
export type TurnStatus = (typeof TURN_STATUSES)[number];
/** A cloud session: `running`, its loop works on it; `waiting`, on an answer; `idle`, a chat's turn ended; `done`. */
export const CLOUD_SESSION_STATUSES = ["running", "waiting", "idle", "done"] as const;
export type CloudSessionStatus = (typeof CLOUD_SESSION_STATUSES)[number];

/** Who waits on a queued step, served in this order (`engine/slots.ts`): a person, a resume, a new start. */
export const QUEUE_CLASSES = ["person", "resume", "new"] as const;
export type QueueClass = (typeof QUEUE_CLASSES)[number];
/** A step's credential: the workspace's, or its actor's own subscription on its runner (`runners/grants.ts`). */
export type Placement = { kind: "workspace" } | { kind: "personal"; enrollmentId: string; actorId: string };

/** What made a Job, and how many Jobs deep its chain is (0 for a user or a schedule): information only, never a limit. */
export type JobCause = (
  | { kind: "user" }
  | { kind: "schedule"; scheduledFor: string }
  /** `jobId`: the Job whose write it was; `rootJobId`: the first Job of the chain (Jobs made before roots were counted). */
  | { kind: "event"; eventId: string; jobId?: string; rootJobId?: string }
  /** A poll's new item: always the root of its chain. */
  | { kind: "poll"; triggerId: string; itemId: string }
  /** A webhook's delivery: always the root of its chain. */
  | { kind: "webhook"; triggerId: string; itemId: string }
  /** A consult: the asking Job's question row, and that Job. */
  | { kind: "consult"; questionId: string; jobId: string }
  /** The owner handed an update's conflicts to Stem. */
  | { kind: "stem"; pluginId: string }
  /** A plugin's newer version, read because the workspace set Stem to read release notes. */
  | { kind: "notes"; pluginId: string }
  /** The code of a built page, for the person who had it open: not a start by hand, as it may run when the page opens. */
  | { kind: "page"; pageId: string }
) & { depth: number };

export const ROOT_KINDS = ["user", "chat", "schedule", "event", "poll", "webhook"] as const;
export type RootKind = (typeof ROOT_KINDS)[number];
export const ROOT_STATES = ["going", "paused", "stopped"] as const;
export type RootState = (typeof ROOT_STATES)[number];

/**
 * A root cause: a person's start or write, a chat message, a schedule fire, a poll
 * item. Every Job it leads to counts here (`Engine.createJob`, with the row locked), and each
 * time `jobs - counted_from` reaches the workspace's checkpoint the root pauses and asks a
 * person: approved, it goes on (`counted_from` moves up); "don't ask again" (`dont_ask`) ends its
 * checkpoints; declined, it stops for good.
 */
export const roots = pgTable(
  "roots",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    kind: text("kind", { enum: ROOT_KINDS }).notNull(),
    // The run it started from: a chat's run, or its first Job. Its Approval is asked on it.
    runId: text("run_id"),
    jobs: integer("jobs").notNull().default(0),
    // The Jobs counted when it last went on: the next checkpoint is `checkpoint` Jobs further.
    countedFrom: integer("counted_from").notNull().default(0),
    state: text("state", { enum: ROOT_STATES }).notNull().default("going"),
    dontAsk: boolean("dont_ask").notNull().default(false),
    // Stopped by a declined checkpoint: the Job it was asked on (`settleRoot`). What its stop tells of is told only to who may
    // read that Job (`take-next.ts` `decline`); no foreign key, so that Job deleted, it is told to nobody.
    declinedJobId: text("declined_job_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // The roots a run started: a chat keeps its record while one of them is live (`retention/records.ts`).
    index("roots_run_idx")
      .on(t.runId)
      .where(sql`${t.runId} is not null`),
    index("roots_paused_idx")
      .on(t.ownerId)
      .where(sql`${t.state} = 'paused'`),
    oneOf(t.kind, ROOT_KINDS),
    oneOf(t.state, ROOT_STATES),
  ],
);

/** The workspace's settings, one row per workspace (none: the defaults). */
export const workspaceSettings = pgTable(
  "workspace_settings",
  {
    workspaceId: text("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // How many Jobs of one root cause go before a person is asked.
    checkpoint: integer("checkpoint").notNull().default(100),
    // Strict permissions: remembered choices also hold only for the versions they were given for (`agents/tool-ask.ts`).
    strictPermissions: boolean("strict_permissions").notNull().default(false),
    // The IANA time zone budgets' days and months are counted in (null: UTC).
    budgetTimeZone: text("budget_time_zone"),
    /** The manager who set Stem to read plugins' release notes (`plugins/release-notes-job.ts`); null: off. */
    releaseNotesBy: text("release_notes_by").references(() => user.id, { onDelete: "set null" }),
  },
  (t) => [check("workspace_settings_checkpoint_range", sql`${t.checkpoint} between 1 and 100000`)],
);

/** What a budget holds: the workspace's work, an agent's (Stem too), or a trigger's Jobs. */
export const BUDGET_SCOPES = ["workspace", "agent", "trigger"] as const;
export type BudgetScope = (typeof BUDGET_SCOPES)[number];
export const BUDGET_PERIODS = ["day", "month"] as const;
export type BudgetPeriod = (typeof BUDGET_PERIODS)[number];
/** The budget that holds a waiting poll item or table change, as a step's mark names one (`PendingAction.by`): whose, and its period. */
export type ItemHolder = { scope: BudgetScope; id?: string; period: BudgetPeriod };
const LIMIT_KINDS = ["budget", "jobLimit"] as const;

/**
 * A budget or a limit per Job a person set (`spending/limits.ts`). No row is the default, read at
 * use; an amount of null is "none". Amounts in cents.
 */
export const spendingLimits = pgTable(
  "spending_limits",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: LIMIT_KINDS }).notNull(),
    scope: text("scope", { enum: BUDGET_SCOPES }).notNull(),
    agentId: text("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    // No key to triggers: a deleted trigger's budget still holds its Jobs until its reset (`ends_at`).
    triggerId: text("trigger_id"),
    // A budget's; a limit per Job has none.
    period: text("period", { enum: BUDGET_PERIODS }),
    amountCents: bigint("amount_cents", { mode: "number" }),
    setBy: text("set_by").references(() => user.id, { onDelete: "set null" }),
    // A deleted trigger's budget: the trigger's name, and the end of the period it was deleted in, when it stops holding.
    name: text("name"),
    endsAt: timestamp("ends_at", { withTimezone: true }),
  },
  (t) => [
    unique("spending_limits_subject_key").on(t.workspaceId, t.kind, t.scope, t.agentId, t.triggerId).nullsNotDistinct(),
    check(
      "spending_limits_shape",
      sql`(${t.kind} = 'budget') = (${t.period} is not null) and (${t.scope} = 'agent') = (${t.agentId} is not null) and (${t.scope} = 'trigger') = (${t.triggerId} is not null) and ${t.amountCents} >= 0 and not (${t.scope} = 'workspace' and ${t.period} = 'day')`,
    ),
    oneOf(t.kind, LIMIT_KINDS),
    oneOf(t.scope, BUDGET_SCOPES),
    oneOf(t.period, BUDGET_PERIODS),
  ],
);

/** A budget's scopes, and `jobLimit`: a source whose Jobs share one item at their limit per Job. */
const SPENDING_SCOPES = [...BUDGET_SCOPES, "jobLimit"] as const;

/**
 * What one budget spent in one period, or a limit per Job's source, with no period. Written at
 * runtime in its workspace's scope, a default nobody set included. It names what it counts by value,
 * with no key to the limit, the agent or the trigger, and the Inbox items about it hang on it
 * (`questions.spending_id`). Spend in millionths of a dollar, top-ups in cents.
 */
export const spending = pgTable(
  "spending",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    scope: text("scope", { enum: SPENDING_SCOPES }).notNull(),
    agentId: text("agent_id"),
    triggerId: text("trigger_id"),
    // A limit per Job's source when it is a run: a workflow run, or the Job.
    runId: text("run_id"),
    // An agent's or a trigger's: which of its periods, a day or a month, as both are kept. None for
    // the workspace's month and a limit per Job's source.
    period: text("period", { enum: BUDGET_PERIODS }),
    periodStart: timestamp("period_start", { withTimezone: true }),
    periodEnd: timestamp("period_end", { withTimezone: true }),
    settledMicros: bigint("settled_micros", { mode: "number" }).notNull().default(0),
    reachedAt: timestamp("reached_at", { withTimezone: true }),
    topUpCents: bigint("top_up_cents", { mode: "number" }).notNull().default(0),
    toppedUpBy: text("topped_up_by").references(() => user.id, { onDelete: "set null" }),
    muted: boolean("muted").notNull().default(false),
  },
  (t) => [
    unique("spending_period_key").on(t.workspaceId, t.scope, t.agentId, t.triggerId, t.runId, t.period, t.periodStart).nullsNotDistinct(),
    index("spending_period_end_idx").on(t.periodEnd),
    oneOf(t.scope, SPENDING_SCOPES),
    oneOf(t.period, BUDGET_PERIODS),
  ],
);

/**
 * A model call under way, its worst case reserved against the spending row of the period it counts
 * in (`spending/reservations.ts`): summed at use with the row's settled spend, so concurrent calls
 * can't pass a budget together. Its step by value, with no key to a run's rows; `connection`: the
 * process making the call. Deleted when the call is recorded, and when its process is gone.
 */
export const spendingReservations = pgTable(
  "spending_reservations",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // Null for a call no budget holds: the row only says that it is under way (`workspace/at-work.ts`).
    spendingId: text("spending_id").references(() => spending.id, { onDelete: "cascade" }),
    stepRunId: text("step_run_id").notNull(),
    connection: text("connection").notNull(),
    micros: bigint("micros", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("spending_reservations_spending_idx").on(t.spendingId), index("spending_reservations_step_idx").on(t.stepRunId)],
);

/**
 * One metered model call, or the calls a CLI's report summed, priced when it ended
 * (`spending/ledger.ts`) and never again: a row recorded before protocol 50 priced its report as one
 * call, and keeps that cost. Kept by value, with no key to runs, agents or triggers, so run
 * retention and deletions never lower a period's spend. Tokens in the four kinds a price has (input
 * uncached), costs in millionths of a dollar.
 */
export const spendingCalls = pgTable(
  "spending_calls",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // When the call started: it counts in that period.
    at: timestamp("at", { withTimezone: true }).notNull(),
    runId: text("run_id").notNull(),
    stepRunId: text("step_run_id").notNull(),
    harnessId: text("harness_id"),
    model: text("model").notNull(),
    // The agent and the trigger, as they were named then.
    agentId: text("agent_id"),
    agentName: text("agent_name"),
    triggerId: text("trigger_id"),
    triggerName: text("trigger_name"),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }).notNull(),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }).notNull(),
    // Of the cache writes, those kept an hour.
    cacheWrite1hTokens: bigint("cache_write_1h_tokens", { mode: "number" }).notNull(),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
    costMicros: bigint("cost_micros", { mode: "number" }).notNull(),
    // Priced at the dearest rates: the model has no price.
    priceNotSet: boolean("price_not_set").notNull().default(false),
    // The provider reported no usage: counted from the size of what was sent and received.
    estimated: boolean("estimated").notNull().default(false),
    // Through a runner's plan login: subscription use, not money charged.
    planLogin: boolean("plan_login").notNull().default(false),
    // On a person's own subscription: costs nothing and counts toward no budget.
    personal: boolean("personal").notNull().default(false),
    // A personal call's subscriber and enrollment, from its step's placement when it was recorded: never
    // inferred later. Null on an older call (its person unknown) and once its person is deleted. The
    // enrollment is no foreign key: a removed or replaced one keeps its calls.
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    enrollmentId: text("enrollment_id"),
    // Its tokens at the prices it was priced at, whoever pays: list prices for a CLI's calls, which no manager's price
    // changes (`cost_micros` is what it counts toward budgets). Null on an older personal call.
    valueMicros: bigint("value_micros", { mode: "number" }),
    // The provider whose prices it took (`anthropic` for Claude Code, `openai` for Codex); null when it couldn't be told.
    provider: text("provider"),
  },
  (t) => [
    index("spending_calls_workspace_at_idx").on(t.workspaceId, t.at),
    index("spending_calls_run_idx").on(t.runId),
    check("spending_calls_personal_attribution", sql`(${t.enrollmentId} is null) or ${t.personal}`),
  ],
);

/**
 * A model's prices a manager set on a harness (`spending/prices.ts`), read at use: four rates in
 * millionths of a dollar per million tokens, or `free`, an endpoint that doesn't charge. No row:
 * the list price.
 */
export const modelPrices = pgTable(
  "model_prices",
  {
    harnessId: text("harness_id")
      .notNull()
      .references(() => harnesses.id, { onDelete: "cascade" }),
    model: text("model").notNull(),
    free: boolean("free").notNull().default(false),
    inputMicros: bigint("input_micros", { mode: "number" }),
    outputMicros: bigint("output_micros", { mode: "number" }),
    cacheReadMicros: bigint("cache_read_micros", { mode: "number" }),
    cacheWriteMicros: bigint("cache_write_micros", { mode: "number" }),
    setBy: text("set_by").references(() => user.id, { onDelete: "set null" }),
  },
  (t) => [
    primaryKey({ columns: [t.harnessId, t.model] }),
    check(
      "model_prices_rates",
      sql`${t.free} or coalesce(${t.inputMicros} >= 0 and ${t.outputMicros} >= 0 and ${t.cacheReadMicros} >= 0 and ${t.cacheWriteMicros} >= 0, false)`,
    ),
  ],
);

export const runs = pgTable(
  "runs",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    // A workflow run has its workflow and version; a Job (`source: "agent"`) has its agent (null
    // once deleted), its trigger and its own definition.
    source: text("source", { enum: RUN_SOURCES }).notNull().default("workflow"),
    workflowId: text("workflow_id").references(() => workflows.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    // A Job outlives its agent: deleting the agent clears the link and keeps the name it had then.
    agentId: text("agent_id").references(() => agents.id, { onDelete: "set null" }),
    agentName: text("agent_name"),
    triggerId: text("trigger_id").references((): AnyPgColumn => triggers.id, { onDelete: "set null" }),
    // The trigger the Job was made from, as it was named then, kept once the trigger is deleted (no key):
    // its calls still count toward that trigger's budget. And its limit per Job, written when the trigger
    // is deleted; none: read at use.
    jobTriggerId: text("job_trigger_id"),
    jobTriggerName: text("job_trigger_name"),
    jobLimitCents: bigint("job_limit_cents", { mode: "number" }),
    // Started by a Private workflow: its steps may run its person's own private agents (`workflowAgent`). Written at the start, never after.
    privateStart: boolean("private_start").notNull().default(false),
    def: jsonb("def").$type<WorkflowDef>(),
    snapshot: jsonb("snapshot").$type<AgentSnapshot>(),
    remembered: jsonb("remembered").$type<RememberedPermissions>().notNull().default({ allow: [], deny: [] }),
    cause: jsonb("cause").$type<JobCause>(),
    // A polled item's Job: the item's id, kept by the database, which the content sweep reads across workspaces (SYSTEM) instead of `cause`.
    causeItemId: text("cause_item_id").generatedAlwaysAs(sql`"cause"->>'itemId'`),
    // A Job's root cause (`roots`); a chat's moves to each message of the owner. Null for a workflow run.
    rootId: text("root_id").references(() => roots.id),
    // A Job's token for the Job endpoint (`platform/token.ts`): its hash and its sealed form, never the token.
    tokenHash: text("token_hash").unique(),
    tokenSealed: text("token_sealed"),
    status: text("status", { enum: RUN_STATUSES }).notNull(),
    trigger: jsonb("trigger").$type<RunTrigger>().notNull().default({ type: "manual" }),
    error: text("error"),
    // The trace the run was created in (a scheduler tick, a request): to find its telemetry.
    traceId: text("trace_id"),
    // A Job's `engine.job` span, in that trace: every later span of the Job is its child (`inJobTrace`).
    spanId: text("span_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    // A failure seen to (`jobs/failures.ts`): when and by whom (its person, or a manager of its workspace). Its status stays failed.
    failureAcknowledgedAt: timestamp("failure_acknowledged_at", { withTimezone: true }),
    failureAcknowledgedBy: text("failure_acknowledged_by").references(() => user.id, { onDelete: "set null" }),
    // When retention last removed its content: what the run held before then is gone, its record stays.
    contentRemovedAt: timestamp("content_removed_at", { withTimezone: true }),
    // When the Job first received outside text (`engine/steering.ts`): from then on it asks before every change. Written once.
    steeredAt: timestamp("steered_at", { withTimezone: true }),
    // Whether only consults' answers steered it (`markSteered`): any other outside text clears it. Its agent's
    // `keepsOwnSettings` then lets its tools keep their own settings (`toolsAskAlways`).
    steeredByConsult: boolean("steered_by_consult").notNull().default(false),
    // Whether it used a table only managers open (`engine/managers-mark.ts`): from then on only managers read it. Never cleared.
    managersOnly: boolean("managers_only").notNull().default(false),
    // The conversation the run is in (`workspace/access.ts`), written once at its creation: a chat's own id, its asker's
    // for a consulted run, null for a run of the workspace's. Deleting the conversation deletes what it consulted.
    conversationId: text("conversation_id").references((): AnyPgColumn => runs.id, { onDelete: "cascade" }),
    // When its person shared the conversation; null while it is theirs alone. Read on the conversation's own row.
    sharedAt: timestamp("shared_at", { withTimezone: true }),
    // How many times the conversation was shared or stopped (`workspace/sharing.ts`), on its own row: what a request to do
    // either is about, and what `step_runs.share_version` is compared with.
    shareVersion: integer("share_version").notNull().default(0),
    // What its agent was made of as its person last wrote there, as one hash (`engine/agent-print.ts`); null until they do.
    agentPrint: text("agent_print"),
    // Since when its agent owes a turn to a setup step that was done (`Chats.wakeChat`): written with the step, gone once
    // the wake is, its agent read the setup itself, or its person chose another harness. A step done while a turn runs is
    // told at that turn's end.
    setupWakeAt: timestamp("setup_wake_at", { withTimezone: true }),
    // When its person took its setup out of their Inbox ("Not now"); gone once its agent asks for something new (`platform/setup-inbox.ts`).
    setupPostponedAt: timestamp("setup_postponed_at", { withTimezone: true }),
    // The failed Job this one runs again (`jobs/rerun.ts`): one Job at most per failed Job, kept when that one goes.
    rerunOf: text("rerun_of").references((): AnyPgColumn => runs.id, { onDelete: "set null" }),
    // Until when its person lets it go past their own plan limits (`Engine.continuePastPlanLimit`): the reset it waited for.
    planOverrideUntil: timestamp("plan_override_until", { withTimezone: true }),
    // What a case run was stopped at (`Engine.stopCase`): content, which nobody is asked about.
    wouldHave: jsonb("would_have").$type<WouldHave>(),
    // What was checked of its result, and what its agent says (`jobs/proof.ts`): a few records, its claims content.
    proof: jsonb("proof").$type<JobProof[]>(),
  },
  (t) => [
    uniqueIndex("runs_rerun_of_idx").on(t.rerunOf),
    // The few Jobs run again, by trigger: what a trigger's Jobs per hour count (`rerunsSince`).
    index("runs_reruns_idx")
      .on(t.triggerId, t.createdAt)
      .where(sql`${t.rerunOf} is not null`),
    // The few conversations whose agent owes that turn: what the scheduler looks through.
    index("runs_setup_wake_idx")
      .on(t.setupWakeAt)
      .where(sql`${t.setupWakeAt} is not null`),
    index("runs_workflow_idx").on(t.workflowId, t.createdAt),
    index("runs_conversation_idx").on(t.conversationId),
    // The shared conversations, few among the runs.
    index("runs_shared_idx")
      .on(t.workspaceId)
      .where(sql`${t.sharedAt} is not null`),
    // A chat is a conversation from its creation: one without a pointer would be read as the workspace's. A workflow's
    // chat (its trigger is in its version) and a consulted run are the tests' (`rpc/run-controls.test.ts`).
    check(
      "runs_chat_conversation_check",
      sql`${t.source} <> 'agent' or ${t.def} #>> '{trigger,field,type}' is distinct from 'chat' or ${t.conversationId} is not null`,
    ),
    // The runs whose content retention hasn't removed: what its sweep looks through.
    index("runs_content_idx")
      .on(t.finishedAt)
      .where(sql`${t.contentRemovedAt} is null`),
    // The ended runs, oldest first: what the sweep of records past the Audit's period looks through.
    index("runs_finished_idx")
      .on(t.finishedAt)
      .where(sql`${t.finishedAt} is not null`),
    index("runs_agent_idx").on(t.agentId, t.createdAt),
    index("runs_status_idx").on(t.status),
    index("runs_root_idx").on(t.rootId),
    // The Jobs a change started, by its event (`pages/timeline-read.ts`): a row taken again keeps its earlier ones.
    index("runs_cause_event_idx")
      .on(sql`(${t.cause}->>'eventId')`)
      .where(sql`${t.cause}->>'eventId' is not null`),
    // A person's runs in a workspace, newest first (`runs.list`, read backwards, and its cursor).
    index("runs_owner_idx").on(t.ownerId, t.workspaceId, t.createdAt, t.id),
    // A workspace's runs, newest first, who may read each checked on the way (`jobs.list`).
    index("runs_workspace_idx").on(t.workspaceId, t.createdAt, t.id),
    oneOf(t.source, RUN_SOURCES),
    oneOf(t.status, RUN_STATUSES),
  ],
);

/** What a case holds: a poll item, a webhook delivery or a table change, as its Job was given it. */
export type CaseInput = Extract<KeptInput, { kind: "poll" | "webhook" | "event" }>;

/**
 * A Job's input a person kept, to check a change of its agent against (`jobs/cases.ts`): a copy, so it outlives the Job's
 * content, but never past `content_until`, when that content would go (`retention/cases.ts`).
 */
export const cases = pgTable(
  "cases",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    input: jsonb("input").$type<CaseInput>().notNull(),
    // Computed when kept, never typed. Content, as the note is.
    title: text("title").notNull(),
    note: text("note"),
    // Its Job's record deleted, it goes too: a content period may be longer than the record's.
    sourceRunId: text("source_run_id").references(() => runs.id, { onDelete: "cascade" }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    contentUntil: timestamp("content_until", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("cases_workspace_idx").on(t.workspaceId),
    index("cases_agent_idx").on(t.agentId, t.createdAt),
    // One case at most per Job.
    uniqueIndex("cases_source_run_idx").on(t.sourceRunId),
    index("cases_content_until_idx").on(t.contentUntil),
  ],
);

/**
 * What a private conversation read of its person's other things with the same agent (`workspace/private-reads.ts`).
 * `source`: the id of another conversation; `memory`, their private memory with the agent; `triggers`, their private triggers; `before` for a conversation that began before this was kept;
 * `account:` and the name of a server its person's private account was used on;
 * `ran-on:` and a runner's id, one the conversation left, which keeps a copy of it. It has no key,
 * so what was read still counts once that conversation is erased: what this one quoted of it stays.
 */
export const conversationReads = pgTable(
  "conversation_reads",
  {
    conversationId: text("conversation_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.source] })],
);

/**
 * The restricted items a run used (`access/check.ts`): reading the run takes View on each of them too, but for its own
 * conversation's person. Written in the transaction of its first use, before what it read comes back, and never removed.
 */
export const runLimits = pgTable(
  "run_limits",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    itemType: text("item_type", { enum: ACCESS_KINDS }).notNull(),
    itemId: text("item_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.itemType, t.itemId] }), oneOf(t.itemType, ACCESS_KINDS)],
);

/**
 * The repositories a Job opened with `checkout_repository` (`git/open.ts`): its Git gateway serves it these alone, while it runs,
 * each with the tool that opened it (`git/gateway.ts`). `repository`: `owner/name`, lowercased. `bytes`: what the gateway has
 * streamed this Job from it, counted against the Job's limit. `mark`: the tool's address and sign-in when it was opened
 * (`toolMark`): a fetch once either changed is refused until the Job opens it again.
 */
export const jobRepositories = pgTable(
  "job_repositories",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    repository: text("repository").notNull(),
    toolId: text("tool_id")
      .notNull()
      .references(() => tools.id, { onDelete: "cascade" }),
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
    mark: text("mark").notNull(),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull().defaultNow(),
    /** Not public when it was opened (or its visibility unknown): its Job's sessions are narrowed (`git/narrow.ts`) for the rest of the Job. */
    private: boolean("private").notNull().default(false),
    /** Stored before its runner was asked to narrow the session, and until it says it did: the gateway doesn't serve it meanwhile. */
    pending: boolean("pending").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.runId, t.repository] }), index("job_repositories_tool_idx").on(t.toolId)],
);

// A Job that holds private code (`git/narrow.ts`): kept apart from the repositories it opened, which go with their tool, so
// its sessions stay narrowed for the rest of the Job whatever happens to that tool.
export const jobNarrowings = pgTable("job_narrowings", {
  runId: text("run_id")
    .primaryKey()
    .references(() => runs.id, { onDelete: "cascade" }),
  narrowedAt: timestamp("narrowed_at", { withTimezone: true }).notNull().defaultNow(),
  /** A runner said it narrowed the Job's session (`narrowJob`): what its page says. */
  confirmed: boolean("confirmed").notNull().default(false),
});

// A push a Job's git sent to its gateway, staged until `publish_branch` sends it or the Job pushes that branch again
// (`git/push.ts`). Its objects are one pack in the file store, under the Job's id and this row's; the summary is the server's
// own reading of them, for the card.
export const stagedPushes = pgTable(
  "staged_pushes",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    /** Its run's: whose organization its pack counts in (`dispand_staged_push_usage`), read once its run is gone too. */
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** `owner/name` as the gateway keys it (`job_repositories`). */
    repository: text("repository").notNull(),
    /** The tool whose credential read the host's tips: the one that opened the repository. */
    toolId: text("tool_id")
      .notNull()
      .references(() => tools.id, { onDelete: "cascade" }),
    /** Its credential then (`toolMark`): publishing needs the same, as a checkout grant's fetches do. */
    mark: text("mark").notNull(),
    /** Without `refs/heads/`. */
    branch: text("branch").notNull(),
    /** The branch's tip on the host when it was staged; null for a new branch. Publishing lands only on that tip. */
    oldSha: text("old_sha"),
    newSha: text("new_sha").notNull(),
    /** What the summary counts from: the old tip, or the default branch's a new branch grew from; null for neither. */
    base: text("base"),
    summary: jsonb("summary").$type<PushSummary>().notNull(),
    bytes: integer("bytes").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("staged_pushes_branch").on(t.runId, t.repository, t.branch), index("staged_pushes_tool_idx").on(t.toolId)],
);

/**
 * A branch Dispand published (`git/publish.ts`): the commit it last pushed there, the agent whose Job did, and the pull request
 * it opened from it. Kept past that Job: a later Job of the same agent may update the branch, only while it is still at `sha`.
 */
export const publishedBranches = pgTable(
  "published_branches",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** The tool whose credential pushed it. */
    toolId: text("tool_id")
      .notNull()
      .references(() => tools.id, { onDelete: "cascade" }),
    /** `owner/name` as the gateway keys it (`job_repositories`). */
    repository: text("repository").notNull(),
    /** Without `refs/heads/`. */
    branch: text("branch").notNull(),
    /** The agent whose Job last published it; null for a Job of no agent. */
    agentId: text("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    /** That Job, while its record lasts. */
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    /** The commit Dispand last pushed to it. */
    sha: text("sha").notNull(),
    /** The pull request Dispand opened from it, by number. */
    pullRequest: integer("pull_request"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("published_branches_branch").on(t.toolId, t.repository, t.branch),
    index("published_branches_workspace_idx").on(t.workspaceId),
    index("published_branches_agent_idx").on(t.agentId),
    index("published_branches_run_idx").on(t.runId),
  ],
);

/** Where a Job's helper is (`HelperStatus`). */
export const HELPER_STATUSES = ["running", "completed", "failed", "stopped"] as const satisfies readonly HelperStatus[];

// A helper a Job's CLI started inside one of its sessions (Claude Code's `Agent`), as its runner reported it (`engine/helpers.ts`):
// part of the Job, read by whoever may read the Job (`jobs.helpers`), and removed with its content.
export const jobHelpers = pgTable(
  "job_helpers",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    stepRunId: text("step_run_id")
      .notNull()
      .references(() => stepRuns.id, { onDelete: "cascade" }),
    /** The CLI's id for it, and for the helper that started it: one of the same step's, or none. */
    key: text("key").notNull(),
    parentKey: text("parent_key"),
    status: text("status", { enum: HELPER_STATUSES }).notNull(),
    description: text("description").notNull().default(""),
    prompt: text("prompt").notNull().default(""),
    /** The end of what it wrote (`MAX_HELPER_TEXT`). */
    text: text("text").notNull().default(""),
    toolCalls: integer("tool_calls").notNull().default(0),
    durationMs: integer("duration_ms").notNull().default(0),
    /** Its own tokens, per model: what its page prices. Its Job's spending already counts them. */
    usage: jsonb("usage").$type<ModelUsage[]>().notNull().default([]),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("job_helpers_key").on(t.stepRunId, t.key), index("job_helpers_run_idx").on(t.runId), oneOf(t.status, HELPER_STATUSES)],
);

export const SCHEDULE_FIRE_STATUSES = ["started", "skipped-overlap", "refused"] as const;
export type ScheduleFireStatus = (typeof SCHEDULE_FIRE_STATUSES)[number];
export const TRIGGER_KINDS = ["manual", "schedule", "primitive", "poll", "webhook"] as const;
/** The signature checks a webhook trigger can make (`triggers/signatures.ts`). */
export const WEBHOOK_SIGNATURES = ["github", "stripe", "standard", "hmac"] as const;
export type WebhookSignature = (typeof WEBHOOK_SIGNATURES)[number];
export type TriggerKind = (typeof TRIGGER_KINDS)[number];
export const TRIGGER_CONCURRENCIES = ["parallel", "one-at-a-time"] as const;
export type TriggerConcurrency = (typeof TRIGGER_CONCURRENCIES)[number];
/** Who a trigger is open to (`openTrigger`, `triggers/access.ts`): its owner alone, everyone who may open its workspace, or whom its list names (`access_grants`). */
export const TRIGGER_ACCESS = ["private", "workspace", "custom"] as const;
export type TriggerAccess = (typeof TRIGGER_ACCESS)[number];

/**
 * A poll's walk under way: `{{lastPoll}}` as it was when the walk began (every page runs that one
 * query), when it began (its items' `first_seen`), and the server's token for the next page (null:
 * the walk starts over from its first page: its continuation changed, a page failed, the server
 * cut its result short or its token was refused). `cutShort`: its polls in a row that were cut short and found nothing new
 * (in a first walk, whatever they found: at 3, it fails until one is whole). `tokenLost`: a token kept from one poll
 * to the next failed, so the walk's next polls don't wait for the interval: how many have not so far.
 */
export type PollCursor = { lastPoll: string; startedAt: string; token: string | null; cutShort?: number; tokenLost?: number };

/** What a webhook trigger's list filtered since it last changed: how many and the last time, by event name ("" for no name). */
export type WebhookFiltered = Record<string, { count: number; at: string }>;

/** What makes an agent work: each firing creates a Job. A schedule's next fire is claimed by the scheduler. */
export const triggers = pgTable(
  "triggers",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: TRIGGER_KINDS }).notNull(),
    enabled: boolean("enabled").notNull().default(true),
    name: text("name").notNull(),
    // Who sees, reads, edits, starts and deletes it, and reads its Jobs: read through `openTrigger` only.
    access: text("access", { enum: TRIGGER_ACCESS }).notNull().default("workspace"),
    // Who opened its use of a private account (`privateUseAfter`, `triggers/private-use.ts`): its Jobs and polls use theirs, while they are
    // still its owner (`ownTrigger`, `runners/grants.ts`). Null: none is used.
    privateOpenedBy: text("private_opened_by").references(() => user.id, { onDelete: "set null" }),
    // The private accounts their page or card showed as they opened it, of those still theirs on a tool it used then: each one's tool (`tools.id`) and
    // sign-in (`tool_sign_ins.id`). It uses no other (`covers`).
    privateOpenedFor: jsonb("private_opened_for").$type<string[]>().notNull().default([]),
    // Added to the Job's prompt for this trigger.
    instructions: text("instructions").notNull().default(""),
    concurrency: text("concurrency", { enum: TRIGGER_CONCURRENCIES }).notNull().default("parallel"),
    // A primitive or poll trigger's most Jobs in an hour; an event or item past it waits (deferred).
    rateCap: integer("rate_cap").notNull().default(60),
    config: jsonb("config").$type<TriggerConfig>().notNull(),
    // Whether it keeps a Take next list: work under SYSTEM finds lists by it, never by the JSON.
    takes: boolean("takes").generatedAlwaysAs(sql`"config" ? 'take'`),
    // What each Job must leave behind (`engine/done-when.ts`); a Job keeps the copy it started with in its run's trigger.
    doneWhen: jsonb("done_when").$type<DoneWhen>(),
    // Set for schedules, with the meaning they have on `schedules`. For a poll: when the next poll
    // is due, and when its baseline was recorded (null: the next poll is its baseline). For a table
    // change: when it began watching, by the database's clock (null: before this was kept, so any change).
    nextFireAt: timestamp("next_fire_at", { withTimezone: true }),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    // A poll walking its tool's continuation: where the walk is (null between walks).
    pollCursor: jsonb("poll_cursor").$type<PollCursor>(),
    // A plugin's trigger (`plugins/`): its plugin, its name there, the plugin's values of its fields and the ones its owner changed.
    pluginId: text("plugin_id").references((): AnyPgColumn => plugins.id, { onDelete: "set null" }),
    pluginComponent: text("plugin_component"),
    upstream: jsonb("upstream").$type<Record<string, unknown>>(),
    overridden: jsonb("overridden").$type<string[]>().notNull().default([]),
    // A webhook trigger's URL secret, as its SHA-256 (hex); null: no URL, it receives nothing. The secret itself is never kept.
    webhookSecretHash: text("webhook_secret_hash").unique(),
    // When its current URL was made.
    webhookUrlAt: timestamp("webhook_url_at", { withTimezone: true }),
    // A webhook trigger's signature check (`triggers/signatures.ts`): its preset, null for none, and the signing secret the
    // person typed, sealed with the trigger's id (`signingSecretAad`). Written by a person only (`triggers.setSignature`).
    webhookSignature: text("webhook_signature", { enum: WEBHOOK_SIGNATURES }),
    webhookSigningSecretSealed: text("webhook_signing_secret_sealed"),
    // The deliveries its event list filtered, counted by name (`countFiltered`).
    webhookFiltered: jsonb("webhook_filtered").$type<WebhookFiltered>().notNull().default({}),
    // A schedule kept on the workspace's model key: its Jobs never use its owner's subscription (`runners/grants.ts`, `ownershipAfter`).
    workspaceKey: boolean("workspace_key").notNull().default(false),
    // Who changed it last (a Job's change: its approver, else its person), for its owner to see; null once they are deleted.
    changedBy: text("changed_by").references(() => user.id, { onDelete: "set null" }),
    // On hold since (null: not held), beside `enabled`: it goes on listening, and what arrives waits (`Scheduler.room`).
    heldAt: timestamp("held_at", { withTimezone: true }),
    // The person who held it, or approved an agent's proposal to; null when its own agent held it, or once they are deleted.
    heldBy: text("held_by").references(() => user.id, { onDelete: "set null" }),
    // Its own agent held it, unasked: only then may that agent release it unasked. Apart from `heldBy`, which a person's deletion clears.
    heldByAgent: boolean("held_by_agent").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("triggers_agent_idx").on(t.agentId),
    index("triggers_due_idx")
      .on(t.nextFireAt)
      .where(sql`${t.enabled}`),
    oneOf(t.kind, TRIGGER_KINDS),
    oneOf(t.access, TRIGGER_ACCESS),
    oneOf(t.concurrency, TRIGGER_CONCURRENCIES),
    oneOf(t.webhookSignature, WEBHOOK_SIGNATURES),
  ],
);

/** One due time of a schedule trigger, once, like `schedule_fires` for workflows. */
export const triggerFires = pgTable(
  "trigger_fires",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    triggerId: text("trigger_id")
      .notNull()
      .references(() => triggers.id, { onDelete: "cascade" }),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
    status: text("status", { enum: SCHEDULE_FIRE_STATUSES }).notNull(),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    message: text("message"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique().on(t.triggerId, t.scheduledFor),
    // A run deleted past the Audit's period clears or cascades through this column (`retention/records.ts`): indexed, so it reads no whole table.
    index("trigger_fires_run_idx")
      .on(t.runId)
      .where(sql`${t.runId} is not null`),
    oneOf(t.status, SCHEDULE_FIRE_STATUSES),
  ],
);

/** A schedule-triggered workflow's next fire; the scheduler claims due rows. */
export const schedules = pgTable(
  "schedules",
  {
    workflowId: text("workflow_id")
      .primaryKey()
      .references(() => workflows.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    cron: text("cron").notNull(),
    // Kept on the workspace's model key: its runs never use its owner's subscription (`runners/grants.ts`, `ownershipAfter`).
    workspaceKey: boolean("workspace_key").notNull().default(false),
    timezone: text("timezone").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    nextFireAt: timestamp("next_fire_at", { withTimezone: true }).notNull(),
    // Fires after this were not looked at yet: a catch-up fires once for the latest in (last_checked_at, now].
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("schedules_due_idx").on(t.nextFireAt)],
);

/** One due time of a schedule, once: what it did (the unique key keeps a time from firing twice). */
export const scheduleFires = pgTable(
  "schedule_fires",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    workflowId: text("workflow_id")
      .notNull()
      .references(() => workflows.id, { onDelete: "cascade" }),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
    status: text("status", { enum: SCHEDULE_FIRE_STATUSES }).notNull(),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    message: text("message"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique().on(t.workflowId, t.scheduledFor),
    // A run deleted past the Audit's period clears or cascades through this column (`retention/records.ts`): indexed, so it reads no whole table.
    index("schedule_fires_run_idx")
      .on(t.runId)
      .where(sql`${t.runId} is not null`),
    oneOf(t.status, SCHEDULE_FIRE_STATUSES),
  ],
);

/** One node of a run: the trigger or a step. A node with a session has one harness session. */
export const stepRuns = pgTable(
  "step_runs",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    nodeId: text("node_id").notNull(),
    // Which pass of a loop's body this row is (0 outside loops).
    iteration: integer("iteration").notNull().default(0),
    status: text("status", { enum: STEP_STATUSES }).notNull(),
    sessionId: text("session_id").unique(),
    // A chat override belongs only to its step. A live session adopts a pending change on the next message.
    chatSelection: jsonb("chat_selection").$type<ChatSelection & { pending?: true }>(),
    // The harness as it was when the session started, so an edit doesn't move a running session.
    harness: jsonb("harness").$type<Harness>(),
    runnerId: text("runner_id"),
    // What the session was started with; resent with the CLI session id to resume it.
    start: jsonb("start").$type<StartParams>(),
    // When the start (or the last resume) reached the session: a runner's receipt of it (protocol 43), the
    // cloud runner's own write of it. Null: not received.
    startDeliveredAt: timestamp("start_delivered_at", { withTimezone: true }),
    // The connection a cloud session's start was written on (the cloud runner's own, one per process): a
    // session missing from that runner's list at boot whose start went on it isn't lost. Null: not known, or a
    // runner's session (its receipts decide).
    startConnection: text("start_connection"),
    // When the session last reported something (any event but an error): proof its start arrived.
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }),
    // When the interactive turn became idle; reconnect traffic keeps this deadline.
    idleSince: timestamp("idle_since", { withTimezone: true }),
    cliSessionId: text("cli_session_id"),
    // The conversation's `runs.share_version` when its session began, kept by every resume; a consulted run's is its
    // asker's. Behind it, what the session holds is from before the conversation was last shared or stopped, or (-1) before its
    // person's private account on a tool, or its agent's use of it, ended (`renewChats`).
    shareVersion: integer("share_version").notNull().default(0),
    // A reopened chat waits for the former process; kept until the new start is written.
    // `drained`: its runner paused the turn at a safe point as it stopped (protocol 63), which the resume's prompt says.
    resumeAfterSession: jsonb("resume_after_session").$type<{ sessionId: string; ended: boolean; drained?: true }>(),
    // Its `ended`, kept by the database: what work across workspaces (SYSTEM) reads, never the JSON column.
    resumeEnded: boolean("resume_ended").generatedAlwaysAs(sql`("resume_after_session"->>'ended')::boolean`),
    // Highest runner seq handled for this session: replays (at-least-once delivery) are dropped.
    eventSeq: bigint("event_seq", { mode: "number" }).notNull().default(0),
    // A runner session's input numbers (protocol 43, `cli-harness.ts`), which a new session id starts
    // again: the last one given out, the highest its runner receipted, and its current start's (null:
    // none numbered yet). Every number below the start's that was never received is retired.
    inputsNumbered: integer("inputs_numbered").notNull().default(0),
    inputsReceived: integer("inputs_received").notNull().default(0),
    startInput: integer("start_input"),
    // A lost runner session's start (`Delivery.unconfirm`): its resume carries again what that start carried
    // and every input numbered after it, received or not. Null once the resume's start is numbered.
    carryFrom: integer("carry_from"),
    // Its runner couldn't resume its CLI session (`cannot-resume`): its next session starts fresh, told the
    // conversation so far, until one starts (a resume after a lost runner keeps no `start.resumeCliSessionId` to tell).
    transcriptLost: boolean("transcript_lost").notNull().default(false),
    outputs: jsonb("outputs").$type<Record<string, string>>(),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    // An agent step's harness, whose slots it takes (`engine/slots.ts`); null for the other steps.
    harnessId: text("harness_id").references(() => harnesses.id, { onDelete: "set null" }),
    // What its agent's model rule chose for it, at its first slot request (`models/resolve.ts`): every later start of it reads this.
    matched: jsonb("matched").$type<Matched>(),
    // A rule's step waiting while every connection it matched was taken: those connections, in the rule's order. The first
    // of them a slot frees and that is still available is handed (`engine/slots.ts`), then pinned in `matched`.
    candidates: jsonb("candidates").$type<Waiting[]>(),
    // Holds one of its harness's slots: its session works on a turn, or is about to start.
    working: boolean("working").notNull().default(false),
    // Reported by the harness, independent of its slot; unknown until this session reports.
    turnStatus: text("turn_status", { enum: TURN_STATUSES }).notNull().default("unknown"),
    turnId: text("turn_id"),
    interruptible: boolean("interruptible").notNull().default(false),
    // Input accepted after this boundary keeps its slot when the interrupted turn ends.
    interruptAfterPosition: integer("interrupt_after_position"),
    codexInputId: text("codex_input_id"),
    // A personal chat: the owed input its last worker's start carried (the oldest owed when it carried nothing). While
    // that worker's turn has ended and it is the oldest still owed, no other worker starts for it (`Engine.workerSpent`);
    // her new message clears it.
    workerStartedFor: text("worker_started_for"),
    // Waiting for a slot since then, served by class, then oldest first; null when not queued.
    queuedAt: timestamp("queued_at", { withTimezone: true }),
    queueClass: text("queue_class", { enum: QUEUE_CLASSES }),
    // What it does once it holds a slot: set when queued (or handed one), cleared when done;
    // `recover()` replays it for a step handed a slot before the process stopped.
    pendingAction: jsonb("pending_action").$type<PendingAction>(),
    // Its `kind` (null: none) and why it is paused, kept by the database: what work across workspaces (SYSTEM) reads, never the JSON column.
    pendingKind: text("pending_kind")
      .$type<PendingAction["kind"]>()
      .generatedAlwaysAs(sql`"pending_action"->>'kind'`),
    pendingPaused: text("pending_paused")
      .$type<Paused>()
      .generatedAlwaysAs(sql`"pending_action"->>'paused'`),
    // Which credential its session runs on, chosen once when it is authorized (`runners/grants.ts`):
    // null until then; a personal one keeps its actor and enrollment, checked again at each use.
    placement: jsonb("placement").$type<Placement>(),
    // The native plugins its last start or resume named (`cli-harness.ts`), by id and their name then: ids and names only.
    nativePlugins: jsonb("native_plugins").$type<{ pluginId: string; name: string }[]>(),
    // Its runner session's tool permissions as that session last had them (`CliHarnessAdapter.narrowPermissions`):
    // its start's, narrowed by each update since. Server and action names only. Null: none stored yet.
    narrowed: jsonb("narrowed").$type<SessionToolPermissions[]>(),
    // The tokens its cloud session's model calls used, summed as the provider counted them (`cloud/runner.ts`):
    // input includes the cached part, read from or written to the cache. Null: no call reported any (a runner session).
    inputTokens: bigint("input_tokens", { mode: "number" }),
    outputTokens: bigint("output_tokens", { mode: "number" }),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }),
  },
  (t) => [
    unique().on(t.runId, t.nodeId, t.iteration),
    index("step_runs_queued_idx")
      .on(t.harnessId, t.queuedAt)
      .where(sql`${t.queuedAt} is not null`),
    index("step_runs_candidates_idx")
      .using("gin", t.candidates.op("jsonb_path_ops"))
      .where(sql`${t.queuedAt} is not null`),
    index("step_runs_idle_idx")
      .on(t.idleSince)
      .where(sql`${t.status} = 'running' and ${t.idleSince} is not null`),
    index("step_runs_working_idx")
      .on(t.harnessId)
      .where(sql`${t.working}`),
    // A runner's open steps (`Engine.reconcile` on each hello, `runnerRevoked`): never its whole history.
    index("step_runs_runner_open_idx")
      .on(t.runnerId)
      .where(sql`${t.status} in ('running', 'waiting')`),
    oneOf(t.status, STEP_STATUSES),
    oneOf(t.turnStatus, TURN_STATUSES),
    oneOf(t.queueClass, QUEUE_CLASSES),
    // A step holds a slot or waits for one, never both (`engine/slots.ts`); a queued step has its class.
    check("step_runs_working_not_queued", sql`not (${t.working} and ${t.queuedAt} is not null)`),
    check("step_runs_queued_with_class", sql`(${t.queuedAt} is null) = (${t.queueClass} is null)`),
  ],
);

/** Chat transcripts and step transcripts: assistant text (deltas appended), user messages, tool calls. */
/** A file attached to a chat message: its attachment and the name it came with (metadata, never a path). */
export type MessageFile = { id: string; name: string; image?: boolean };

const MESSAGE_ROLES = ["assistant", "user", "tool"] as const;
export const messages = pgTable(
  "messages",
  {
    id: text("id").primaryKey(),
    position: integer("position").generatedAlwaysAsIdentity(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    /** The step whose session wrote it; null in a conversation held in an AI host, which has none. */
    stepRunId: text("step_run_id").references(() => stepRuns.id, { onDelete: "cascade" }),
    role: text("role", { enum: MESSAGE_ROLES }).notNull(),
    text: text("text").notNull(),
    /** A user message's attached files: attachments of the run, by id, with the name they came with. */
    files: jsonb("files").$type<MessageFile[]>(),
    /** Internal correlation for a trusted cloud tool's started message. */
    toolCall: jsonb("tool_call").$type<Pick<RecordToolResult, "toolCallId" | "turnId" | "args">>(),
    // A tool call's end, as its session reported it: what an Approval's "so far" counts. `denied`: an Approval refused it, so it never ran.
    doneAt: timestamp("done_at", { withTimezone: true }),
    denied: boolean("denied").notNull().default(false),
    /** Authorized display snapshot, or an artifact's reference; legacy and unsuccessful tool messages have none. */
    result: jsonb("result").$type<ToolMessageResult>(),
    /** A tool message's call as it was given (protocol 48, a cloud call), in order: content, never Audit or telemetry. */
    args: jsonb("args").$type<ToolArg[]>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** The step's latest message (not the person's) when its turn ended: when Dispand heard of it. */
    endedAt: timestamp("ended_at", { withTimezone: true }),
    // User messages: when they reached the session (a runner's receipt, protocol 43; the cloud runner's
    // write). Null: resent on recovery.
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    // User messages: when the hub first wrote them to a session, kept when a lost session's delivery is
    // forgotten (`unconfirm`): a fresh session is told only those written before the agent's last answer.
    writtenAt: timestamp("written_at", { withTimezone: true }),
    // A runner session's input number for it (protocol 43, `cli-harness.ts`), given at its first write and
    // kept while it isn't received; and the start whose prompt carried it (a resume's). Both of its step's session.
    input: integer("input"),
    carriedIn: integer("carried_in"),
    // The number above (`input` or `carriedIn`) under which a turn of its session's CLI that finished answered it
    // (protocol 62): it is in that CLI session's transcript. Stale once it is numbered anew.
    transcriptInput: integer("transcript_input"),
  },
  (t) => [
    index("messages_step_idx").on(t.stepRunId, t.position),
    index("messages_run_idx").on(t.runId, t.position),
    // Each conversation's setup card (`addSetupCard`), one among all its messages: what the Inbox and the bell look for.
    index("messages_setup_card_idx")
      .on(t.runId)
      .where(sql`${t.role} = 'tool' and ${t.result}->>'kind' = 'setup'`),
    oneOf(t.role, MESSAGE_ROLES),
  ],
);

/**
 * The text still streaming into an assistant message, one row per text event, in `id` order: a
 * row writes only its delta, where `text = text || delta` would write the whole message again.
 * The event that ends the message folds them into its `text` and deletes them (`foldParts`).
 */
export const messageParts = pgTable(
  "message_parts",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    messageId: text("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
  },
  (t) => [index("message_parts_message_idx").on(t.messageId, t.id)],
);

const ARTIFACT_FORMATS = ["html", "svg"] as const;
/**
 * A Job's generated artifacts (`artifact_show`): the code, kept here and read only through
 * `artifacts.get`. The chat's message holds a reference (`ArtifactRef`), never the code.
 */
export const artifacts = pgTable(
  "artifacts",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    /** The step whose session wrote it; null in a conversation held in an AI host, which has none. */
    stepRunId: text("step_run_id").references(() => stepRuns.id, { onDelete: "cascade" }),
    messageId: text("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    format: text("format", { enum: ARTIFACT_FORMATS }).notNull(),
    code: text("code").notNull(),
    /** The earlier artifact of the same Job this one revises. */
    replaces: text("replaces"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("artifacts_run_idx").on(t.runId),
    // A run deleted past the Audit's period clears or cascades through this column (`retention/records.ts`): indexed, so it reads no whole table.
    index("artifacts_step_idx").on(t.stepRunId),
    index("artifacts_message_idx").on(t.messageId),
    oneOf(t.format, ARTIFACT_FORMATS),
  ],
);

/**
 * Who let an artifact run by itself where they read it (`artifacts.setConsent`): each person for themselves, for that one
 * artifact. A revision is another artifact, so it asks again.
 */
export const artifactConsents = pgTable(
  "artifact_consents",
  {
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.artifactId, t.userId] }), index("artifact_consents_user_idx").on(t.userId)],
);

/**
 * `pending` may change (edit, remove) or go (dispatch, or `steering` into the running turn); every
 * move out of it is a conditional update, so one of them wins. `steering` is a dispatched one whose
 * harness hasn't said yet whether it joined the turn (`steer-result`).
 */
export const CHAT_QUEUE_STATES = ["pending", "steering", "dispatched", "failed", "removed"] as const;
export type ChatQueueState = (typeof CHAT_QUEUE_STATES)[number];

/**
 * The owner's chat messages sent while the chat was busy (`Engine.sendChat`), sent one per turn
 * in order once it is idle. Dispatch writes the message under the item's own id, so it can't be
 * written twice. A dispatched one is acknowledged when a turn of its chat ends after it
 * (`ackedAt`): until then the next one waits.
 */
export const chatQueue = pgTable(
  "chat_queue",
  {
    id: text("id").primaryKey(),
    position: integer("position").generatedAlwaysAsIdentity(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    stepRunId: text("step_run_id")
      .notNull()
      .references(() => stepRuns.id, { onDelete: "cascade" }),
    state: text("state", { enum: CHAT_QUEUE_STATES }).notNull().default("pending"),
    text: text("text").notNull(),
    skillId: text("skill_id"),
    /** Taken for the Job when queued, as a message's files are when sent. */
    files: jsonb("files").$type<MessageFile[]>(),
    /** Why a failed item wasn't sent, stored (`stored`). */
    error: text("error"),
    /** A steer's turn (`Engine.steerQueued`): a runner's input sent again goes as that steer (protocol 43). */
    steerTurn: text("steer_turn"),
    ackedAt: timestamp("acked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("chat_queue_step_idx").on(t.stepRunId, t.position), index("chat_queue_run_idx").on(t.runId, t.position), oneOf(t.state, CHAT_QUEUE_STATES)],
);

/**
 * A call's state (`tools/effects.ts`): under way, answered (it acted or refused), or with no answer to go by; then, once
 * the agent or a person settled that one: it `happened`, it didn't (`notHappened`: it may be made again), or a person
 * chose it isn't made again (`declined`).
 */
export const TOOL_EFFECT_STATES = ["calling", "done", "failed", "uncertain", "happened", "notHappened", "declined"] as const;

/**
 * A Job's call of an installed tool's action that may change something (one not marked read-only), from the server
 * (`InstalledTools.call`): written before the call, settled after, so a call whose answer was lost says so instead of
 * being run again or taken as done. No content: the input only as a keyed fingerprint (`SecretBox.mac`), to
 * tell the same call again. `connection`: the process that made it (`CloudRunner.connection`), whose calls still
 * `calling` become `uncertain` once it is gone (`uncertainCallsOf`). Goes with its Job's record.
 */
export const toolEffects = pgTable(
  "tool_effects",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    // Kept as an id: the record stays when the tool goes.
    toolId: text("tool_id").notNull(),
    action: text("action").notNull(),
    inputHash: text("input_hash").notNull(),
    state: text("state", { enum: TOOL_EFFECT_STATES }).notNull(),
    connection: text("connection"),
    /** Whose private account it was made with (`signInFor`): only they are told of it. Kept as an id, as `connection`. */
    ownUserId: text("own_user_id"),
    /** A cloud agent's call id (`cloud_sessions.in_flight`): a cut call's answer reads its record. */
    callId: text("call_id"),
    /** The Tool step that made it, which waits for it to be settled. */
    stepRunId: text("step_run_id"),
    /** The Question a person was asked about it (`askAboutEffect`). */
    questionId: text("question_id"),
    /** Who settled it: `agent`, or the person's id. */
    settledBy: text("settled_by"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (t) => [
    index("tool_effects_run_idx").on(t.runId, t.toolId, t.action, t.inputHash),
    index("tool_effects_calling_idx")
      .on(t.connection)
      .where(sql`${t.state} = 'calling'`),
    index("tool_effects_workspace_idx").on(t.workspaceId),
    // A cut call's record (`cutCallText`), a Tool step's (`ToolCalls.failInterruptedTools`), a Question's (`settleFromAnswer`).
    index("tool_effects_call_idx")
      .on(t.callId)
      .where(sql`${t.callId} is not null`),
    index("tool_effects_step_idx")
      .on(t.stepRunId)
      .where(sql`${t.stepRunId} is not null`),
    index("tool_effects_question_idx")
      .on(t.questionId)
      .where(sql`${t.questionId} is not null`),
    oneOf(t.state, TOOL_EFFECT_STATES),
  ],
);

/**
 * Cloud sessions (`cloud/runner.ts`): Dispand runs their tool loop itself, so their history is
 * here. One row per session (`id` is the step run's session id).
 */
export const cloudSessions = pgTable(
  "cloud_sessions",
  {
    id: text("id").primaryKey(),
    stepRunId: text("step_run_id")
      .notNull()
      .references(() => stepRuns.id, { onDelete: "cascade" }),
    harnessId: text("harness_id").notNull(),
    // The agent overrides captured at session start.
    model: text("model"),
    effort: text("effort", { enum: EFFORTS }),
    start: jsonb("start").$type<StartParams>().notNull(),
    // The conversation as the model sees it, append-only (assistant items keep the provider's raw content).
    items: jsonb("items").$type<ChatItem[]>().notNull().default([]),
    status: text("status", { enum: CLOUD_SESSION_STATUSES }).notNull(),
    turnId: text("turn_id"),
    // Chat messages that arrived during a turn: they join the history before the next model call. `id`: the message's or answer's.
    queued: jsonb("queued").$type<(string | { text: string; files?: MessageFile[]; id?: string })[]>().notNull().default([]),
    // The question the session waits on, for the tool call `callId` of the last assistant item.
    // `key`: the tool a permission question is about, so its answer stays with that tool.
    // No `callId`: asked at the bound of model calls in one turn (`TURN_LIMIT`), for no tool call.
    pending: jsonb("pending").$type<{ questionId: string; callId?: string; payload: QuestionPayload; key?: string } | null>(),
    // The tool call the owner allowed once, run next.
    approvedCall: text("approved_call"),
    // The tool that call was approved for: a name that now maps to another tool isn't run.
    approvedKey: text("approved_key"),
    // The tool call running now: a restart doesn't run it again.
    // `ref`: this invocation's own id (its `tool_effects.call_id`), as the model's `callId` may repeat in one session.
    inFlight: jsonb("in_flight").$type<{ callId: string; key: string; ref: string } | null>(),
    reminded: boolean("reminded").notNull().default(false),
    // The last event's seq, and the event, handed to the engine again on boot (it drops it if handled).
    seq: bigint("seq", { mode: "number" }).notNull().default(0),
    lastEvent: jsonb("last_event").$type<CloudEvent>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // A run deleted past the Audit's period clears or cascades through this column (`retention/records.ts`): indexed, so it reads no whole table.
    index("cloud_sessions_step_idx").on(t.stepRunId),
    oneOf(t.status, CLOUD_SESSION_STATUSES),
    oneOf(t.effort, EFFORTS),
  ],
);

export const QUESTION_STATUSES = ["pending", "answered", "expired"] as const;
/** What came of an allowed call that Dispand makes itself (`questions.outcome`). */
export const QUESTION_OUTCOMES = ["done", "failed"] as const;
export type QuestionStatus = (typeof QUESTION_STATUSES)[number];

/**
 * `consult`: a question to another agent, answered by that agent's Job (`engine/consults.ts`), never by a person: not an Inbox item.
 * `notice`: an Inbox item with no run, about a spending row.
 */
export const QUESTION_KINDS = ["question", "approval", "consult", "notice"] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];
/** One write of a proposal: a platform tool and its input as the tool parsed it; `usedAt` once the Job made that call. */
/**
 * `input` may hold `{ "$item": n }`: what item `n` created (`createdId`). A used item is
 * `pending` while its call runs, and `failed` once the call was refused.
 */
/**
 * An item of a proposal, or of a plugin's setup (`plugins/setup.ts`). `from`: the plugin
 * definition it is made from (`primitive:<name>`, `field:<table>.<field>`), recorded in the
 * plugin's `created.from` with what it creates.
 */
export type ProposalItem = {
  tool: string;
  input: unknown;
  from?: string;
  usedAt?: string;
  pending?: true;
  createdId?: string;
  /** The Name field a table starts with, once `tables_create` made it: what a later row's “Name” stands for. */
  nameFieldId?: string;
  failed?: true;
  /** With `failed`: its call was cut short (a restart, `MAKING_MS`), and may have made it all the same (`closeInterruptedItems`). */
  interrupted?: true;
  /** Why its call was refused, for the person who approved it: what it changes was put on hold since it was proposed. */
  reason?: Message;
  /** A trigger's change, deletion or release: since when a person held it as it was proposed, none if none did. Another hold came later, and wins. */
  overHold?: string;
  /** Its row values or memory entry went with its run's content (`retention/runs.ts`): `input` holds only ids and a memory's scope. */
  contentRemoved?: true;
  toolPermissions?: { toolId: string | { $item: number }; unasked: string[]; target: string; strictTarget?: string }[];
  /** What the owner reads of the item that its input doesn't hold, read by the server when it was proposed (a plugin install's agents' rights). */ shown?: unknown;
  /** The kinds of what waits or goes of its trigger that its card named to the person who approved it (`triggers/drops.ts`). */
  dropKinds?: ("waiting" | "polls" | "changes")[];
  /** The private accounts its card showed them, as it opens a trigger: it is opened for no other (`privateUseAfter`). */
  accounts?: AccountShown[];
};

/**
 * What Stem drafted from a plugin's newer version: the reading it is of, whom it is asked of once that version installs
 * (`to`), and each edit, with the value it was drafted against (`before`), the changed element it answers and whether
 * that element changed in the plugin's files or only in its notes (`mark`).
 */
export type NotesDraft = {
  readingId: string;
  pluginId: string;
  sha: string;
  /** The owner of the uses it changes; null once they're gone. */
  to: string | null;
  edits: {
    use: { kind: "agent" | "trigger" | "workflow"; id: string };
    field: string;
    before: string;
    after: string;
    answers: string;
    mark: "files" | "notes";
  }[];
};

/** A person's private account as their page, or a card, showed it: its tool, and the sign-in there was (`tool_sign_ins.id`). */
export type AccountShown = { tool: string; signIn: string };

/** A group of a proposal's items, named after an outcome of the request. */
export type ProposalGroup = { name: string; items: number[] };

const PROPOSAL_STATUSES = ["draft", "asked", "approved", "declined"] as const;
/**
 * Proposals (`platform/proposals.ts`): the writes a Job's agent asks a person to approve
 * before it makes them, for what changes what agents may do. `draft` until the agent asks for
 * it (`asked`, with its question), then `approved` or `declined` by the owner's answer. It
 * belongs to its Job: no other run uses its items.
 */
export const proposals = pgTable(
  "proposals",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    agentId: text("agent_id").notNull(),
    items: jsonb("items").$type<ProposalItem[]>().notNull(),
    /** The business name of the generated plugin that records what its items create, if any. */
    plugin: text("plugin"),
    /** The agent's words: the outcome of the request it delivers, and the difference approving makes. Null on older proposals. */
    outcome: text("outcome"),
    difference: text("difference"),
    /** The agent's reading aid: its items' indexes under names, each item in one group. Null: no groups. */
    groups: jsonb("groups").$type<ProposalGroup[]>(),
    /** A fix Stem drafted from a plugin's newer version (`plugins/release-notes-job.ts`): for whom, and each edit. Null otherwise. */
    notes: jsonb("notes").$type<NotesDraft>(),
    /** The notes of the drafted setup it was made from, for whoever approves it. Null: none. */
    setupNotes: jsonb("setup_notes").$type<string[]>(),
    status: text("status", { enum: PROPOSAL_STATUSES }).notNull().default("draft"),
    // The Approval it was asked with.
    questionId: text("question_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (t) => [index("proposals_run_idx").on(t.runId), oneOf(t.status, PROPOSAL_STATUSES)],
);

/**
 * A manager's step: the left-out items, as `{ tool, input }`, whose references are `{ "$item": n }` to another of them or
 * `{ "$kept": n }` to an item of the member's proposal (`from`), resolved when it is sent; the setup's business name and
 * the notes of its draft, if any, for the manager to read; and, once sent, the proposal asked of that manager (`proposalId`, `to`).
 */
/**
 * `stopped`: its approved items were not all made (one refused): it may be sent again. `current`: the workflow a
 * `workflows_save` was proposed over, which must still be the one saved when it is sent and when it is made. `overHold`: as its item's.
 */
export type ManagerStep = {
  items: { tool: string; input: unknown; current?: { version: number; name: string }; overHold?: string }[];
  from: string | null;
  plugin: string | null;
  notes?: string[];
  proposalId?: string;
  to?: string;
  stopped?: true;
};

/** `cant`: its person said they can't do it. */
export const SETUP_STEP_STATES = ["open", "done", "cant"] as const;
/**
 * What a conversation's agent asked its person to do themselves (`platform/setup-steps.ts`), shown on the setup card: the
 * agent's words, and the person's own word on whether it is done. They grant nothing.
 */
export const setupSteps = pgTable(
  "setup_steps",
  {
    id: text("id").primaryKey(),
    position: integer("position").generatedAlwaysAsIdentity(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    note: text("note"),
    instructions: jsonb("instructions").$type<string[]>().notNull(),
    // What the agent does instead when its person can't: with it, a step they can't do holds nothing back.
    otherwise: text("otherwise"),
    // A required one holds the setup's `ready` back.
    required: boolean("required").notNull(),
    state: text("state", { enum: SETUP_STEP_STATES }).notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // When its person last changed its state.
    changedAt: timestamp("changed_at", { withTimezone: true }),
    // A manager's step (`platform/manager-steps.ts`): the items of a member's setup only a manager may approve, left out of
    // its proposal. Null for a step the agent asked of its person.
    manager: jsonb("manager").$type<ManagerStep>(),
  },
  (t) => [index("setup_steps_run_idx").on(t.runId, t.position), oneOf(t.state, SETUP_STEP_STATES)],
);

/**
 * What a wait waits for (`engine/conditions.ts`): a moment, given Jobs ending, a change or item on a source, a row meeting filters,
 * or a pull request on GitHub (`git/pull-wait.ts`).
 */
export const WAIT_KINDS = ["time", "linked", "event", "row", "pull_request"] as const;
export type WaitKind = (typeof WAIT_KINDS)[number];
/**
 * `met` and `timedOut` settle it; `unmet`: a linked Job its Job may no longer read; `ended`: its Job stopped; `cancelled`: a
 * later wait of its step replaced it.
 */
/** A linked wait's: met once all its Jobs are over, or any one. */
export const WAIT_MATCHES = ["all", "any"] as const;
export const WAIT_STATES = ["waiting", "met", "timedOut", "unmet", "ended", "cancelled"] as const;
/** What a pull request wait waits for (`wait_for_pull_request`): its checks finished on its current head. */
export const PULL_UNTIL = ["checks", "review", "merged"] as const;
export type WaitState = (typeof WAIT_STATES)[number];

/**
 * A Job's step waiting for something without holding a place or a session (`engine/waits.ts`): ids, kinds and times
 * only. At most one of a step's is `waiting`: it holds the step until it settles.
 */
export const waits = pgTable(
  "waits",
  {
    id: text("id").primaryKey(),
    stepRunId: text("step_run_id")
      .notNull()
      .references(() => stepRuns.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: WAIT_KINDS }).notNull(),
    // A linked wait's Jobs, and whether all of them or any one must end.
    runIds: text("run_ids").array(),
    match: text("match", { enum: WAIT_MATCHES }),
    // What an event or a row wait watches (`engine/source-waits.ts`): a table, one of its rows, or a webhook or poll trigger.
    // No foreign key: a source deleted leaves the wait to settle, told, rather than vanish with it.
    tableId: text("table_id"),
    rowId: text("row_id"),
    triggerId: text("trigger_id"),
    // An event wait on a table: only rows created, or only changed; none, either.
    operation: text("operation", { enum: ["created", "updated"] }),
    // The values a change or the row must meet, by field id, as the agent wrote them: content, removed with its run's.
    filters: jsonb("filters").$type<Filter[]>(),
    // The version above which what happens counts (a row's or an item's, `rows_version_seq`); none for a time or a linked wait.
    floor: text("floor"),
    // An event wait's snapshot as its floor was read (`pg_current_snapshot()`): what wasn't committed then counts above it too.
    // Only in the database whose system identifier (`pg_control_system()`) it was taken in: elsewhere, the floor alone decides.
    snapshot: text("snapshot"),
    systemId: text("system_id"),
    // An event wait that goes on from earlier ones of its Job (`since`): what met each, already told, never counted again. The
    // chain keeps its first wait's floor and snapshot (`floorSince`).
    delivered: text("delivered").array(),
    // A pull request wait (`git/pull-wait.ts`): the repository (`repositoryKey`), the number and what it waits for. It reads with
    // the grant of the repository its Job opened, read at each look (`pullToken`).
    repository: text("repository"),
    pullRequest: integer("pull_request"),
    until: text("until", { enum: PULL_UNTIL }),
    // What its last look saw (`PullSeen`): states, and the names of the checks that failed, GitHub's words, content, removed with
    // its run's. The settle decides from it, never from GitHub (`verdict`).
    seen: jsonb("seen").$type<PullSeen>(),
    // When its next look is due (`Engine.lookPullRequests`): claimed by moving it on before GitHub is read.
    lookAt: timestamp("look_at", { withTimezone: true }),
    // Its deadline: a time wait's moment, or when it times out.
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    state: text("state", { enum: WAIT_STATES }).notNull().default("waiting"),
    // What met it: a linked Job's id, an event's or an item's id, a row's version; or none.
    metBy: text("met_by"),
    // The CLI session its call cut (none on a cloud session): what that session hands back until its resume is ignored (`cutByWait`).
    sessionId: text("session_id"),
    // An event or a row wait: set once checked and not met, cleared as a change or item of its source is claimed. Never compared
    // with a time: null is what the tick checks again (`dueWaits`).
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("waits_open_step_idx")
      .on(t.stepRunId)
      .where(sql`${t.state} = 'waiting'`),
    index("waits_due_idx")
      .on(t.dueAt)
      .where(sql`${t.state} = 'waiting'`),
    // The open waits a check may settle, by their last check (`dueWaits`).
    index("waits_recheck_idx")
      .on(sql`coalesce(${t.checkedAt}, ${t.createdAt})`)
      .where(sql`${t.state} = 'waiting' and ${t.kind} <> 'time'`),
    index("waits_workspace_idx")
      .on(t.workspaceId)
      .where(sql`${t.state} = 'waiting'`),
    index("waits_run_idx").on(t.runId),
    index("waits_table_idx")
      .on(t.tableId)
      .where(sql`${t.state} = 'waiting'`),
    index("waits_trigger_idx")
      .on(t.triggerId)
      .where(sql`${t.state} = 'waiting'`),
    // The open pull request waits by their next look (`Engine.lookPullRequests`).
    index("waits_look_idx")
      .on(t.lookAt)
      .where(sql`${t.state} = 'waiting' and ${t.kind} = 'pull_request'`),
    oneOf(t.kind, WAIT_KINDS),
    oneOf(t.match, WAIT_MATCHES),
    oneOf(t.state, WAIT_STATES),
    oneOf(t.operation, ["created", "updated"]),
    oneOf(t.until, PULL_UNTIL),
  ],
);

/**
 * Who answered a question: a person, or an agent's Job with the `inbox` bundle (under the name
 * the agent had then, as the asking Job is told it).
 */
/**
 * A personal action's subscriber continuing it after another person's answer: awaited for one answer
 * under one enrollment, then given once by that subscriber (`Engine.consent`).
 */
export type Consent = { state: "awaiting"; enrollmentId: string } | { state: "given"; enrollmentId: string; userId: string; at: string };
/** `replied`: the person wrote in the conversation instead of deciding, which ends an approval as not given (`QuestionFlow.reply`). */
export type AnsweredBy =
  { type: "user"; userId: string; replied?: true } | { type: "agent"; agentId: string; runId: string; name: string } | { type: "nobody" };

/**
 * How a question outside a chat reached its addressee (`engine/routing.ts`): its hop (0 the person
 * who started the run, 1 the person the agent picked, 2 the agent's or workflow's creator, 3 the
 * organization's owner), why, and everyone asked so far, so no one is asked twice. One a person moved
 * (`passed` to a colleague, `taken` over by a manager; `by` them) keeps the hop it was on, from which it
 * goes on; an Approval has a route only then, with no chain (hop 0).
 */
export type Route = {
  hop: 0 | 1 | 2 | 3;
  reason: "starter" | "picked" | "noFit" | "creator" | "orgOwner" | "workflow" | "passed" | "taken";
  /** Who moved it here, when a person did (`passed`, `taken`). */
  by?: string;
  tried: string[];
  /** Why the person before was passed, once one was: no longer allowed (a failed check), or no answer in 72 h. */
  left?: "notAllowed" | "timeout";
};

const QUESTION_PLACEMENTS = ["chat", "notifications"] as const;
export const questions = pgTable(
  "questions",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    // Null for a notice about spending, which hangs on its spending row instead (`runBound` reads the others) and is the workspace's, not an owner's.
    runId: text("run_id").references(() => runs.id, { onDelete: "cascade" }),
    spendingId: text("spending_id").references(() => spending.id, { onDelete: "cascade" }),
    // A notice about an installed plugin's scan hangs on its plugin instead, and goes with it.
    pluginId: text("plugin_id").references((): AnyPgColumn => plugins.id, { onDelete: "cascade" }),
    // An Approval a page asked (`pages/requests.ts`) hangs on its request instead, and goes with it.
    pageRequestId: text("page_request_id").references((): AnyPgColumn => pageRequests.id, { onDelete: "cascade" }),
    // A checkpoint's Approval has no session (and, outside a chat, no step).
    stepRunId: text("step_run_id").references(() => stepRuns.id, { onDelete: "cascade" }),
    sessionId: text("session_id"),
    // The id the runner gave it, sent back with the answer.
    runnerQuestionId: text("runner_question_id"),
    placement: text("placement", { enum: QUESTION_PLACEMENTS }).notNull(),
    // An approval authorizes an action (a permission); a question asks for words or a choice.
    kind: text("kind", { enum: QUESTION_KINDS }).notNull().default("question"),
    payload: jsonb("payload").$type<QuestionPayload | NoticePayload>().notNull(),
    // Only the server offers what an owner may remember for a tool approval.
    remember: jsonb("remember").$type<RememberOffer>(),
    status: text("status", { enum: QUESTION_STATUSES }).notNull(),
    answer: jsonb("answer").$type<Answer | NoticeAnswer>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    // Who answered; null for answers given before this was recorded.
    answeredBy: jsonb("answered_by").$type<AnsweredBy>(),
    // For a permission about one of a Job's exposed tools, or a runner tool's action: the tool and
    // action it is for, in full; for a runner tool, its id too (what "always allow" acts on).
    // `limit`: which of the action's limits made it ask, its rule as it was then. `note`: why it asks
    // whatever the agent's settings say (a person's private account they haven't allowed it to use).
    about: jsonb("about").$type<{ tool: string; action: string; description: string; toolId?: string; limit?: LimitAsked; note?: Message }>(),
    // The proposal this Approval is for (`platform/proposals.ts`): what the owner approves is its items, not the agent's words.
    proposalId: text("proposal_id"),
    // When a server-side call used this approval up (`platform/approvals.ts`): one approval, one call.
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    // When the answer reached the session (a runner's receipt, protocol 43; the cloud runner's write).
    // Null while answered: resent when the runner is back.
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    // An allowed call that Dispand makes itself (an installed tool, a cloud agent's tool): done, or the tool answered with an error.
    outcome: text("outcome", { enum: QUESTION_OUTCOMES }),
    // As a message's (`messages.input`, `carried_in`), in its session.
    input: integer("input"),
    carriedIn: integer("carried_in"),
    // As a message's (`messages.transcript_input`).
    transcriptInput: integer("transcript_input"),
    // The first use of its person's own account by an agent in a trigger's Job (`tools/ask-later.ts`): asked beside the run, whose
    // steps, status and end neither wait for it nor close it.
    apart: boolean("apart").notNull().default(false),
    // Asked by a session the runner lost and resumed since: its answer goes as a chat message.
    orphaned: boolean("orphaned").notNull().default(false),
    // A checkpoint's Approval: the root cause it pauses. No session waits on it.
    rootId: text("root_id").references(() => roots.id, { onDelete: "cascade" }),
    // A consult: the consulted Job, once made (null while its root is paused, or when it was refused).
    consultRunId: text("consult_run_id").references((): AnyPgColumn => runs.id, { onDelete: "set null" }),
    // A consult's addressee, the consulted agent, once it was allowed: what that agent's inbox lists (`questions/inbox.ts`).
    addresseeAgentId: text("addressee_agent_id").references((): AnyPgColumn => agents.id, { onDelete: "set null" }),
    // Any other question's addressee, a person: the run's person in a chat, the routed person for an escalation (`engine/routing.ts`). A notice has none
    // (whoever manages the workspace reads it, `isFor` in `spending/items.ts`), but a workflow run's limit per Job: its starter reads it too.
    addresseeId: text("addressee_id").references(() => user.id, { onDelete: "set null" }),
    // An escalation's hop, or how a person moved the item (null for a question asked in a chat, and for every other kind not moved).
    route: jsonb("route").$type<Route>(),
    // When the current hop of a routed question lapses (`engine/routing.ts`, 72 h a hop): the sweep moves it on then.
    answerBy: timestamp("answer_by", { withTimezone: true }),
    // A personal action's question (`runners/grants.ts`): the grant of the worker that asked it. Another
    // person's answer goes only to that worker, while that grant still holds.
    grantId: text("grant_id"),
    // Another person's answer to a personal action, waiting for its subscriber, then their consent to continue.
    consent: jsonb("consent").$type<Consent>(), // A consult Dispand opened to the agent a trigger names to decide this end-of-tries Question first (`engine/check-decider.ts`).
    decides: text("decides").references((): AnyPgColumn => questions.id, { onDelete: "cascade" }),
  },
  (t) => [
    // A run deleted past the Audit's period clears or cascades through this column (`retention/records.ts`): indexed, so it reads no whole table.
    index("questions_step_idx")
      .on(t.stepRunId)
      .where(sql`${t.stepRunId} is not null`),
    unique().on(t.sessionId, t.runnerQuestionId),
    index("questions_run_idx").on(t.runId),
    index("questions_spending_idx")
      .on(t.spendingId)
      .where(sql`${t.spendingId} is not null`),
    index("questions_plugin_idx")
      .on(t.pluginId)
      .where(sql`${t.pluginId} is not null`),
    index("questions_page_request_idx")
      .on(t.pageRequestId)
      .where(sql`${t.pageRequestId} is not null`),
    // A notice is never a run's.
    check(
      "questions_run_or_spending",
      sql`(${t.runId} is not null or ${t.spendingId} is not null or ${t.pluginId} is not null or ${t.pageRequestId} is not null) and (${t.kind} <> 'notice' or ${t.runId} is null)`,
    ),
    index("questions_consult_run_idx").on(t.consultRunId),
    index("questions_decides_idx")
      .on(t.decides)
      .where(sql`${t.decides} is not null`),
    index("questions_addressee_agent_idx").on(t.addresseeAgentId),
    index("questions_addressee_idx").on(t.addresseeId),
    index("questions_answer_by_idx")
      .on(t.answerBy)
      .where(sql`${t.status} = 'pending'`),
    uniqueIndex("questions_checkpoint_idx")
      .on(t.rootId)
      .where(sql`${t.status} = 'pending'`),
    oneOf(t.placement, QUESTION_PLACEMENTS),
    oneOf(t.kind, QUESTION_KINDS),
    oneOf(t.status, QUESTION_STATUSES),
    oneOf(t.outcome, QUESTION_OUTCOMES),
  ],
);

/** Who a page is open to (`accessible`): its owner alone, everyone who may open its workspace, or its owner and its list (`access_grants`). */
export const PAGE_ACCESS = ["private", "workspace", "custom"] as const;

/** A page: a person's own, with their widgets, or one an agent built (it has versions): what its latest version shows. */
export const pages = pgTable(
  "pages",
  {
    id: text("id").primaryKey(),
    // Purged, its owner takes their Private pages with them (`dispand_person_deleted()`); a Workspace page stays, with no owner.
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    access: text("access", { enum: PAGE_ACCESS }).notNull().default("private"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [oneOf(t.access, PAGE_ACCESS)],
);

/** What each approval of a built page let it run: a copy of the artifact's code, which goes with its conversation. The latest is the page. */
export const pageVersions = pgTable(
  "page_versions",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    code: text("code").notNull(),
    /** What it may do (`pages/powers.ts`): the server allows its code nothing else. */
    powers: jsonb("powers").$type<Powers>().notNull().default({}),
    /** The agent that built it, while it exists. */
    agentId: text("agent_id").references(() => agents.id, { onDelete: "set null" }),
    /** Who approved it, while they exist. */
    approvedBy: text("approved_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.version] }), index("page_versions_agent_idx").on(t.agentId)],
);

/** A call a page asks a person to approve (`pages/requests.ts`): its Approval is the `questions` row that hangs on it, in their Inbox. */
export type PageCall = { call: string; input: Record<string, unknown> };

/**
 * What a page asked a person or a team to approve, from the version that asked: the call made on yes, as the person who approves,
 * and the one made on no, if any. `note`: the page's own words, shown quoted. Its addressees, status and answer are its questions'.
 */
export const pageRequests = pgTable(
  "page_requests",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    requesterId: text("requester_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // The team it asks, when it asks one: a question for each of its people who could answer then, the first answer settling all.
    // No key: deleting the team closes what waits (`workspace/teams.ts`), and the request keeps its history.
    teamId: text("team_id"),
    yes: jsonb("yes").$type<PageCall>().notNull(),
    no: jsonb("no").$type<PageCall>(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("page_requests_page_idx").on(t.pageId, t.requesterId),
    index("page_requests_workspace_idx").on(t.workspaceId),
    index("page_requests_requester_idx").on(t.requesterId),
  ],
);

/** The pages a person takes no more requests from (`askApproval`): theirs to stop and start again, from their Inbox. */
export const pageRequestStops = pgTable(
  "page_request_stops",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.pageId, t.userId] }),
    index("page_request_stops_workspace_idx").on(t.workspaceId),
    index("page_request_stops_user_idx").on(t.userId),
  ],
);

/** The pages each person keeps in their sidebar, in the order they pinned them. */
export const pagePins = pgTable(
  "page_pins",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.userId] })],
);

const WIDGET_TYPES = ["workflow-form", "trigger-form", "grid", "table", "number", "chart"] as const;
export const widgets = pgTable(
  "widgets",
  {
    id: text("id").primaryKey(),
    // Who added it; purged, the widget stays on its page, which goes with them only if it is Private.
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    type: text("type", { enum: WIDGET_TYPES }).notNull(),
    title: text("title").notNull(),
    // A workflow form has a workflow; a trigger form an agent's manual trigger; the others
    // a table and their config.
    workflowId: text("workflow_id").references(() => workflows.id, { onDelete: "cascade" }),
    triggerId: text("trigger_id").references(() => triggers.id, { onDelete: "cascade" }),
    tableId: text("table_id").references(() => tables.id, { onDelete: "cascade" }),
    config: jsonb("config").$type<WidgetConfig>(),
    layout: jsonb("layout").$type<WidgetLayout>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // Not unique: widgets made before creation became idempotent keep their own titles and layouts.
  (t) => [
    index("widgets_page_idx").on(t.pageId),
    index("widgets_page_workflow_idx").on(t.pageId, t.workflowId),
    index("widgets_trigger_idx").on(t.triggerId),
    index("widgets_table_idx").on(t.tableId),
    check(
      "widgets_target_check",
      sql`(${t.type} = 'workflow-form' and ${t.workflowId} is not null and ${t.triggerId} is null and ${t.tableId} is null and ${t.config} is null) or (${t.type} = 'trigger-form' and ${t.triggerId} is not null and ${t.workflowId} is null and ${t.tableId} is null and ${t.config} is null) or (${t.type} in ('grid', 'table', 'number', 'chart') and ${t.workflowId} is null and ${t.triggerId} is null and ${t.tableId} is not null and ${t.config} is not null)`,
    ),
  ],
);

// Data: an owner's tables. A row's values are one object keyed by field id, so renaming a field
// touches no row. Names are unique case-insensitively: per owner (tables), per table (fields).
export const tables = pgTable(
  "tables",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    // A primitive table records each write of its rows as an event (node C).
    primitive: boolean("primitive").notNull().default(false),
    // A primitive table's parent: its reference field that names the parent table's rows, and
    // whether every row must name one. The field can't be deleted or retyped while it is the parent.
    parentFieldId: text("parent_field_id").references((): AnyPgColumn => fields.id, { onDelete: "set null" }),
    parentRequired: boolean("parent_required").notNull().default(false),
    // Only those who manage the workspace open it (`data/table-access.ts`, the one reader of this).
    managersOnly: boolean("managers_only").notNull().default(false),
    // A plugin's table (`plugins/`): its plugin, its name there, and the definition it was last
    // merged with. Its structure is its owner's to change; names are unique within a plugin, and
    // among the owner's own.
    pluginId: text("plugin_id").references((): AnyPgColumn => plugins.id, { onDelete: "set null" }),
    pluginComponent: text("plugin_component"),
    definition: jsonb("definition").$type<PrimitiveDefinition>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("tables_workspace_name_idx").on(t.workspaceId, sql`coalesce(${t.pluginId}, '')`, sql`lower(${t.name})`)],
);

/** Who made a write: a person, a Job (its run), or a workflow's step. */
export type EventActor = { type: "user"; userId: string } | { type: "job"; runId: string } | { type: "step"; runId: string; stepId: string };

/** A row's write; for the built-in `interaction` kind, a Question or an Approval asked, answered or expired. */
export const EVENT_OPERATIONS = ["created", "updated", "deleted", "answered", "expired", "finished", "failed"] as const;
export type EventOperation = (typeof EVENT_OPERATIONS)[number];

/**
 * The outbox (node C): one row per write of a row of a primitive table, appended in the same
 * transaction as the write; and one per Question or Approval asked, answered or expired, with the
 * built-in kind `interaction` as its table (`engine/interactions.ts`). `before` and `after` hold
 * the changed fields' values (every field of a deleted row). The scheduler marks each one processed once its triggers had their chance.
 * Kept after processing: it is also the record of data changes.
 */
export const events = pgTable(
  "events",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    tableId: text("table_id").notNull(),
    rowId: text("row_id").notNull(),
    operation: text("operation", { enum: EVENT_OPERATIONS }).notNull(),
    changedFieldIds: jsonb("changed_field_ids").$type<string[]>().notNull(),
    before: jsonb("before").$type<Record<string, Cell>>().notNull(),
    after: jsonb("after").$type<Record<string, Cell>>().notNull(),
    actor: jsonb("actor").$type<EventActor>().notNull(),
    // A Job's or a step's write: its run, kept by the database, which the content sweep reads across workspaces (SYSTEM) instead of `actor`.
    actorRunId: text("actor_run_id").generatedAlwaysAs(sql`"actor"->>'runId'`),
    // The agent whose Job wrote it (`events_actor_agent`, a database trigger, from its run at insert): kept when retention
    // deletes the run, so an agent's own writes stay its own. Null for a person's write and a workflow's.
    actorAgentId: text("actor_agent_id"),
    // The root cause of the Job that wrote it, as it was then; null: the write is a root of its own.
    rootId: text("root_id").references(() => roots.id),
    // The row's version this change made (`events_row_version`, a database trigger, from the row as written in its transaction):
    // the order of a row's changes, whatever order their transactions began in. None for a deleted row's, and before it was kept.
    rowVersion: bigint("row_version", { mode: "number" }),
    // The transaction that recorded it: an event wait made while it wasn't committed counts it whatever its version
    // (`engine/source-waits.ts`). Meaningless in another database, read only with its wait's system identifier. None on a
    // change recorded before it was kept (added without rewriting the table): unknown, its version alone decides.
    xid: xid8("xid").default(sql`pg_current_xact_id()`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    // When retention removed its values (`before`, `after`), its record staying.
    contentRemovedAt: timestamp("content_removed_at", { withTimezone: true }),
  },
  (t) => [
    index("events_content_idx")
      .on(t.createdAt)
      .where(sql`${t.contentRemovedAt} is null`),
    // The root of a row change still to match: a chat that started it keeps its record (`retention/records.ts`).
    index("events_root_pending_idx")
      .on(t.rootId)
      .where(sql`${t.processedAt} is null`),
    // The writer of a row change still to match: a run it names keeps its record (`retention/records.ts`).
    index("events_writer_idx")
      .on(t.actorRunId)
      .where(sql`${t.processedAt} is null`),
    index("events_unprocessed_idx")
      .on(t.createdAt)
      .where(sql`${t.processedAt} is null`),
    index("events_table_row_idx").on(t.tableId, t.rowId),
    oneOf(t.operation, EVENT_OPERATIONS),
  ],
);

export const EVENT_FIRE_STATUSES = ["started", "deferred", "skipped-same-agent", "out-of-scope", "refused", "stopped"] as const;
export type EventFireStatus = (typeof EVENT_FIRE_STATUSES)[number];

/**
 * What one event did for one primitive trigger, once (the unique key). A deferred fire (past the
 * rate cap, or one at a time with a Job going) is tried again each tick until it starts, or its
 * root cause is declined at a checkpoint (`stopped`).
 */
export const eventFires = pgTable(
  "event_fires",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    triggerId: text("trigger_id")
      .notNull()
      .references(() => triggers.id, { onDelete: "cascade" }),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    status: text("status", { enum: EVENT_FIRE_STATUSES }).notNull(),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    message: text("message"),
    // While deferred: the budget that holds it, the first in lock order (`Scheduler.room`); what the counts and lists of what a budget holds read.
    heldBy: jsonb("held_by").$type<ItemHolder>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    // When its Job was created: what the rate cap counts.
    startedAt: timestamp("started_at", { withTimezone: true }),
  },
  (t) => [
    // A run deleted past the Audit's period clears or cascades through this column (`retention/records.ts`): indexed, so it reads no whole table.
    index("event_fires_run_idx")
      .on(t.runId)
      .where(sql`${t.runId} is not null`),
    unique().on(t.triggerId, t.eventId),
    index("event_fires_deferred_idx")
      .on(t.createdAt)
      .where(sql`${t.status} = 'deferred'`),
    index("event_fires_started_idx").on(t.triggerId, t.startedAt),
    oneOf(t.status, EVENT_FIRE_STATUSES),
  ],
);

export const TAKE_STATES = ["waiting", "taken", "done", "failed", "stopped"] as const;
export type TakeState = (typeof TAKE_STATES)[number];

/**
 * A Take next trigger's last decision on a row (`engine/take-next.ts`): one entry per trigger and row, never two, so a row
 * is never taken twice at once. `taken` by `run_id`, then what its Job came to (`done`, `failed`, `stopped`: declined or
 * dropped), each at the row's `version` then; `waiting` once put back by hand. A row with none, or changed since its
 * version by anyone but the trigger's agent, waits: what waits is read from the rows as they are, never stored. Ids, a
 * state, a version and times: no content.
 */
export const takeRows = pgTable(
  "take_rows",
  {
    // What a workspace's archive names the entry by (`archive/setup.ts`): the trigger and row are its key.
    id: text("id").notNull().unique(),
    triggerId: text("trigger_id")
      .notNull()
      .references(() => triggers.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    tableId: text("table_id").notNull(),
    rowId: text("row_id").notNull(),
    state: text("state", { enum: TAKE_STATES }).notNull(),
    // The row's version at this decision: changed since by anyone but the trigger's own agent, the row waits again.
    version: bigint("version", { mode: "number" }),
    // When it was put back to wait by hand (`waiting`); otherwise when its last decision was made.
    waitingSince: timestamp("waiting_since", { withTimezone: true }).notNull(),
    // The change its Job was taken for: the Job's firing names it.
    eventId: text("event_id").references(() => events.id, { onDelete: "set null" }),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    takenAt: timestamp("taken_at", { withTimezone: true }),
    // A declined chain's decision: the Job whose checkpoint was declined, which it tells of (`shownEntry`, its Audit row).
    // No foreign key: that Job gone, the decline is told to nobody, rather than to whoever may read the rest of its chain.
    declinedJobId: text("declined_job_id"),
  },
  (t) => [
    primaryKey({ columns: [t.triggerId, t.rowId] }),
    index("take_rows_run_idx")
      .on(t.runId)
      .where(sql`${t.runId} is not null`),
    oneOf(t.state, TAKE_STATES),
  ],
);

export const TAKE_OUTCOMES = ["took", "full", "queued", "held", "cap", "budget", "refused", "empty"] as const;
export type TakeOutcome = (typeof TAKE_OUTCOMES)[number];

/**
 * What a Take next trigger's last pick decided (`engine/take-next.ts`), for its list to say why its rows wait: it reads
 * this, never decides. `took` a row; or none, as its harness was full (`full`), had work queued (`queued`), or the trigger
 * was on hold, past its cap, held by a budget (until `until`), refused, or had no row that matches. Ids, a kind, numbers and times.
 */
export const takeDecisions = pgTable(
  "take_decisions",
  {
    triggerId: text("trigger_id")
      .primaryKey()
      .references(() => triggers.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    outcome: text("outcome", { enum: TAKE_OUTCOMES }).notNull(),
    until: timestamp("until", { withTimezone: true }),
    places: integer("places").notNull(),
    working: integer("working").notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull(),
  },
  (t) => [oneOf(t.outcome, TAKE_OUTCOMES)],
);

export const POLL_STATUSES = ["calling", "baseline", "polled", "skipped", "failed"] as const;
export type PollStatus = (typeof POLL_STATUSES)[number];

/**
 * One poll of a poll trigger: claimed (`calling`, its call under way or cut short), then what it
 * came to. `baseline`: the first poll since the trigger was made, changed or turned on, which
 * records what exists and starts nothing. A trigger keeps its latest `MAX_POLLS_KEPT`.
 */
export const polls = pgTable(
  "polls",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    triggerId: text("trigger_id")
      .notNull()
      .references(() => triggers.id, { onDelete: "cascade" }),
    // When it was claimed, before its call: what its new items' `first_seen` is.
    at: timestamp("at", { withTimezone: true }).notNull(),
    status: text("status", { enum: POLL_STATUSES }).notNull(),
    // Items the call returned, and how many of them were new.
    found: integer("found").notNull().default(0),
    fresh: integer("fresh").notNull().default(0),
    message: text("message"),
  },
  (t) => [index("polls_trigger_idx").on(t.triggerId, t.at), oneOf(t.status, POLL_STATUSES)],
);

export const POLL_ITEM_STATUSES = ["baseline", "started", "deferred", "out-of-scope", "refused", "stopped", "own"] as const;
export type PollItemStatus = (typeof POLL_ITEM_STATUSES)[number];

/**
 * Each item a poll trigger has seen, once (the unique key), with its content (what its Job is
 * told). A deferred item (past the rate cap, or one at a time with a Job going) is tried again
 * each tick from this row, whatever later polls return. A started one whose Job failed
 * transiently before calling a tool or asking anything is deferred again (`retryPollItem`). One a
 * person dropped while a budget held it (`stopped`) starts no Job. A webhook trigger's deliveries
 * are its items too (`triggers/webhooks.ts`): the item id is the delivery's key, the content its body.
 * One taken while its trigger was private is, once that is opened, a `baseline` with no content
 * (`leavePrivatePeriod`, `triggers/procedures.ts`): seen, and told to nobody.
 */
export const pollItems = pgTable(
  "poll_items",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    triggerId: text("trigger_id")
      .notNull()
      .references(() => triggers.id, { onDelete: "cascade" }),
    itemId: text("item_id").notNull(),
    // The item as JSON.
    content: text("content").notNull(),
    // The poll that found it: its claim's time (`{{lastPoll}}` is the newest of these).
    firstSeen: timestamp("first_seen", { withTimezone: true }).notNull(),
    status: text("status", { enum: POLL_ITEM_STATUSES }).notNull(),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    message: text("message"),
    // While deferred: the budget that holds it, as a table change's (`eventFires.heldBy`).
    heldBy: jsonb("held_by").$type<ItemHolder>(),
    // When its Job was created: what the rate cap counts.
    startedAt: timestamp("started_at", { withTimezone: true }),
    // When its content was removed, by retention or as its trigger was opened; the row stays, so the item is never taken for new.
    contentRemovedAt: timestamp("content_removed_at", { withTimezone: true }),
    // Its place among what arrived, from rows' sequence: what an event wait on its trigger counts above its floor
    // (`engine/source-waits.ts`). None on an item stored before it was kept (added without rewriting the table): never counted.
    version: bigint("version", { mode: "number" }).default(sql`nextval('rows_version_seq')`),
    // The transaction that stored it, as a change's (`events.xid`).
    xid: xid8("xid").default(sql`pg_current_xact_id()`),
  },
  (t) => [
    // A run deleted past the Audit's period clears or cascades through this column (`retention/records.ts`): indexed, so it reads no whole table.
    index("poll_items_run_idx")
      .on(t.runId)
      .where(sql`${t.runId} is not null`),
    unique().on(t.triggerId, t.itemId),
    index("poll_items_content_idx")
      .on(t.firstSeen)
      .where(sql`${t.contentRemovedAt} is null`),
    index("poll_items_deferred_idx")
      .on(t.firstSeen)
      .where(sql`${t.status} = 'deferred'`),
    index("poll_items_started_idx").on(t.triggerId, t.startedAt),
    index("poll_items_seen_idx").on(t.triggerId, t.firstSeen),
    oneOf(t.status, POLL_ITEM_STATUSES),
  ],
);

/**
 * A webhook delivery that came while its workspace was held (`triggers/webhooks.ts`), kept apart from it so that the
 * workspace itself doesn't change: an item of its trigger, by the same key, once the workspace is released.
 */
export const heldDeliveries = pgTable(
  "held_deliveries",
  {
    id: text("id").primaryKey(),
    triggerId: text("trigger_id")
      .notNull()
      .references(() => triggers.id, { onDelete: "cascade" }),
    itemId: text("item_id").notNull(),
    content: text("content").notNull(),
    bytes: integer("bytes").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    /** In the file of the move it is held for, as that file's own read found it (`exports/start.ts`): the others came too late for it. */
    exported: boolean("exported").notNull().default(false),
  },
  (t) => [unique().on(t.triggerId, t.itemId)],
);

export const fields = pgTable(
  "fields",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    tableId: text("table_id")
      .notNull()
      .references(() => tables.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: text("type", { enum: FIELD_TYPES }).notNull(),
    choices: jsonb("choices").$type<Choice[]>().notNull().default([]),
    // A reference field: the table whose rows it names. A table something points at can't be
    // deleted (`tables.delete` refuses): no cascade.
    referencesTableId: text("references_table_id").references((): AnyPgColumn => tables.id),
    /** 0 is the primary field. */
    position: integer("position").notNull(),
    /** Its name in the definition of its plugin's table, when it was made from one. */
    pluginField: text("plugin_field"),
  },
  (t) => [uniqueIndex("fields_table_name_idx").on(t.tableId, sql`lower(${t.name})`), oneOf(t.type, FIELD_TYPES)],
);

export const rows = pgTable(
  "rows",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    tableId: text("table_id")
      .notNull()
      .references(() => tables.id, { onDelete: "cascade" }),
    values: jsonb("values").$type<Record<string, Cell>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    // Grows each time its values change, given under its row lock (`rows_version`, a database trigger): its changes' order.
    version: bigint("version", { mode: "number" })
      .notNull()
      .default(sql`nextval('rows_version_seq')`),
  },
  (t) => [index("rows_table_idx").on(t.tableId, t.createdAt, t.id)],
);

/** Where rows' versions come from: one sequence, so a row's next version is above every one it had. */
export const rowsVersionSeq = pgSequence("rows_version_seq");

// Files uploaded to a table's attachment cells. The file's bytes are in the file store under its
// owner id and its id (`data/file-store.ts`): nothing in its key comes from the upload.
export const attachments = pgTable(
  "attachments",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").notNull(),
    /** The table it was uploaded to or written in; none while it is only a Job's (a file a tool returned). */
    tableId: text("table_id").references(() => tables.id, { onDelete: "cascade" }),
    /** The Job a tool returned it to: until a row of it is written, the file is only that Job's. */
    jobId: text("job_id").references(() => runs.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    /** The sniffed image type, else `application/octet-stream`. */
    mime: text("mime").notNull(),
    size: integer("size").notNull(),
    /** A sniffed PNG, JPEG, GIF or WebP: the only files served inline. */
    image: boolean("image").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("attachments_table_idx").on(t.tableId), index("attachments_job_idx").on(t.jobId)],
);

/**
 * What a marketplace row reads: a Git repository with a `.claude-plugin/marketplace.json`, or that
 * is one plugin (`.claude-plugin/plugin.json`: one entry, its root); a Git repository of skills
 * (`skills/<name>/SKILL.md`, no marketplace file: one entry), or that is one skill (a root
 * `SKILL.md`: one entry, that skill); or a skill site's `/.well-known/skills/index.json` (one entry).
 */
export const MARKETPLACE_KINDS = ["marketplace", "skill-repo", "well-known"] as const;
export type MarketplaceKind = (typeof MARKETPLACE_KINDS)[number];

// Plugin marketplaces: Git repositories with a `.claude-plugin/marketplace.json`, read at each
// sync. The built-in ones are seeded with the owner and can't be removed.
export const marketplaces = pgTable(
  "marketplaces",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    /** The marketplace's own name, from its last sync. */
    name: text("name").notNull(),
    url: text("url").notNull(),
    kind: text("kind", { enum: MARKETPLACE_KINDS }).notNull().default("marketplace"),
    builtIn: boolean("built_in").notNull().default(false),
    entries: jsonb("entries").$type<MarketplaceEntry[]>().notNull().default([]),
    syncedAt: timestamp("synced_at", { withTimezone: true }),
    /** Why the last sync failed; the entries are then the previous sync's. */
    syncError: text("sync_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("marketplaces_workspace_url").on(t.workspaceId, t.url), oneOf(t.kind, MARKETPLACE_KINDS)],
);

/** The kinds of what a plugin lists as created from it. */
export const CREATED_KINDS = ["table", "field", "agent", "trigger", "tool"] as const;

/**
 * What a plugin lists, by kind: the ids created from it (by approved proposals, or by setting up
 * its definitions). `from` maps a definition's key (`primitive:<name>`, `agent:<name>`,
 * `trigger:<name>`) to the id made from it, so a definition reads as set up while that row exists.
 */
export type PluginCreated = Partial<Record<(typeof CREATED_KINDS)[number], string[]>> & { from?: Record<string, string> };

const PLUGIN_SOURCES = ["marketplace", "generated"] as const;
const PLUGIN_LAYOUTS = ["claude", "standard"] as const;
// Installed plugins: an entry of a marketplace, read at commit `sha`. What it brings (a skill
// package, tools, agents) references it and, on uninstall, stays the owner's (`plugin_id` set
// null). What was created from it is listed in `created`; a `generated` one ("Generated: <business
// name>") owns nothing else, so removing it removes the record only.
export const plugins = pgTable(
  "plugins",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    description: text("description").notNull(),
    source: text("source", { enum: PLUGIN_SOURCES }).notNull().default("marketplace"),
    /** A marketplace plugin's entry; null for a generated one, as are `url` and `sha`. */
    marketplaceId: text("marketplace_id").references(() => marketplaces.id),
    entryName: text("entry_name"),
    /** The Git repository it was read from, at `sha`. */
    url: text("url"),
    sha: text("sha"),
    /** Resolved root in the imported Git tree; null for imports made before native identity was recorded. */
    nativeRoot: text("native_root"),
    /** How it was read: the Claude plugin layout, or Agent Plugins' (`standard`). */
    layout: text("layout", { enum: PLUGIN_LAYOUTS }).notNull().default("claude"),
    /** Everything the plugin offered when last read, imported or not. */
    components: jsonb("components").$type<PluginComponents>().notNull(),
    notImported: jsonb("not_imported").$type<NotImported[]>().notNull().default([]),
    /** Its `com.dispand` definitions as last read: registered, made only when set up. */
    definitions: jsonb("definitions").$type<PluginDefinitions>().notNull().default({ agents: [], primitives: [], triggers: [] }),
    created: jsonb("created").$type<PluginCreated>().notNull().default({}),
    /** The content digest of its `plugin_files` (`@dispand/runner-protocol/digest`), what a runner allows; null when none are kept. */
    digest: text("digest"),
    /** The version its manifest named when it was installed or last updated; null when it names none, or before it was kept. */
    version: text("version"),
    /** The content digest of the read it was installed or last updated from (`plugins/scans.ts`'s `readDigest`); null before it was kept. */
    contentDigest: text("content_digest"),
    /** The manager who set it to update by itself (`plugins/auto-update.ts`), as whom it moves; null: off. */
    autoUpdateBy: text("auto_update_by").references(() => user.id, { onDelete: "set null" }),
    /**
     * The newer commit the sweep found (`plugins/follow.ts`'s `followPlugins`): the latest scanned one with plugin scans, else the one its
     * marketplace lists; null when none is newer or it was never checked.
     */
    availableSha: text("available_sha"),
    /** When the hourly sweep last looked for its newer version (`followPlugins`), at most once a day; null: never. */
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    /**
     * The content digest (`readDigest`) of the read its native revision was pinned from, moved with the pin: what a
     * malicious scan withholds from new sessions (`plugins/native-withheld.ts`). Null with no revision, or pinned before it was kept.
     */
    nativeScanDigest: text("native_scan_digest"),
    /**
     * The content digest of its native revision (`@dispand/runner-protocol/digest`), over
     * `plugin_native_files`: what a conversation granted it mounts in the container runner. Moved by
     * a manager's own install or update, or a Job's that a person approved, never a Job's own
     * (`movesNativePin`); null when none is
     * kept (a plugin too large, or imported before native revisions were kept).
     */
    nativeDigest: text("native_digest"),
    /** The commit `native_digest` was read at: behind `sha` once a Job's own update moved the code without its pin. */
    nativeSha: text("native_sha"),
    /** Installed with its whole plugin kept for agents' grants (`nativeInstall`); read by nothing since the runner-wide install went. */
    nativeWanted: boolean("native_wanted").notNull().default(false),
    /** The runner / CLI pairs the person left out of that native install: never ticked by default in their review. */
    nativeDeclined: jsonb("native_declined").$type<{ runnerId: string; kind: string }[]>().notNull().default([]),
    /**
     * Read from a repository the skill directory gave (`plugins/community.ts`), as its skill package's own mark says, which a
     * plugin with no skill imported doesn't have: its native version reaches no session. Never unset.
     */
    community: boolean("community").notNull().default(false),
    installedAt: timestamp("installed_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("plugins_workspace_entry").on(t.workspaceId, t.marketplaceId, t.entryName),
    uniqueIndex("plugins_workspace_generated_idx")
      .on(t.workspaceId, t.name)
      .where(sql`${t.source} = 'generated'`),
    oneOf(t.source, PLUGIN_SOURCES),
    oneOf(t.layout, PLUGIN_LAYOUTS),
  ],
);

const TOOL_KINDS = ["http", "runner"] as const;
export const TRANSPORTS = ["streamable-http", "sse"] as const;
export type ToolTransport = (typeof TRANSPORTS)[number];
/** How an HTTP tool signs in: nothing, its sealed headers, or OAuth. */
export const AUTHS = ["none", "headers", "oauth"] as const;
export type ToolAuth = (typeof AUTHS)[number];
export const OAUTH_STATUSES = ["authorize", "connected", "reauthorize"] as const;
/**
 * Who may use a tool's shared account, as for any item (`access/check.ts`): the workspace, or a Custom list once Custom opens.
 * Never Private: an account for oneself alone is one's own sign-in on a tool of private accounts (`sign_in_mode`).
 */
export const TOOL_ACCESS = ["workspace"] as const;
/** Whose account a tool signs in with, as it was made: one for everyone, or each person's private one (`tool_sign_ins`). */
export const SIGN_IN_MODES = ["shared", "private"] as const;
export type SignInMode = (typeof SIGN_IN_MODES)[number];
/**
 * Tools: MCP servers agents and Tool steps call (`tools/`). `http` tools are called by URL from
 * the server (and by the CLIs), with headers sealed one by one (`headerAad(id, name, url)`, bound to the URL's origin);
 * `runner` tools add their own columns. Names are unique case-insensitively per owner among its
 * own tools, and within each plugin among that plugin's.
 */
export const tools = pgTable(
  "tools",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    // `http`: Dispand reaches it at `url`. `runner`: a runner runs it, the MCP server named
    // `runnerTool` in that runner's own config (Dispand never knows its command), or, with a
    // null `runnerTool`, its plugin's stdio server `pluginComponent`, which the runner starts
    // only as its own record allows (`plugins/servers.ts`).
    kind: text("kind", { enum: TOOL_KINDS }).notNull(),
    // Retargeting, or a listing that drops an action, invalidates reviewed grants, even when the tool is later pointed back or the action listed again.
    permissionRevision: integer("permission_revision").notNull().default(0),
    // With `urlSealed`, the URL's template (with its `${VAR}` placeholders), shown in place of it. Null for a runner tool.
    url: text("url"),
    // A URL holding secrets (a plugin server's `${VAR}` filled in), sealed with them as JSON
    // `{ url, secrets }` (`urlAad(id)`). Added with 0023: every row is written by `insertTool`
    // under its rules (secrets only in the path or query), so none holds a secret in its host.
    urlSealed: text("url_sealed"),
    transport: text("transport", { enum: TRANSPORTS }),
    // Header name (lower case) → sealed value. Never leaves the server; views list the names.
    headersSealed: jsonb("headers_sealed").$type<Record<string, string>>().notNull().default({}),
    // From the last listing that succeeded; `actionsError` says why the last one failed.
    actions: jsonb("actions").$type<ToolAction[]>().notNull().default([]),
    disabled: jsonb("disabled").$type<string[]>().notNull().default([]),
    actionsError: text("actions_error"),
    // The actions the last listing that succeeded left out, each one's schema being over the limit (`MAX_SCHEMA_BYTES`).
    actionsLeftOut: jsonb("actions_left_out").$type<string[]>().notNull().default([]),
    // The actions a poll may read, set by the owner; null: the ones the server marks read-only.
    // An action some agent must ask before using is never polled, whatever this says (`tools/pollable.ts`).
    pollable: jsonb("pollable").$type<string[]>(),
    refreshedAt: timestamp("refreshed_at", { withTimezone: true }),
    // The catalog entry it was installed from (`tools/catalog.ts`), if any.
    catalogId: text("catalog_id"),
    // The plugin it came from, and its MCP server's name there; it stays when the plugin goes.
    pluginId: text("plugin_id").references((): AnyPgColumn => plugins.id, { onDelete: "set null" }),
    pluginComponent: text("plugin_component"),
    upstream: jsonb("upstream").$type<Record<string, unknown>>(),
    overridden: jsonb("overridden").$type<string[]>().notNull().default([]),
    // A runner tool's runner, and the server's name in its config (one the runner reported in `hello`).
    runnerId: text("runner_id").references(() => runners.id),
    runnerTool: text("runner_tool"),
    // How an HTTP tool signs in: nothing, its sealed headers, or OAuth (`tools/oauth.ts`; no headers then).
    auth: text("auth", { enum: AUTHS }).notNull().default("none"),
    // `private`, an OAuth tool's only: each person connects their own account (`tool_sign_ins`), and the
    // columns below hold only the client a manager entered.
    signInMode: text("sign_in_mode", { enum: SIGN_IN_MODES }).notNull().default("shared"),
    // Who may use its shared account (`TOOL_ACCESS`). A tool of private accounts, a runner's tool and a plugin's stay Workspace (`access/procedures.ts`).
    access: text("access", { enum: TOOL_ACCESS }).notNull().default("workspace"),
    // OAuth only. The sealed state (`oauthAad(id)`): client information and tokens per issuer,
    // discovery, the owner's entered client, and a flow under way with its verifier. Never leaves the server.
    oauthSealed: text("oauth_sealed"),
    // `authorize` (never connected), `connected`, or `reauthorize` (its grant stopped working): shown without opening the seal.
    oauthStatus: text("oauth_status", { enum: OAUTH_STATUSES }),
    // SHA-256 of the `state` of the flow under way, which the callback finds the tool by.
    oauthStateHash: text("oauth_state_hash"),
    // Which grant at its provider the tokens are (`tools/grants.ts`): a keyed digest, never the account; `none` without tokens; null not read yet.
    oauthGrant: text("oauth_grant").default("none"),
    // The client id the owner entered (not a secret; its secret is sealed in `oauthSealed`).
    oauthClientId: text("oauth_client_id"),
    // When someone last signed it in through OAuth: what its agents send goes to that account since.
    signedInAt: timestamp("signed_in_at", { withTimezone: true }),
    // Who signed it in last: theirs and the managers' to sign in again once it stops working (the Inbox's Stuck group).
    signedInBy: text("signed_in_by").references((): AnyPgColumn => user.id, { onDelete: "set null" }),
    // Who connected the shared account it holds, or shared theirs: they may disconnect it, and connect it again once they did. Null for none,
    // on one connected before this was kept, and once they are deleted.
    connectedBy: text("connected_by").references(() => user.id, { onDelete: "set null" }),
    // Its calls and token refreshes under way, each by an id of its own, and since when: written before one goes, removed after it (`workspace/open-calls.ts`).
    openCalls: jsonb("open_calls").$type<Record<string, string>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("tools_workspace_name_idx").on(t.workspaceId, sql`coalesce(${t.pluginId}, '')`, sql`lower(${t.name})`),
    index("tools_oauth_state_idx").on(t.oauthStateHash),
    index("tools_oauth_grant_idx").on(t.oauthGrant),
    // One private row per catalog entry, or per address and transport of a tool not from the catalog; hashed, as an address may be too long to index.
    uniqueIndex("tools_private_idx")
      .on(t.workspaceId, sql`coalesce(${t.catalogId}, md5(${t.url}))`, t.transport)
      .where(sql`${t.signInMode} = 'private'`),
    oneOf(t.kind, TOOL_KINDS),
    oneOf(t.transport, TRANSPORTS),
    oneOf(t.auth, AUTHS),
    oneOf(t.signInMode, SIGN_IN_MODES),
    oneOf(t.oauthStatus, OAUTH_STATUSES),
    oneOf(t.access, TOOL_ACCESS),
  ],
);

/**
 * A person's own sign-in on a tool whose `sign_in_mode` is `private` (`tools/oauth-store.ts`): theirs alone, gone with them or the tool. One
 * that ends leaves its row, emptied and under another id: what was allowed on the last one names an id that is no more.
 */
export const toolSignIns = pgTable(
  "tool_sign_ins",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    toolId: text("tool_id")
      .notNull()
      .references(() => tools.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // As the tool's own columns, sealed for this person (`oauthAad(toolId, userId)`); the client a manager entered stays the tool's. Null once ended.
    oauthSealed: text("oauth_sealed"),
    oauthStatus: text("oauth_status", { enum: OAUTH_STATUSES }).notNull(),
    oauthStateHash: text("oauth_state_hash"),
    // Which grant at its provider the tokens are (`tools/grants.ts`): a keyed digest, never the account; `none` without tokens; null not read yet.
    oauthGrant: text("oauth_grant").default("none"),
    // A mailbox's own address, user and password, for a tool that signs in with them (`tools/mailbox.ts`), sealed for this person
    // (`mailboxAad`). Null for an OAuth sign-in, and once ended.
    settingsSealed: text("settings_sealed"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("tool_sign_ins_tool_user_idx").on(t.toolId, t.userId),
    index("tool_sign_ins_oauth_grant_idx").on(t.oauthGrant),
    uniqueIndex("tool_sign_ins_oauth_state_idx")
      .on(t.oauthStateHash)
      .where(sql`${t.oauthStateHash} is not null`),
    oneOf(t.oauthStatus, OAUTH_STATUSES),
  ],
);

/**
 * What a person answered about an agent using their own sign-in (`tools/sign-in-for.ts`): it is allowed, as they approved its first
 * call, unless they `removed` it since, which its triggers' polls stop at too, or `declined` it as a trigger's Job asked
 * (`tools/ask-later.ts`), which no such Job then asks again. Allowed again, it is neither.
 */
export const toolSignInAgents = pgTable(
  "tool_sign_in_agents",
  {
    signInId: text("sign_in_id")
      .notNull()
      .references(() => toolSignIns.id, { onDelete: "cascade" }),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    removed: boolean("removed").notNull().default(false),
    declined: boolean("declined").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.signInId, t.agentId] })],
);

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

/** How a table's file was read for search: whole, cut at a limit, nothing to read in it, not readable, or past what reading or indexing it may take. */
export const TEXT_STATES = ["ok", "cut", "none", "unreadable", "too-large"] as const;
export type TextState = (typeof TEXT_STATES)[number];

/**
 * The text of a file a table keeps, for search (`data/file-text.ts`): one row per file read, whatever came of it, so none is
 * read twice. It goes with its file. The vectors are of the text folded (`foldText`), as a query must be.
 */
export const attachmentTexts = pgTable(
  "attachment_texts",
  {
    attachmentId: text("attachment_id")
      .primaryKey()
      .references(() => attachments.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** As read, for passages; empty when nothing was. */
    text: text("text").notNull(),
    vectorEn: tsvector("vector_en").notNull(),
    vectorFr: tsvector("vector_fr").notNull(),
    state: text("state", { enum: TEXT_STATES }).notNull(),
    extractedAt: timestamp("extracted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("attachment_texts_workspace_idx").on(t.workspaceId),
    index("attachment_texts_en_idx").using("gin", t.vectorEn),
    index("attachment_texts_fr_idx").using("gin", t.vectorFr),
    oneOf(t.state, TEXT_STATES),
  ],
);

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({ dataType: () => "bytea" });

/**
 * The skill directory's results a workspace's searches read (`skills_search`), latest read per skill: what makes
 * an install from its repository a community skill (`plugins/community.ts`), and the installs and audits its card shows.
 * `repository` is the repository's identity (`repositoryKey`: `github.com/owner/repo`, lower case), however its address is spelled.
 */
export const directorySkills = pgTable(
  "directory_skills",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** The directory's id of the skill. */
    skillId: text("skill_id").notNull(),
    repository: text("repository").notNull(),
    name: text("name").notNull(),
    page: text("page").notNull(),
    installs: bigint("installs", { mode: "number" }).notNull(),
    audits: jsonb("audits").$type<{ provider: string; status: string; riskLevel?: string; auditedAt?: string }[]>().notNull(),
    readAt: timestamp("read_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.skillId] }), index("directory_skills_repository_idx").on(t.workspaceId, t.repository)],
);

// Skill packages: one or more skills (a folder each, with its `SKILL.md`) and their files. A
// user-made package holds one skill named like it; a plugin's (`plugin_id`, set by plugin installs)
// holds the plugin's skills and is read-only while the plugin is installed (an uninstall deletes it,
// or detaches it as the owner's own when an agent uses it), like the built-in one (`built_in`, one per owner:
// the platform skill, written from the build's files by `syncPlatformSkill`). Every file path
// passes `isSafeRelativePath`.
/** Who a skill package is open to (`accessible`): its owner alone, or everyone who may open its workspace. A plugin's and the built-in one are always the workspace's. */
export const SKILL_ACCESS = ["private", "workspace"] as const;

export const skillPackages = pgTable(
  "skill_packages",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    description: text("description").notNull(),
    pluginId: text("plugin_id").references((): AnyPgColumn => plugins.id, { onDelete: "set null" }),
    builtIn: boolean("built_in").notNull().default(false),
    /**
     * Installed through the skill directory (`plugins/community.ts`): third-party instructions, so every Job of an agent
     * carrying it is steered from its start (`engine/steering.ts`). Set at install, kept through updates and uninstall.
     */
    community: boolean("community").notNull().default(false),
    // Purged, its owner takes their Private skills with them (`dispand_person_deleted()`); a Workspace one stays, with no owner.
    access: text("access", { enum: SKILL_ACCESS }).notNull().default("workspace"),
    // A hash of its files, set with them (`store`); null until they are next written.
    fingerprint: text("fingerprint"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("skill_packages_workspace_name").on(t.workspaceId, t.name),
    uniqueIndex("skill_packages_one_built_in_idx")
      .on(t.workspaceId)
      .where(sql`${t.builtIn}`),
    oneOf(t.access, SKILL_ACCESS),
  ],
);

/**
 * The tools an agent gets, locked, with a package (`requiredToolIds`): gone with the package, or with
 * the tool (a person's delete of one is refused while a package requires it, `toolHolder`).
 */
export const skillPackageTools = pgTable(
  "skill_package_tools",
  {
    packageId: text("package_id")
      .notNull()
      .references(() => skillPackages.id, { onDelete: "cascade" }),
    toolId: text("tool_id")
      .notNull()
      .references(() => tools.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.packageId, t.toolId] }), index("skill_package_tools_tool_idx").on(t.toolId)],
);

export const skills = pgTable(
  "skills",
  {
    id: text("id").primaryKey(),
    packageId: text("package_id")
      .notNull()
      .references(() => skillPackages.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull(),
  },
  (t) => [unique("skills_package_name").on(t.packageId, t.name)],
);

export const skillFiles = pgTable(
  "skill_files",
  {
    packageId: text("package_id")
      .notNull()
      .references(() => skillPackages.id, { onDelete: "cascade" }),
    /** `<skill>/<path inside the skill>`. */
    path: text("path").notNull(),
    content: bytea("content").notNull(),
  },
  (t) => [primaryKey({ columns: [t.packageId, t.path] })],
);

/**
 * A standard plugin's files, kept when it has a stdio server: a runner that allowed the plugin
 * fetches them (`GET /runner/plugins/<tool id>`) and recomputes their digest. The plugin's own
 * copy, no owner data: gone with the plugin.
 */
export const pluginFiles = pgTable(
  "plugin_files",
  {
    pluginId: text("plugin_id")
      .notNull()
      .references(() => plugins.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    content: bytea("content").notNull(),
  },
  (t) => [primaryKey({ columns: [t.pluginId, t.path] })],
);

/**
 * A plugin's whole files at its pinned native revision (`plugins.native_digest`), what a container
 * runner mounts for a conversation granted it (`GET /runner/native-plugins/<plugin id>`). Written
 * only with that digest, by the install or update that moves it, so a revision stays servable for
 * as long as it is pinned.
 */
export const pluginNativeFiles = pgTable(
  "plugin_native_files",
  {
    pluginId: text("plugin_id")
      .notNull()
      .references(() => plugins.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    content: bytea("content").notNull(),
  },
  (t) => [primaryKey({ columns: [t.pluginId, t.path] })],
);

const CONFLICT_KINDS = ["tool", "trigger", "table", "skill_file"] as const;
const CONFLICT_STATUSES = ["stem", "approval", "open"] as const;
/**
 * A plugin's skill files as the plugin has them (`plugins/`), beside `skill_files`, which holds the
 * files in effect: a path whose content differs is its owner's change, one only there is a file
 * they added, one only here a file they removed. Empty for a package that is its owner's own.
 */
/**
 * An update's conflict the owner handed to Stem (`plugins/resolve.ts`): one field of one of the
 * plugin's agents, tools or triggers that both the owner and the update changed. `mine` and
 * `next` are the two values it was handed off against: a decision applies only while the field
 * is still `mine` and the plugin's value still `next`, else it reopens. `merged` holds a value
 * Stem proposed that waits for the owner's Approval. Gone with its plugin; deleted when its
 * element becomes the owner's own.
 */
export const pluginConflicts = pgTable(
  "plugin_conflicts",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    pluginId: text("plugin_id")
      .notNull()
      .references(() => plugins.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: CONFLICT_KINDS }).notNull(),
    elementId: text("element_id").notNull(),
    field: text("field").notNull(),
    old: jsonb("old"),
    mine: jsonb("mine"),
    next: jsonb("next"),
    /** `stem` while Stem decides, `approval` while its merged value waits for the owner, `open` when it is the owner's to decide again. */
    status: text("status", { enum: CONFLICT_STATUSES }).notNull(),
    merged: jsonb("merged"),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("plugin_conflicts_field_idx").on(t.kind, t.elementId, t.field),
    index("plugin_conflicts_run_idx").on(t.runId),
    oneOf(t.kind, CONFLICT_KINDS),
    oneOf(t.status, CONFLICT_STATUSES),
  ],
);

const READING_STATUSES = ["reading", "nothingUsed", "nothingToChange", "drafted", "failed"] as const;
export type ReadingStatus = (typeof READING_STATUSES)[number];
export type ReadingFacts = {
  uses: { element: string; use: { kind: string; id: string; name: string; ownerId: string | null }; via: string; edited: boolean }[];
  changed: string[];
  /** The digest of each text the reading Job was shown whole, by `<use>|<field>`: what a fix's edit must still find. */
  shown?: Record<string, string>;
  /** The version had no release notes: Stem read only what changed in its files. */
  noNotes?: true;
};
/**
 * Stem's reading of one newer version of a plugin (`plugins/release-notes-job.ts`): one per plugin and target commit, whatever
 * retries, so a version is read once. `reading` while its Job runs; then what it found. `reason`: why it failed, a kind.
 */
export const pluginReadings = pgTable(
  "plugin_readings",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    pluginId: text("plugin_id")
      .notNull()
      .references(() => plugins.id, { onDelete: "cascade" }),
    sha: text("sha").notNull(),
    /** The version its manifest names, when it names one. */
    version: text("version"),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    status: text("status", { enum: READING_STATUSES }).notNull(),
    reason: text("reason"),
    /** What it was given to judge, computed by code: each use of what changed (`pluginUses`), and the changed elements (`<kind>:<id>`). */
    facts: jsonb("facts").$type<ReadingFacts>().notNull().default({ uses: [], changed: [] }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("plugin_readings_target_idx").on(t.pluginId, t.sha), oneOf(t.status, READING_STATUSES)],
);

export const skillFileUpstream = pgTable(
  "skill_file_upstream",
  {
    packageId: text("package_id")
      .notNull()
      .references(() => skillPackages.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    content: bytea("content").notNull(),
  },
  (t) => [primaryKey({ columns: [t.packageId, t.path] })],
);

/**
 * The skill packages and tools chosen for an agent. `agent_tools` holds the explicit tools only:
 * the ones its packages require come with them (`agents/tools.ts`). A package or tool an agent
 * uses can't be deleted (no cascade): its procedure says which agent holds it.
 */
export const agentSkills = pgTable(
  "agent_skills",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    packageId: text("package_id")
      .notNull()
      .references(() => skillPackages.id),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.packageId] }), index("agent_skills_package_idx").on(t.packageId)],
);

/**
 * The native plugins granted to an agent (`agents.setNativePlugins`), a manager's choice, separate
 * from its skill packages: in the container runner, its conversations mount each one whole. Read
 * at each start and resume; a restricted session gets none. Removing the plugin removes the grant.
 */
export const agentNativePlugins = pgTable(
  "agent_native_plugins",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    pluginId: text("plugin_id")
      .notNull()
      .references(() => plugins.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.pluginId] }), index("agent_native_plugins_plugin_idx").on(t.pluginId)],
);

/**
 * The people an agent may ask outside a chat (`agents/escalations.ts`). Picking one is a person's
 * choice on the agent's page, never a plugin's. Read only while the agent's `escalate_mode` is
 * `whitelist`; a row for someone no longer a member stays, and is skipped.
 */
export const agentEscalations = pgTable(
  "agent_escalations",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.userId] }), index("agent_escalations_user_idx").on(t.userId)],
);

/**
 * The agents an agent may consult (`agents/consults.ts`). Naming one is a grant: a person on the
 * agent's page, or an approved proposal. Read only while the agent's `consult_mode` is `whitelist`.
 */
export const agentConsults = pgTable(
  "agent_consults",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    consultedId: text("consulted_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.consultedId] }), index("agent_consults_consulted_idx").on(t.consultedId)],
);

export const agentTools = pgTable(
  "agent_tools",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    toolId: text("tool_id")
      .notNull()
      .references(() => tools.id),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.toolId] }), index("agent_tools_tool_idx").on(t.toolId)],
);

const TOOL_DECISIONS = ["run", "ask", "off"] as const;
type SavedLimits = Limits & { schema: string; strictTarget: string | null; ended?: "tool" | "input" };

/**
 * What an agent may do with a tool's action, as a person decided it, whichever way the agent has the tool: one row per
 * action, written only by `agents/tool-ask.ts`. No row: it asks. An Off or an Ask holds as long as the agent and the tool
 * exist. A Run ends when the agent loses the tool, when the tool is pointed at another server, or when its server stops
 * listing the action; under strict permissions, it holds only for what was reviewed (`strictTarget`). Its limits end as a Run does,
 * and when the action's input changes (`schema`: its fingerprint as they were set); ended, they stay to be shown and set again.
 */
export const agentToolDecisions = pgTable(
  "agent_tool_decisions",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    toolId: text("tool_id")
      .notNull()
      .references(() => tools.id, { onDelete: "cascade" }),
    action: text("action").notNull(),
    decision: text("decision", { enum: TOOL_DECISIONS }).notNull(),
    // Of a Run alone.
    strictTarget: text("strict_target"),
    // What a person let run unasked, or refused, by its arguments, whatever the decision is now; none: null.
    limits: jsonb("limits").$type<SavedLimits>(),
  },
  (t) => [
    primaryKey({ columns: [t.agentId, t.toolId, t.action] }),
    index("agent_tool_decisions_tool_idx").on(t.toolId),
    oneOf(t.decision, TOOL_DECISIONS),
    check("agent_tool_decisions_strict_target_check", sql`${t.decision} = 'run' or ${t.strictTarget} is null`),
  ],
);

/** The tables an agent's Jobs may work on while its `all_tables` is false: gone with the table or the agent. */
export const agentTables = pgTable(
  "agent_tables",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    tableId: text("table_id")
      .notNull()
      .references(() => tables.id, { onDelete: "cascade" }),
    /** Given by the template the agent follows: the template's name for the table, which a rename of the table keeps; null for the owner's. */
    templateName: text("template_name"),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.tableId] }), index("agent_tables_table_idx").on(t.tableId)],
);

/**
 * Audit: one row per thing an agent's work did or met, written only by
 * `audit/record.ts`. A row names what was touched (ids, names, counts, kinds), never its content.
 * `job_id` has no foreign key: a row outlives its Job.
 */
export const audit = pgTable(
  "audit",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // Who the row is filed under; null once that person is deleted: the row stays.
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    actor: jsonb("actor").$type<AuditActor>().notNull(),
    // The acting agent (a Job's, or one acting unattended): what the agent filter reads.
    actorAgentId: text("actor_agent_id"),
    jobId: text("job_id"),
    action: text("action", { enum: AUDIT_ACTIONS }).notNull(),
    resourceType: text("resource_type", { enum: AUDIT_RESOURCES }).notNull(),
    resourceId: text("resource_id"),
    result: text("result", { enum: AUDIT_RESULTS }).notNull(),
    details: jsonb("details").$type<AuditDetails>().notNull(),
    traceId: text("trace_id"),
  },
  (t) => [
    index("audit_workspace_at_idx").on(t.workspaceId, t.at.desc(), t.id.desc()),
    index("audit_workspace_job_idx").on(t.workspaceId, t.jobId, t.at),
    index("audit_workspace_action_idx").on(t.workspaceId, t.action, t.at),
    index("audit_at_idx").on(t.at),
    oneOf(t.action, AUDIT_ACTIONS),
    oneOf(t.resourceType, AUDIT_RESOURCES),
    oneOf(t.result, AUDIT_RESULTS),
  ],
);

/**
 * A connector grant (`connector/`): one person's connection of one AI host client (`client_id`, its URL)
 * to one workspace, under the label Dispand derived for the client. Recorded at Connect, it is pending
 * until its code is exchanged; it lives while it holds a live refresh token, read at use, and ends,
 * for good, only through `endGrant` (`ended_at`, `end_reason`). Its tokens name it by `reference_id`.
 */
export const connectorGrants = pgTable(
  "connector_grants",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    label: text("label").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endReason: text("end_reason", { enum: GRANT_END_REASONS }),
  },
  (t) => [
    index("connector_grants_user_idx").on(t.userId),
    index("connector_grants_workspace_idx").on(t.workspaceId),
    oneOf(t.endReason, GRANT_END_REASONS),
    check("connector_grants_end", sql`(${t.endedAt} is null) = (${t.endReason} is null)`),
  ],
);

/**
 * An access token (`tokens/`): one person's, for one workspace and the read groups they chose. Only its digest is stored,
 * with its first characters to show. Deleted when it ends early; past `ends_at` it stops, its row kept.
 * A table of its own, not Better Auth's api keys or the connector's grants: a token ends in the transaction that ends its person's membership, with its Audit row.
 */
export const accessTokens = pgTable(
  "access_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    groups: text("groups", { enum: TOKEN_GROUPS }).array().notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    prefix: text("prefix").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [index("access_tokens_user_idx").on(t.userId), index("access_tokens_workspace_idx").on(t.workspaceId)],
);

const MEMORY_SCOPES = ["workspace", "table", "agent", "person"] as const;
/**
 * Memory (`memory/`): one row per entry of the workspace's, a table's or an agent's memory, or of a person's private
 * memory with an agent (`person`: `person_id` and `agent_id`), as its current revision says. Exactly the scope's columns
 * are set, and the memory goes with each thing they name. `owner_id` says who
 * wrote it first, never whose it is. A removed entry keeps its row (`removed_at`) so it can be restored, and a later
 * write at its path brings it back. `accepted_at`: a person accepted the current revision, written
 * by an agent; cleared by the agent's next write.
 */
export const memories = pgTable(
  "memories",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "set null" }),
    scope: text("scope", { enum: MEMORY_SCOPES }).notNull(),
    tableId: text("table_id").references(() => tables.id, { onDelete: "cascade" }),
    agentId: text("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    personId: text("person_id").references(() => user.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    type: text("type", { enum: MEMORY_TYPES }).notNull(),
    body: text("body").notNull(),
    author: jsonb("author").$type<MemoryAuthor>().notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    revision: integer("revision").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("memories_scope_path_idx").on(t.workspaceId, t.scope, sql`coalesce(${t.tableId}, ${t.agentId}, '')`, sql`coalesce(${t.personId}, '')`, t.path),
    index("memories_table_idx").on(t.tableId),
    index("memories_agent_idx").on(t.agentId),
    index("memories_person_idx").on(t.personId),
    check(
      "memories_scope_check",
      sql`(${t.scope} = 'workspace' and ${t.tableId} is null and ${t.agentId} is null and ${t.personId} is null) or (${t.scope} = 'table' and ${t.tableId} is not null and ${t.agentId} is null and ${t.personId} is null) or (${t.scope} = 'agent' and ${t.agentId} is not null and ${t.tableId} is null and ${t.personId} is null) or (${t.scope} = 'person' and ${t.personId} is not null and ${t.agentId} is not null and ${t.tableId} is null)`,
    ),
    oneOf(t.type, MEMORY_TYPES),
  ],
);

/** Every revision of a memory entry, appended, never changed: who wrote what and when. A removal is one (`removed`). */
export const memoryRevisions = pgTable(
  "memory_revisions",
  {
    id: text("id").primaryKey(),
    memoryId: text("memory_id")
      .notNull()
      .references(() => memories.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    path: text("path").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    type: text("type", { enum: MEMORY_TYPES }).notNull(),
    body: text("body").notNull(),
    removed: boolean("removed").notNull().default(false),
    author: jsonb("author").$type<MemoryAuthor>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("memory_revisions_memory_revision").on(t.memoryId, t.revision), oneOf(t.type, MEMORY_TYPES)],
);

/** The install's VAPID key pair for Web Push (`push/keys.ts`), made on first need: one row, the private key sealed. */
export const pushKeys = pgTable("push_keys", {
  id: text("id").primaryKey(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

const LANGUAGES = ["en", "fr"] as const;
/**
 * A browser or device the owner allowed to get Web Push (`push/procedures.ts`): its push service
 * endpoint, its keys sealed, a label from its user agent, and the language that browser shows
 * (refreshed each time it subscribes again). Only items asked after `created_at` reach it.
 */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull().unique(),
    keys: text("keys").notNull(),
    label: text("label").notNull(),
    language: text("language", { enum: LANGUAGES }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [oneOf(t.language, LANGUAGES)],
);

/** Whether a delivery is on its way: set as it is claimed (`sent_at`), before it goes, and cleared once it went or failed (`workspace/at-work.ts`). */
const sending = () => boolean("sending").notNull().default(false);

/** An Inbox item pushed to a subscription (`push/sender.ts`): never sent to it again. */
export const pushDeliveries = pgTable(
  "push_deliveries",
  {
    questionId: text("question_id")
      .notNull()
      .references(() => questions.id, { onDelete: "cascade" }),
    subscriptionId: text("subscription_id")
      .notNull()
      .references(() => pushSubscriptions.id, { onDelete: "cascade" }),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
    sending: sending(),
  },
  (t) => [
    primaryKey({ columns: [t.questionId, t.subscriptionId] }),
    index("push_deliveries_subscription_idx").on(t.subscriptionId),
    index("push_deliveries_sending_idx")
      .on(t.sentAt)
      .where(sql`${t.sending}`),
  ],
);

/**
 * A failed Job pushed to a subscription (`push/sender.ts`): never sent to it again, and no later
 * failure from the same source (`failureSource`) is pushed to it while one pushed waits for an acknowledgement.
 */
export const pushFailureDeliveries = pgTable(
  "push_failure_deliveries",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    subscriptionId: text("subscription_id")
      .notNull()
      .references(() => pushSubscriptions.id, { onDelete: "cascade" }),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
    sending: sending(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.subscriptionId] }),
    index("push_failure_deliveries_subscription_idx").on(t.subscriptionId),
    index("push_failure_deliveries_sending_idx")
      .on(t.sentAt)
      .where(sql`${t.sending}`),
  ],
);

/**
 * What a person hears about and how (Your profile's Notifications, `push/settings.ts`). No row: the
 * defaults, the same as each column's.
 */
export const notificationSettings = pgTable(
  "notification_settings",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    /** An approval, a question or a notice waits for them in the Inbox. */
    waiting: boolean("waiting").notNull().default(true),
    /** A Job of theirs (`runs.owner_id`) failed. */
    jobFailed: boolean("job_failed").notNull().default(true),
    /** An agent left them a note (`notes/notes.ts`): off unless they turn it on, so notes never become noise. */
    note: boolean("note").notNull().default(false),
    /** By Web Push, on each device they turned notifications on for. */
    push: boolean("push").notNull().default(true),
    /** By e-mail to their verified address, where the install sends mail: at most one an hour per workspace (`notifications/email.ts`). */
    email: boolean("email").notNull().default(false),
    /** When e-mail was last turned on: only what comes after it is mailed. */
    emailOnAt: timestamp("email_on_at", { withTimezone: true }),
    /** The hour of their morning summary (`notifications/summary.ts`), null when off, and the IANA zone it is read in. */
    summaryHour: smallint("summary_hour"),
    summaryTimeZone: text("summary_time_zone"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("notification_settings_summary", sql`${t.summaryHour} is null or (${t.summaryHour} between 5 and 11 and ${t.summaryTimeZone} is not null)`)],
);

/**
 * A person's last morning summary in a workspace (`notifications/summary.ts`). A row of its own, as an organization's owner
 * has none in `workspace_members`.
 */
export const morningSummaries = pgTable(
  "morning_summaries",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** The day it was last claimed, in the person's zone: claimed before it is sent, and kept when there was nothing to say. */
    summarizedOn: date("summarized_on", { mode: "string" }).notNull(),
    /** The period of the last one that reached them: the next starts where it ended. No `from`: none has yet, and the next starts at `at`. */
    summarizedFrom: timestamp("summarized_from", { withTimezone: true }),
    summarizedAt: timestamp("summarized_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] }), index("morning_summaries_user_idx").on(t.userId)],
);

/** When a person was last mailed about a workspace (claimed before it is sent): their next e-mail about it waits an hour. */
export const emailSends = pgTable(
  "email_sends",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
    sending: sending(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.workspaceId] }),
    index("email_sends_workspace_idx").on(t.workspaceId),
    index("email_sends_sending_idx")
      .on(t.sentAt)
      .where(sql`${t.sending}`),
  ],
);

/** A waiting item a person was told of by e-mail (`notifications/email.ts`): it isn't mailed again. */
export const emailDeliveries = pgTable(
  "email_deliveries",
  {
    questionId: text("question_id")
      .notNull()
      .references(() => questions.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.questionId, t.userId] }), index("email_deliveries_user_idx").on(t.userId)],
);

/** A failed Job a person was told of by e-mail: as `push_failure_deliveries`, once per source until acknowledged. */
export const emailFailureDeliveries = pgTable(
  "email_failure_deliveries",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.userId] }), index("email_failure_deliveries_user_idx").on(t.userId)],
);

/**
 * A note an agent left its person without stopping (`notes/notes.ts`): plain text from a Job outside a chat, for the
 * person an Approval of that Job would go to (`addresseeOf`). The Inbox's Updates list it; nothing waits on it, so the
 * bell never counts it. Its text is the Job's content: it goes with it (`retention/runs.ts`).
 */
export const notes = pgTable(
  "notes",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    addresseeId: text("addressee_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** When its person marked it read. */
    readAt: timestamp("read_at", { withTimezone: true }),
    /** When it went in an e-mail to its person (`notifications/email.ts`): never mailed again. */
    emailedAt: timestamp("emailed_at", { withTimezone: true }),
  },
  (t) => [index("notes_run_idx").on(t.runId), index("notes_addressee_idx").on(t.addresseeId, t.createdAt)],
);

/** A note pushed to a subscription (`push/sender.ts`): never sent to it again. */
export const notePushDeliveries = pgTable(
  "note_push_deliveries",
  {
    noteId: text("note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    subscriptionId: text("subscription_id")
      .notNull()
      .references(() => pushSubscriptions.id, { onDelete: "cascade" }),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
    sending: sending(),
  },
  (t) => [
    primaryKey({ columns: [t.noteId, t.subscriptionId] }),
    index("note_push_deliveries_subscription_idx").on(t.subscriptionId),
    index("note_push_deliveries_sending_idx")
      .on(t.sentAt)
      .where(sql`${t.sending}`),
  ],
);

/**
 * A part of an encrypted archive that waits to be loaded into a workspace (`imports/staged.ts`): its bytes are in the file
 * store under `IMPORTS` and its id. An upload is the parts of one workspace and one person, each where the last one ended.
 */
export const importParts = pgTable(
  "import_parts",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    startsAt: bigint("starts_at", { mode: "number" }).notNull(),
    size: integer("size").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("import_parts_place").on(t.workspaceId, t.ownerId, t.startsAt)],
);

/**
 * What an import keeps for someone it invited, until they accept (`imports/held.ts`, `imports/join.ts`): their private things, each as the
 * archive's record with this install's ids, and which things they made, are named in or have to turn on again. No procedure returns one, but
 * the name of whom a trigger waits for. `person_id`: the id the workspace's JSON names them by meanwhile, which is no account's.
 */
export const heldRecords = pgTable(
  "held_records",
  {
    id: text("id").primaryKey(),
    position: integer("position").generatedAlwaysAsIdentity(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    personId: text("person_id").notNull(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    /** The new id of what the record is of; null for one with none of its own. */
    recordId: text("record_id"),
    /** The private conversation it is part of, whose content the organization's retention removes. */
    conversationId: text("conversation_id"),
    record: jsonb("record").$type<Record<string, unknown>>().notNull(),
    /** The record itself, of a way they sign in: only for another export. `record` is empty then. */
    recordSealed: text("record_sealed"),
    /** What the retention counts from: the end of its conversation, else the import. */
    since: timestamp("since_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("held_records_person_idx").on(t.workspaceId, t.email),
    index("held_records_record_idx").on(t.recordId),
    index("held_records_since_idx").on(t.since),
  ],
);
