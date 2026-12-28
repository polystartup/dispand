import { MAX_PLAN_WINDOWS, ID as MAX_NAME, PlanWindow, SHORT, SubscriptionStatus } from "@dispand/runner-protocol";
import { z } from "zod";
import { MAX_FIELD } from "../connector/connect.ts";
import { GRANT_END_REASONS } from "../connector/model.ts";
import { SubscribeInput } from "../push/procedures.ts";
import { StorableText } from "../text.ts";
import { Id, type InstallKind, MAX_INLINE, Named, only, Person, Time } from "./format.ts";
import { Apart, JsonText, MAX_LISTED, PlanCaps } from "./setup.ts";

// The records an install ties to its people and its own address: how they sign in, the organization, subscriptions on runners,
// connected AI apps and notifications. What of them an import writes depends on the install that receives them. Those that
// hold a secret are entries of the `secrets/` folder (`HOLDS_SECRETS`, `format.ts`): sealed values are given opened, hashes as they are.

const Name = StorableText(MAX_NAME);
const Short = StorableText(SHORT);
const Json = Apart(JsonText(MAX_INLINE, false));
/** A text of a client's own document, which is 5 KiB at most (`@better-auth/cimd`), or an address or a scope a token names. */
const Said = StorableText(6 * 1024);
const Listed = z.array(Said).max(MAX_LISTED);
const Whether = z.boolean().nullable();

/** A way a person signs in: a password, or a provider's account. */
const AccountRecord = only({
  id: Id("accounts"),
  personId: Id("people"),
  providerId: Name.min(1),
  /** The provider's name for them; null for a password's, which is the person's own id in their install. */
  accountId: Short.nullable(),
  /** The hash of their password, as it is stored. */
  password: Short.nullable(),
  scope: Short.nullable(),
  createdAt: Time,
  updatedAt: Time,
  /**
   * Their two-factor sign-in, on their password's account only: its secret and backup codes opened, as Better Auth seals
   * them with its install's own secret (`two_factor`). The failed tries it counted start over.
   */
  twoFactor: only({ secret: Short.min(1), backupCodes: Short.min(1), verified: z.boolean() }).nullable(),
});

const Days = z.int32();
/** The organization the workspace is of. Who is in it is with each person (`organizationRole`). The bytes its files take are counted again. */
const OrganizationRecord = only({
  id: Id("organizations"),
  name: Short,
  /** Null for no limit. */
  filesQuotaBytes: z.int().min(0).nullable(),
  personRetentionDays: Days,
  auditRetentionDays: Days,
  contentRetentionDays: Days,
});

/** A person's own subscription on a runner's CLI, with its plan's limits as last reported. */
const EnrollmentRecord = only({
  id: Id("enrollments"),
  /** Its id in the install it comes from, by which its runner keeps the sign-in: it refuses any other. */
  enrolledAs: Name.min(1),
  runnerId: Id("runners"),
  personId: Id("people"),
  harness: SubscriptionStatus.shape.harness,
  identity: SubscriptionStatus.shape.identity,
  signInNeeded: z.boolean(),
  createdAt: Time,
  limits: only({
    windows: z
      .array(
        only({
          minutes: PlanWindow.shape.minutes,
          usedPercent: PlanWindow.shape.usedPercent,
          resetsAt: PlanWindow.shape.resetsAt.unwrap().nullable(),
          model: PlanWindow.shape.model.unwrap().nullable(),
          /** For one an earlier report told of than the last. */
          reportedAt: Time.nullable(),
        }),
      )
      .max(MAX_PLAN_WINDOWS),
    reached: z.boolean(),
    reportedAt: Time,
  }).nullable(),
});
/** What lets a step spend one, for minutes. An enrollment since replaced is gone. */
const PersonalGrantRecord = only({
  id: Id("personalGrants"),
  stepId: Id("steps"),
  runnerId: Id("runners"),
  enrollmentId: Named("enrollments"),
  personId: Named("people"),
  expiresAt: Time,
  createdAt: Time,
});

/** The limits a person set on their own subscriptions of one CLI, whichever runner they are on. */
const PlanCapsRecord = only({ id: Id("planCaps"), personId: Id("people"), harness: SubscriptionStatus.shape.harness, caps: PlanCaps, updatedAt: Time });

/** An AI app, as its own document describes it. */
const ClientRecord = only({
  id: Id("clients"),
  /** Its `client_id`: the address of its document. */
  identifier: StorableText(MAX_FIELD).min(1),
  secret: Short.nullable(),
  discoveryId: Short.nullable(),
  disabled: Whether,
  skipConsent: Whether,
  enableEndSession: Whether,
  subjectType: Said.nullable(),
  scopes: Listed.nullable(),
  clientCredentialsScopes: Listed.nullable(),
  personId: Person,
  createdAt: Time.nullable(),
  updatedAt: Time.nullable(),
  name: Said.nullable(),
  uri: Said.nullable(),
  icon: Said.nullable(),
  contacts: Listed.nullable(),
  tos: Said.nullable(),
  policy: Said.nullable(),
  softwareId: Said.nullable(),
  softwareVersion: Said.nullable(),
  softwareStatement: Said.nullable(),
  redirectUris: Listed,
  postLogoutRedirectUris: Listed.nullable(),
  backchannelLogoutUri: Said.nullable(),
  backchannelLogoutSessionRequired: Whether,
  tokenEndpointAuthMethod: Said.nullable(),
  applicationType: Said.nullable(),
  /** JSON, but as its document has it: it may hold what the database's own can't (`\u0000`). */
  jwks: Apart(StorableText(MAX_INLINE)).nullable(),
  jwksUri: Said.nullable(),
  grantTypes: Listed.nullable(),
  responseTypes: Listed.nullable(),
  requirePKCE: Whether,
  dpopBoundAccessTokens: Whether,
  metadata: Json.nullable(),
});
/** What tokens are for: the install's own `/mcp`, by its whole address then. */
const ResourceRecord = only({
  id: Id("resources"),
  identifier: Said.min(1),
  name: Said,
  accessTokenTtl: z.int32().nullable(),
  refreshTokenTtl: z.int32().nullable(),
  signingAlgorithm: Said.nullable(),
  signingKeyId: Said.nullable(),
  allowedScopes: Listed.nullable(),
  customClaims: Json.nullable(),
  dpopBoundAccessTokensRequired: Whether,
  disabled: Whether,
  createdAt: Time.nullable(),
  updatedAt: Time.nullable(),
  policyVersion: z.int32().nullable(),
  metadata: Json.nullable(),
});
const ClientResourceRecord = only({
  id: Id("clientResources"),
  clientId: Id("clients"),
  resourceId: Id("resources"),
  metadata: Json.nullable(),
  createdAt: Time.nullable(),
});
/** A person's connection of an AI app to the workspace: over once it has ended. */
const ConnectionRecord = only({
  id: Id("connections"),
  personId: Id("people"),
  clientId: Named("clients"),
  label: Short,
  createdAt: Time,
  endedAt: Time.nullable(),
  endReason: z.enum(GRANT_END_REASONS).nullable(),
}).refine((c) => (c.endedAt === null) === (c.endReason === null), { path: ["endReason"] });

const issued = {
  clientId: Id("clients"),
  connectionId: Named("connections").nullable(),
  /** Issued in a browser's session, which stays in its install: an access token dies with it, a refresh token doesn't. */
  inSession: z.boolean(),
  /** The hash of the code it was issued for: a second use of that one revokes it. */
  code: Short.nullable(),
  /** The whole addresses it is for. */
  resources: Listed.nullable(),
  requestedUserInfoClaims: Listed.nullable(),
  expiresAt: Time.nullable(),
  createdAt: Time.nullable(),
  revoked: Time.nullable(),
  confirmation: Json.nullable(),
  scopes: Listed,
};
/** A token's hash, as the product stores it (`storedToken`). */
const Hash = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const RefreshTokenRecord = only({
  id: Id("refreshTokens"),
  hash: Hash,
  personId: Id("people"),
  ...issued,
  rotatedAt: Time.nullable(),
  rotationReplayExpiresAt: Time.nullable(),
  authTime: Time.nullable(),
});
const AccessTokenRecord = only({
  id: Id("accessTokens"),
  hash: Hash.nullable(),
  personId: Person,
  ...issued,
  refreshTokenId: Id("refreshTokens").nullable(),
});
const ConsentRecord = only({
  id: Id("consents"),
  clientId: Id("clients"),
  personId: Person,
  connectionId: Named("connections").nullable(),
  resources: Listed.nullable(),
  requestedUserInfoClaims: Listed.nullable(),
  scopes: Listed,
  createdAt: Time.nullable(),
  updatedAt: Time.nullable(),
});
/** An app's signed proof of itself, by its digest, until it expires: it is taken once. */
const AssertionRecord = only({ id: Id("assertions"), digest: Name.min(1), expiresAt: Time });

// Built from a constant count of characters, never from input.
// nosemgrep
const key = (characters: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${characters}}$`));
/** The install's one pair, which every browser's subscription was made with: the private one opened. */
const PushKeyRecord = only({ id: Id("pushKeys"), publicKey: key(87), privateKey: key(43), createdAt: Time });
const subscribed = SubscribeInput.shape;
/** A browser a person gets notifications in. Its address is a secret too: whoever has it and the keys reaches it. */
const PushSubscriptionRecord = only({
  id: Id("pushSubscriptions"),
  personId: Id("people"),
  endpoint: subscribed.endpoint,
  keys: only(subscribed.keys.shape),
  label: Short,
  language: subscribed.language,
  createdAt: Time,
});
/** A question, a Job that failed or a note a browser was told of: never again, but a Job that failed again since. */
const PushDeliveryRecord = only({
  id: Id("pushDeliveries"),
  aboutId: z.union([Id("questions"), Id("jobs"), Id("notes")]),
  subscriptionId: Id("pushSubscriptions"),
  sentAt: Time,
});
/** What a person hears about, and how. One who changed none has no record. */
const NotificationSettingsRecord = only({
  id: Id("notificationSettings"),
  personId: Id("people"),
  waiting: z.boolean(),
  jobFailed: z.boolean(),
  note: z.boolean(),
  push: z.boolean(),
  email: z.boolean(),
  /** When e-mail was last turned on: only what comes after it is mailed. */
  emailOnAt: Time.nullable(),
  /** The hour their morning summary comes at, null for none, and the zone it is read in. */
  summaryHour: z.int().min(5).max(11).nullable(),
  summaryTimeZone: StorableText(64).nullable(),
  updatedAt: Time,
}).refine((s) => s.summaryHour === null || s.summaryTimeZone !== null, { path: ["summaryTimeZone"] });
/** A person's last morning summary of the workspace, so that the next one neither repeats nor skips. */
const SummaryRecord = only({
  id: Id("summaries"),
  personId: Id("people"),
  /** The day it was last taken, on their clock. */
  on: z.iso.date().refine((day) => day >= "1000"),
  /** The period of the last one that reached them: the next starts where it ended. */
  from: Time.nullable(),
  at: Time.nullable(),
});
/** When a person was last mailed about the workspace: their next e-mail waits an hour. */
const EmailSendRecord = only({ id: Id("emailSends"), personId: Id("people"), sentAt: Time });
/** What a person was mailed, as `pushDeliveries` say it of a browser. A note says it itself (`emailedAt`). */
const EmailDeliveryRecord = only({
  id: Id("emailDeliveries"),
  aboutId: z.union([Id("questions"), Id("jobs")]),
  personId: Id("people"),
  sentAt: Time,
});

/** The schema of each kind's records. */
export const INSTALL = {
  accounts: AccountRecord,
  organizations: OrganizationRecord,
  enrollments: EnrollmentRecord,
  personalGrants: PersonalGrantRecord,
  planCaps: PlanCapsRecord,
  clients: ClientRecord,
  resources: ResourceRecord,
  clientResources: ClientResourceRecord,
  connections: ConnectionRecord,
  refreshTokens: RefreshTokenRecord,
  accessTokens: AccessTokenRecord,
  consents: ConsentRecord,
  assertions: AssertionRecord,
  pushKeys: PushKeyRecord,
  pushSubscriptions: PushSubscriptionRecord,
  pushDeliveries: PushDeliveryRecord,
  notificationSettings: NotificationSettingsRecord,
  summaries: SummaryRecord,
  emailSends: EmailSendRecord,
  emailDeliveries: EmailDeliveryRecord,
} satisfies Record<InstallKind, z.ZodType>;

export type InstallRecord<K extends InstallKind> = z.infer<(typeof INSTALL)[K]>;
/** What a workspace's install holds for it, each kind a stream the writer reads more than once. */
export type InstallModel = { [K in InstallKind]: AsyncIterable<InstallRecord<K>> };
