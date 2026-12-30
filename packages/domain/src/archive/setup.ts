import { byList, openToAll } from "../access/kinds.ts";
import { ownersAlone } from "../access/settings.ts";
import {
  ClaudePermissionMode,
  CodexPermissionMode,
  ID as MAX_NAME,
  isNativePluginPath,
  isSafeRelativePath,
  MAX_CLI_RULE_LENGTH,
  McpAction,
  McpServerName,
  SHORT,
  TEXT,
} from "@dispand/runner-protocol";
import { z } from "zod";
import { MAX_CONSULTS, ROUTING_MODES } from "../agents/consults.ts";
import { MAX_ESCALATIONS } from "../agents/escalations.ts";
import { AgentFields, tooLong } from "../agents/procedures.ts";
import { MAX_REMEMBERED } from "../agents/remember.ts";
import { LimitRules } from "../agents/limits.ts";
import { Permission } from "../agents/tool-ask.ts";
import { ShowInput } from "../artifacts/show.ts";
import { MAX_FIELDS } from "../data/fields.ts";
import { Filter } from "../data/query.ts";
import {
  ACCESS_LEVELS,
  AGENT_ACCESS,
  AUTHS,
  BUDGET_PERIODS,
  BUILTIN_TEAMS,
  MARKETPLACE_KINDS,
  OAUTH_STATUSES,
  organizationMembers,
  PAGE_ACCESS,
  WORKFLOW_ACCESS,
  SKILL_ACCESS,
  PERMISSIONS,
  POLL_ITEM_STATUSES,
  TAKE_STATES,
  pushSubscriptions,
  SIGN_IN_MODES,
  TOOL_ACCESS,
  TRANSPORTS,
  TRIGGER_ACCESS,
  WEBHOOK_SIGNATURES,
  WORKSPACE_ROLES,
} from "../db/schema.ts";
import { MAX_SESSION_NATIVE_PLUGINS } from "../engine/tooling.ts";
import { CloudFields, EFFORTS, Name as HarnessName } from "../harnesses/model.ts";
import { MaxWorking, ModelName } from "../harnesses/procedures.ts";
import { MEMORY_TARGETS, MemoryEntryInput } from "../memory/model.ts";
import { ModelRule } from "../models/match.ts";
import { PageTitle } from "../pages/procedures.ts";
import { Powers, type PagePower } from "../pages/powers.ts";
import { KEPT_VERSIONS } from "../pages/versions.ts";
import { BUNDLES, MAX_AGENT_TABLES } from "../platform/bundles.ts";
import { AgentFrontmatter, MAX_DEFINITIONS, PrimitiveDefinition } from "../plugins/definitions.ts";
import { SourceUrl } from "../plugins/marketplace-procedures.ts";
import { MAX_SKILL_FOLDER, MAX_SKILL_FOLDERS } from "../plugins/marketplace.ts";
import { MAX_JSON_BYTES, MAX_RUNNER_FILES } from "../plugins/fs.ts";
import { ELEMENT_FIELDS } from "../plugins/overrides.ts";
import { Name as RunnerName } from "../runners/procedures.ts";
import { MAX_DESCRIPTION, MAX_FILES, SKILL_NAME } from "../skills/package.ts";
import { MAX_REQUIRED_TOOLS } from "../skills/procedures.ts";
import { Cents, PlanLimitInput, PriceOf, TimeZoneInput } from "../spending/procedures.ts";
import { StorableText } from "../text.ts";
import { MAX_ACTIONS, MAX_RESPONSE_BYTES } from "../tools/inbound.ts";
import { MAX_SCHEMA_BYTES } from "../tools/mcp.ts";
import { MAX_ITEM_ID, MAX_TOKEN } from "../tools/poll.ts";
import { HEADER_NAME, HeaderValue, Name as ToolName, splitSecretUrl, Url } from "../tools/store.ts";
import { SigningSecret } from "../triggers/procedures.ts";
import {
  EVENT_NAME,
  JOB_OPERATIONS,
  MAX_CONDITIONS,
  MAX_EVENTS,
  MAX_FILTER_FIELD,
  MAX_FILTER_FIELDS,
  FILTER_FIELD,
  MAX_POLL_ARGUMENTS,
  PassesCheck,
  PollContinuation,
  ROW_OPERATIONS,
  TriggerConfig,
  TriggerFields,
} from "../triggers/model.ts";
import {
  AgentStep,
  ConditionStep,
  DataFilter,
  DataStep,
  Edge,
  LoopStep,
  Ref,
  ScheduleField,
  Source,
  ToolInput,
  ToolStep,
  TriggerField,
  WaitStep,
  WorkflowDef,
} from "../workflows/model.ts";
import { SaveInput } from "../workflows/procedures.ts";
import { Email } from "../workspace/invitations.ts";
import { TeamFields } from "../workspace/teams.ts";
import { Checkpoint } from "../engine/roots.ts";
import { Description as Profile } from "../workspace/profile.ts";
import {
  AccessItem,
  Cells,
  FieldRecord,
  FileRecord,
  Id,
  MAX_INLINE,
  Named,
  oneOf,
  Person,
  only,
  RowRecord,
  SETUP_KINDS,
  type SetupKind,
  TableRecord,
  TextRecord,
  Time,
} from "./format.ts";
import { isJson } from "./json.ts";
import { MAX_ITEM_CONTENT, MAX_PLUGIN_URL } from "./long.ts";
import { maxOf } from "./max.ts";

// The records of a workspace's setup, one kind per thing a person recognises. Every place that holds
// an archive id is in `IDS` (`ids.ts`). A key is null when the thing has none, never left out, but
// in a workflow's steps and a page's powers, which are as the product writes them.

/** The most items of a list the product sets no limit to: a record's own ceilings come first, but for a list of ids. */
export const MAX_LISTED = 100_000;
/** An address of 2,000 characters has room for some 330 parameters, each kept as it is sent and decoded. */
const MAX_URL_SECRETS = 700;
/**
 * An address with its secrets' names in their place: a parameter takes up to twice its length, and a character nine once
 * encoded. One longer than a person may type must be what a whole address shows (`product.ts`).
 */
const MAX_TEMPLATE = 18 * 2000;

/** JSON someone else defines, as its text of at most `max` characters: its keys are never taken for a part's own, and its values are never made. */
export const JsonText = (max: number, object = true) =>
  z
    .string()
    .max(max)
    .refine((text) => isJson(text, object));
/** A text a record holds, or names once it is too long for it (`LONG`). */
export const Apart = <T extends z.ZodType<string>>(text: T) => z.union([text, only({ textId: Id("texts") })]);
/** A text of at most `max` bytes. */
const Bytes = (max: number) =>
  StorableText(max).superRefine((text, ctx) => {
    if (Buffer.byteLength(text) > max) ctx.addIssue({ code: "too_big", origin: "string", maximum: max, inclusive: true, input: text });
  });
const Agent = Id("agents").nullable();
/** Every table, those made later included, or these: none for an empty list, whose tables are gone. */
const Tables = z.union([z.literal("all"), z.array(Id("tables")).max(MAX_AGENT_TABLES)]);

/** What an element of a plugin keeps of it: null for one that is the workspace's own. */
const fromPlugin = <U extends z.ZodRawShape, const F extends readonly [string, ...string[]]>(upstream: U, overridable: F) =>
  only({
    pluginId: Id("plugins"),
    /** Its name in the plugin. */
    component: StorableText(MAX_NAME).nullable(),
    /** The plugin's values of its fields, and the fields its owner changed since. */
    upstream: only(upstream).nullable(),
    overridden: z.array(z.enum(overridable)).max(overridable.length),
  }).nullable();

const Role = z.enum(WORKSPACE_ROLES);
/** Whoever is in the workspace, or is named by another record. How they sign in is in `accounts`. */
const PersonRecord = only({
  id: Id("people"),
  /** As it is stored: one from before names had a limit is longer, or empty. */
  name: StorableText(TEXT),
  email: Email,
  /** In the workspace; null for someone no longer in it. */
  role: Role.nullable(),
  /** Their profile, in their words: an agent that asks people on its own asks only those who have one. */
  description: Profile.refine((text) => text !== "").nullable(),
  /** In the workspace's organization; null for someone not in it. */
  organizationRole: z.enum(organizationMembers.role.enumValues).nullable(),
  emailVerified: z.boolean(),
  /** An address, or the picture itself: nothing limits it. */
  image: Apart(StorableText(MAX_INLINE)).nullable(),
  /** The language they chose; null follows their browser's. */
  language: z.enum(pushSubscriptions.language.enumValues).nullable(),
  /** Whether this workspace is the one they last worked in, opened at their next sign-in. */
  lastHere: z.boolean(),
  /** Deleted: they sign in no more, and are purged by the retention of the organization that did it, this one or another. */
  archived: only({ at: Time, here: z.boolean() }).nullable(),
  /** The names of their access tokens to this workspace that have not ended, as long as `accessTokens.create` takes them. A token never travels: each is named to make again. */
  tokens: z.array(StorableText(100)).max(MAX_LISTED),
  createdAt: Time,
  updatedAt: Time,
});

/** An invitation nobody accepted yet. Its link never travels: whoever loads the archive sends another. */
const InvitationRecord = only({
  ...{ id: Id("invitations"), email: Email, role: Role, inviterId: Id("people"), expiresAt: Time },
  /** A page made it: wherever it is loaded, its link enrolls no new account (`vouched`, `workspace/invitations.ts`). */
  fromPage: z.literal(true).optional(),
});

/** A named list of the workspace's people, which gives what it holds. Someone who left is in none. */
const TeamRecord = only({
  id: Id("teams"),
  ...TeamFields.shape,
  /** Which of the workspace's built-in teams it is, null for any other: Managers and Members have their people by their role, none here. */
  // Absent from archives written before it: a team made by people.
  builtin: z.enum(BUILTIN_TEAMS).nullable().default(null),
  /** What it gives its people, each once, in order. Admins hold all in code. */
  // Absent from archives written before it.
  permissions: z
    .array(z.enum(PERMISSIONS))
    .max(PERMISSIONS.length)
    .refine((p) => p.every((x, i) => i === 0 || p[i - 1]! < x))
    .default([]),
  memberIds: z.array(Id("people")).max(MAX_LISTED),
  createdAt: Time,
  updatedAt: Time,
});

/** Who may view, edit or manage a Custom item: a person, a team, or everyone who can open the workspace. */
const GrantRecord = only({
  id: Id("grants"),
  item: AccessItem,
  subject: oneOf("kind", [
    z.strictObject({ kind: z.literal("person"), personId: Id("people") }),
    z.strictObject({ kind: z.literal("team"), teamId: Id("teams") }),
    z.strictObject({ kind: z.literal("everyone") }),
  ]),
  level: z.enum(ACCESS_LEVELS),
  createdAt: Time,
});

/** The share of each of a plan's windows, by its key (its minutes, and its model's name), at which Dispand starts no new turn on it. */
export const PlanCaps = z
  .array(only({ window: PlanLimitInput.shape.window, percent: PlanLimitInput.shape.percent.unwrap() }))
  .max(MAX_LISTED)
  .refine((caps) => new Set(caps.map((c) => c.window)).size === caps.length);
/**
 * A machine. The hash of its token is among the secrets (`runnerTokenHash`): with it, the machine reconnects with the token it has.
 * What its CLIs and servers are, it says again as it does.
 */
const RunnerRecord = only({
  id: Id("runners"),
  ownerId: Person,
  name: RunnerName,
  /** The last of its events the install handled: what it sends again after a move is handled once. */
  lastSeq: z.int().min(0),
  createdAt: Time,
  revokedAt: Time.nullable(),
  /** The limits a manager set on its own login of each CLI, for the work nobody waits for. */
  planCaps: only({ "claude-code": PlanCaps, codex: PlanCaps }),
});

const harness = { id: Id("harnesses"), ownerId: Person, name: HarnessName, effort: z.enum(EFFORTS).nullable(), maxWorking: MaxWorking };
const cli = { ...harness, runnerId: Id("runners"), model: ModelName.nullable() };
const cloud = {
  ...harness,
  /** Without a user name or a password, which are secrets. */
  baseUrl: CloudFields.shape.baseUrl.unwrap().nullable(),
  model: CloudFields.shape.model,
  systemPrompt: CloudFields.shape.systemPrompt,
  maxTokens: CloudFields.shape.maxTokens.unwrap().nullable(),
  temperature: CloudFields.shape.temperature.unwrap().nullable(),
  /** When an edit last changed its provider or address. */
  addressChangedAt: Time.nullable(),
};
const HarnessRecord = oneOf("kind", [
  z.strictObject({ ...cli, kind: z.literal("claude-code"), permissionMode: ClaudePermissionMode }),
  z.strictObject({ ...cli, kind: z.literal("codex"), permissionMode: CodexPermissionMode }),
  z.strictObject({ ...cloud, kind: z.literal("anthropic") }),
  z.strictObject({ ...cloud, kind: z.literal("openai") }),
  z.strictObject({ ...cloud, kind: z.literal("openai-compatible") }),
]);

/** A name as it is stored: a file could give one of spaces alone, before its reading refused it. */
export const Stored = StorableText(MAX_NAME);
/** Its plugins are listed again at its first sync. */
const MarketplaceRecord = only({
  id: Id("marketplaces"),
  ownerId: Person,
  name: Stored,
  url: SourceUrl,
  kind: z.enum(MARKETPLACE_KINDS),
  builtIn: z.boolean(),
});

const PackageFile = only({ path: z.string().refine(isSafeRelativePath), fileId: Id("files") });
/** What a plugin lists as created from it: `from`, the definition it was made from. */
const created = <K extends string>(key: K, kind: "tables" | "fields" | "agents" | "triggers" | "tools") =>
  z
    .array(only({ [key]: Id(kind), from: StorableText(SHORT).nullable() } as Record<K, z.ZodString> & { from: z.ZodNullable<ReturnType<typeof StorableText>> }))
    .max(MAX_LISTED);
const plugin = {
  id: Id("plugins"),
  ownerId: Person,
  name: Stored,
  description: StorableText(MAX_DESCRIPTION),
  created: only({
    tables: created("tableId", "tables"),
    fields: created("fieldId", "fields"),
    agents: created("agentId", "agents"),
    triggers: created("triggerId", "triggers"),
    tools: created("toolId", "tools"),
  }),
};
/** The digest of what a read of a plugin held (`readDigest`), by which its scan is found. Null before it was kept. */
const ReadDigest = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .nullable();
const installed = {
  ...plugin,
  marketplaceId: Id("marketplaces"),
  entryName: Stored,
  url: SourceUrl,
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  /** What its manifest called that version, for the plugin's history; null when it named none, or before it was kept. */
  version: Stored.nullable(),
  /** Its skills come from the public skill directory: whoever carries one asks before every change. */
  community: z.boolean(),
  /** Of the read it was installed or last updated from. The newer version found for it is looked for again. */
  contentDigest: ReadDigest,
  /** The manager who set it to update by itself; null: it doesn't. */
  autoUpdateById: Person,
  /** When it was installed or last updated: the versions scanned since are offered. */
  updatedAt: Time,
};
/** An agent template as a plugin defines it. */
const AgentTemplate = only({ ...AgentFrontmatter.shape, systemPrompt: AgentFields.shape.systemPrompt });
const PluginRecord = oneOf("source", [
  /** Read again from the repository at `sha`: what it offers, its definitions and its files all follow from it. */
  z.strictObject({
    ...installed,
    source: z.literal("git"),
    /** Its folder in the repository. */
    root: StorableText(SHORT).nullable(),
    /**
     * Its agent templates as installed, which its agents follow: read again from the repository, or these when it no longer gives them,
     * so that its next update starts from what they took.
     */
    templates: z.array(AgentTemplate).max(MAX_DEFINITIONS),
    /**
     * Its templates an update didn't bring to every agent of theirs, each as those agents last all took it (`definitions.pending`): no
     * agent is made from one, and its next update starts from it.
     */
    pending: z.array(AgentTemplate).max(MAX_DEFINITIONS),
    /**
     * What its marketplace's entry says of it that the repository doesn't, as that may be another one: its skills' folders,
     * and the parts of a manifest it carries. Null when it says neither.
     */
    entry: only({
      skills: z.array(StorableText(MAX_SKILL_FOLDER)).max(MAX_SKILL_FOLDERS).optional(),
      manifest: Apart(JsonText(MAX_INLINE)).optional(),
    }).nullable(),
    /**
     * The files a manager approved for agents' sessions, by the digest of their content, and the commit they were read at.
     * They are read again there, or travel (`files`) once the plugin moved on without them: where they were read is then
     * known no more.
     */
    native: only({
      sha: z.string().regex(/^[0-9a-f]{40}$/),
      digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      /** Of the read they were approved from: a scan that finds it malicious withholds them from sessions. */
      scanDigest: ReadDigest,
      url: SourceUrl.nullable(),
      root: StorableText(SHORT).nullable(),
      files: z.array(only({ path: z.string().refine(isNativePluginPath), fileId: Id("files") })).max(MAX_RUNNER_FILES),
      /** The manifest files its review read (`PLUGIN_MANIFESTS` then): a pin whose files hold a listed one it doesn't name is approved again. */
      manifests: z.array(z.string().refine(isNativePluginPath)).max(MAX_RUNNER_FILES),
    })
      .refine((n) => (n.url === null) === n.files.length > 0, { path: ["files"] })
      .refine((n) => n.url !== null || n.root === null, { path: ["root"] })
      .nullable(),
  }),
  /** From a skill site, which serves only its latest version: its files as they were installed travel. */
  z.strictObject({ ...installed, source: z.literal("site"), files: z.array(PackageFile).max(MAX_FILES) }),
  /** What an approved setup made, with the agents it drafted. It has no package. */
  z.strictObject({
    ...plugin,
    source: z.literal("generated"),
    drafts: z.array(AgentTemplate).max(MAX_DEFINITIONS),
  }),
]);

/** What an update keeps for a table: the fields of the plugin's new definition, and each of the old one's still to be removed, which the table has. */
const KeptDefinition = PrimitiveDefinition.extend({
  fields: z
    .array(PrimitiveDefinition.shape.fields.unwrap().element)
    .max(2 * MAX_FIELDS)
    .default([]),
});
/** A table of a plugin's, whose own record says nothing of it: its name in the plugin, and the definition it was last merged with. */
const PluginTableRecord = only({
  id: Id("pluginTables"),
  pluginId: Id("plugins"),
  tableId: Id("tables"),
  component: StorableText(MAX_NAME).nullable(),
  /** As the product keeps it: its parent may wait for a field, or a table, that an update adds. */
  definition: KeptDefinition.nullable(),
  fields: z.array(only({ fieldId: Id("fields"), name: StorableText(MAX_NAME) })).max(MAX_FIELDS),
});

/**
 * An address that holds a secret is a secret (`url`): here it is its template, as the product shows it. One longer than any
 * address is never parsed: it is printable ASCII, as every template is, and what a whole address shows (`product.ts`).
 */
const Template = (max: number) =>
  StorableText(max).refine((url) => (url.length > MAX_JSON_BYTES ? !/[^\x20-\x7e]/.test(url) : splitSecretUrl(url).url === url));
const ToolUrl = Template(MAX_TEMPLATE);
const tool = {
  id: Id("tools"),
  ownerId: Person,
  name: ToolName,
  /** Who may use its shared account (`access/kinds.ts`); Workspace for an archive made before it was kept. */
  access: z.enum(TOOL_ACCESS).default("workspace"),
  /** As last listed: a poll and a step need them before the tool is listed again. */
  actions: z
    .array(
      only({
        name: McpAction.shape.name,
        description: McpAction.shape.description,
        inputSchema: JsonText(MAX_SCHEMA_BYTES),
        outputSchema: JsonText(MAX_SCHEMA_BYTES).optional(),
        readOnly: McpAction.shape.readOnly,
      }),
    )
    .max(MAX_ACTIONS),
  actionsLeftOut: z.array(McpAction.shape.name).max(MAX_ACTIONS),
  refreshedAt: Time.nullable(),
  /** As they are stored: from before a save kept as many as a server may offer, and each once. */
  disabled: z.array(McpAction.shape.name).max(MAX_LISTED),
  /** The actions a poll may read; null: those the server marks read-only. */
  pollable: z.array(McpAction.shape.name).max(MAX_LISTED).nullable(),
  /** The catalog entry it was added from. */
  catalog: StorableText(MAX_NAME).nullable(),
  /** `url`: whatever the plugin gives, which an update keeps under the owner's own even where no tool could have it. */
  plugin: fromPlugin(
    { name: Stored.optional(), url: Template(MAX_PLUGIN_URL).optional(), transport: z.enum(TRANSPORTS).optional() },
    ELEMENT_FIELDS.tool.overridable,
  ),
};
const ToolRecord = oneOf("kind", [
  z.strictObject({
    ...tool,
    kind: z.literal("http"),
    url: ToolUrl,
    transport: z.enum(TRANSPORTS),
    auth: z.enum(AUTHS),
    oauthStatus: z.enum(OAUTH_STATUSES).nullable(),
    signedInAt: Time.nullable(),
    /** Who signed it in last. */
    signedInById: Person,
    /** `private`: each person connects their own account, which no archive holds (`tool_sign_ins`); its client stays the tool's. */
    signInMode: z.enum(SIGN_IN_MODES),
    /** Who connected the shared account, or shared theirs: they may disconnect it. */
    connectedById: Person,
  }),
  /** `runnerTool`: the server's name in the runner's own config; null for its plugin's. */
  z.strictObject({ ...tool, kind: z.literal("runner"), runnerId: Id("runners").nullable(), runnerTool: McpServerName.nullable() }),
]);

/** Each install has its own built-in skill: only that one travels without its files. */
const filesAsMade = (skill: { builtIn: boolean; files: unknown[] }) => skill.builtIn === (skill.files.length === 0);
/** A plugin's skill and the built-in one are the workspace's: never Private. */
const workspaceIfShipped = (skill: { access: string; pluginId: string | null; builtIn: boolean }) =>
  !ownersAlone(skill) || (skill.pluginId === null && !skill.builtIn);
/**
 * The files in effect, and for a plugin's skill the plugin's own (`upstream`), which its next update compares both with. A file
 * its owner left alone is one file of the archive, named in both. The built-in one has none: each install brings its own.
 */
const SkillRecord = only({
  id: Id("skills"),
  ownerId: Person,
  /** `private`: its owner's alone; a plugin's or the built-in one is the workspace's. */
  access: z.enum(SKILL_ACCESS),
  name: z.string().regex(SKILL_NAME),
  description: StorableText(MAX_DESCRIPTION),
  pluginId: Id("plugins").nullable(),
  builtIn: z.boolean(),
  community: z.boolean(),
  requiredToolIds: z.array(Id("tools")).max(MAX_REQUIRED_TOOLS),
  files: z.array(PackageFile).max(MAX_FILES),
  upstream: z.array(PackageFile).max(MAX_FILES),
})
  .refine(filesAsMade, { path: ["files"] })
  .refine(workspaceIfShipped, {
    error: "a plugin's or the built-in skill is the workspace's",
    path: ["access"],
  });

const configured = {
  name: Stored,
  description: AgentFields.shape.description.unwrap(),
  systemPrompt: AgentFields.shape.systemPrompt,
  bundles: z.array(z.enum(BUNDLES)).max(BUNDLES.length),
  dataTables: Tables,
  selfLearning: z.array(z.enum(MEMORY_TARGETS)).max(MEMORY_TARGETS.length),
  skillPackageIds: z.array(Id("skills")).max(maxOf(AgentFields.shape.skillPackageIds)),
  toolIds: z.array(Id("tools")).max(maxOf(AgentFields.shape.toolIds)),
  consults: z.array(Id("agents")).max(MAX_CONSULTS),
  consultMode: z.enum(ROUTING_MODES),
  escalateMode: z.enum(ROUTING_MODES),
  preferAgents: z.boolean(),
};
const rule = ModelRule.shape;
const AgentRecord = only({
  id: Id("agents"),
  ownerId: Person,
  /** `private`: its owner's alone, and its triggers with it. */
  access: z.enum(AGENT_ACCESS),
  /** `assistant`: Stem. */
  builtIn: z.literal("assistant").nullable(),
  ...configured,
  /** Whether its Jobs may wait (`jobs_wait`): its setup, though a wait itself stays (`tables.ts`). */
  canWait: z.boolean(),
  /** Whether a person let it push to a repository's default branch (`agents.setPushDefaultBranch`); absent from older files: off. */
  pushDefaultBranch: z.boolean().optional(),
  harnessId: Id("harnesses"),
  model: ModelName.nullable(),
  effort: z.enum(EFFORTS).nullable(),
  modelRule: only({
    v: rule.v,
    class: rule.class.unwrap(),
    provider: rule.provider.unwrap(),
    billing: rule.billing.unwrap(),
    /** Null for one that is gone, which matches nothing: left out, the rule would match more. */
    harnessIds: z.array(Id("harnesses").nullable()).max(maxOf(rule.harness)),
    effort: rule.effort.unwrap(),
  }).nullable(),
  /** The people it may ask. */
  escalations: z.array(Id("people")).max(MAX_ESCALATIONS),
  nativePluginIds: z.array(Id("plugins")).max(MAX_SESSION_NATIVE_PLUGINS),
  cliRules: z
    .array(only({ cli: z.enum(["claude-code", "codex"]), rule: StorableText(MAX_CLI_RULE_LENGTH).min(1), decision: z.enum(["allow", "deny"]) }))
    .max(4 * MAX_REMEMBERED),
  /** What its owner adds to its template's instructions; empty for one that follows no template. */
  extraInstructions: AgentFields.shape.extraInstructions.unwrap(),
  /**
   * The plugin's template it follows: its instructions and skills are the template's, and `tables` those of its tables it gives, each with
   * the template's name for it, which a rename of the table keeps (one it no longer names gives nothing). Null for the workspace's own.
   */
  plugin: only({
    pluginId: Id("plugins"),
    component: StorableText(MAX_NAME).nullable(),
    tables: z.array(only({ tableId: Id("tables"), name: Stored })).max(MAX_AGENT_TABLES),
  }).nullable(),
})
  // As the product keeps an agent: a private or Custom one follows no template, and its instructions fit with what its owner adds.
  .refine((a) => openToAll(a) || a.plugin === null, { error: "a restricted agent follows no template", path: ["plugin"] })
  .refine((a) => !tooLong(a.systemPrompt, a.extraInstructions), { error: "instructions too long", path: ["extraInstructions"] });

/** Null once the field is gone. */
const Field = Id("fields").nullable();
/** What a row's values must say, all of them. One on a field that is gone holds for no row. */
const Conditions = z
  .array(only({ fieldId: Field, op: Filter.shape.op, value: Filter.shape.value.unwrap().nullable() }))
  .min(1)
  .max(MAX_CONDITIONS)
  .nullable();
/** What each Job must leave behind: a write in a table, its row's values, or both. */
const Check = only({
  /** Null in it once the table is gone, which no Job writes in. */
  wroteIn: only({ tableId: Id("tables").nullable() }).nullable(),
  rowMeets: Conditions,
  /** A runner's check on the Job's commit, as its sheet saved it. */
  // Absent from archives written before it.
  passes: PassesCheck.nullable().default(null),
})
  .refine((d) => d.wroteIn !== null || d.rowMeets !== null || d.passes !== null, { path: ["wroteIn"] })
  .nullable();
const [Manual, Schedule, Primitive, Poll] = TriggerConfig.options;
const FilterFields = z.array(z.string().max(MAX_FILTER_FIELD).regex(FILTER_FIELD)).max(MAX_FILTER_FIELDS).optional();
const Config = oneOf("kind", [
  z.strictObject({ kind: z.literal("manual"), placement: Manual.shape.placement }),
  z.strictObject({ kind: z.literal("schedule"), cron: Schedule.shape.cron, timezone: Schedule.shape.timezone }),
  /** `tableId`: null once the table is gone. `fieldIds`: null for any field; those that are gone are left out, down to none. */
  z.strictObject({
    kind: z.literal("primitive"),
    tableId: Id("tables").nullable(),
    operations: z.array(z.enum(ROW_OPERATIONS)).min(1).max(ROW_OPERATIONS.length),
    fieldIds: z.array(Id("fields")).max(maxOf(Primitive.shape.fields)).nullable(),
    conditions: Conditions,
    /** Take next: its rows a work list, by priority (`byPriority`, on a field null once it is gone), then oldest. Null: a Job per change. */
    take: only({ byPriority: z.boolean(), priorityFieldId: Field })
      .refine((t) => t.byPriority || t.priorityFieldId === null, { path: ["priorityFieldId"] })
      .nullable(),
  }),
  /** Other agents' Jobs. */
  z.strictObject({ kind: z.literal("job"), operations: z.array(z.enum(JOB_OPERATIONS)).min(1).max(JOB_OPERATIONS.length) }),
  z.strictObject({
    kind: z.literal("poll"),
    toolId: Id("tools").nullable(),
    action: Poll.shape.action,
    arguments: JsonText(MAX_POLL_ARGUMENTS),
    itemsPath: Poll.shape.itemsPath.unwrap(),
    idPath: Poll.shape.idPath,
    interval: Poll.shape.interval.unwrap(),
    continuation: only(PollContinuation.shape).nullable(),
    /** The fields of its items a Job's wait may filter on, checked at use (`filterFieldsOf`); left out, none. */
    filterFields: FilterFields,
  }),
  /** `events`: the only ones that start a Job; left out, every one does. */
  z.strictObject({
    kind: z.literal("webhook"),
    events: z.array(z.string().regex(EVENT_NAME)).max(MAX_EVENTS).optional(),
    filterFields: FilterFields,
  }),
]);
const fires = {
  name: TriggerFields.shape.name,
  instructions: TriggerFields.shape.instructions.unwrap(),
  concurrency: TriggerFields.shape.concurrency.unwrap(),
  rateCap: TriggerFields.shape.rateCap.unwrap(),
  config: Config,
  doneWhen: Check,
};
/** With its times as they are: an import turns on what was on, and a poll goes on from where it was. */
const TriggerRecord = only({
  id: Id("triggers"),
  ownerId: Person,
  /** `private`: its owner's alone. Which private account it uses is none once moved: its owner opens that use again. */
  access: z.enum(TRIGGER_ACCESS),
  agentId: Id("agents"),
  enabled: z.boolean(),
  ...fires,
  nextFireAt: Time.nullable(),
  /** A poll's: when its baseline was recorded; null, its next poll is one. */
  lastCheckedAt: Time.nullable(),
  /** Where a poll's walk of its result's pages is; `nextPage` is what its server gave to ask for the next one. */
  pollCursor: only({
    ...{ lastPoll: Time, startedAt: Time, nextPage: StorableText(MAX_TOKEN).nullable() },
    /** How many of its polls in a row were cut short; and, once a `nextPage` kept between polls failed (else null), how many since didn't wait for the interval. */
    ...{ cutShort: z.int32().min(0), tokenLost: z.int32().min(0).nullable() },
  }).nullable(),
  webhookUrlAt: Time.nullable(),
  webhookSignature: z.enum(WEBHOOK_SIGNATURES).nullable(),
  /** The deliveries its event list filtered since it last changed, by the event's name: "" for none. */
  webhookFiltered: z.array(only({ name: z.union([z.literal(""), z.string().regex(EVENT_NAME)]), count: z.int().min(1), at: Time })).max(MAX_EVENTS),
  /** On hold since, beside `enabled`: what arrives waits. By whom; or by its own agent, which alone may then release it unasked. */
  heldAt: Time.nullable(),
  heldById: Person,
  heldByAgent: z.boolean(),
  workspaceKey: z.boolean(),
  changedById: Person,
  /** What a poll that found nothing yet reads from. */
  createdAt: Time,
  updatedAt: Time,
  plugin: fromPlugin(z.strictObject(fires).partial().shape, ELEMENT_FIELDS.trigger.overridable),
})
  .refine((t) => t.heldAt !== null || (t.heldById === null && !t.heldByAgent), { path: ["heldAt"] })
  // A plugin's trigger and a chat's are never Custom, as the product keeps them (`access.set`).
  .refine((t) => !byList(t) || (t.plugin === null && !(t.config.kind === "manual" && t.config.placement === "chat")), { path: ["access"] });

/** An item a poll saw, or a webhook's delivery: seen once, whatever it did. A `deferred` one still waits for its Job. */
const ItemRecord = only({
  id: Id("items"),
  triggerId: Id("triggers"),
  /** What its source calls it. */
  key: StorableText(MAX_ITEM_ID).min(1),
  content: Bytes(MAX_ITEM_CONTENT),
  firstSeen: Time,
  status: z.enum(POLL_ITEM_STATUSES),
  message: StorableText(SHORT).nullable(),
  /** The Job it started, while that one is there. */
  jobId: Id("jobs").nullable(),
  startedAt: Time.nullable(),
  contentRemovedAt: Time.nullable(),
});

/**
 * A Take next trigger's last decision on a row of its table: a row its Job did is not taken again until it changes past
 * `version`, and one taken stays its Job's.
 */
const TakeRecord = only({
  id: Id("takes"),
  triggerId: Id("triggers"),
  tableId: Id("tables"),
  rowId: Id("rows"),
  state: z.enum(TAKE_STATES),
  /** The row's version at this decision, as stored. */
  version: z.int().min(1).nullable(),
  waitingSince: Time,
  /** The change its Job was taken for, and that Job, while they are there. */
  eventId: z.union([Id("events"), Id("changes")]).nullable(),
  jobId: Id("jobs").nullable(),
  takenAt: Time.nullable(),
  /** A declined chain's decision: the Job whose checkpoint was declined; gone from the copy, a gone one, so told to nobody. */
  declinedJobId: Named("jobs").nullable().optional(),
});

/** A change of a row that triggers still have to see: not `matched` with them yet, or waiting for the Job of some. */
const ChangeRecord = only({
  id: Id("changes"),
  ownerId: Person,
  tableId: Id("tables"),
  /** Null once the row is gone. */
  rowId: Id("rows").nullable(),
  operation: z.enum(ROW_OPERATIONS),
  /** The row's version this change wrote, as stored: null for one the row's trigger didn't number. */
  rowVersion: z.int().min(1).nullable(),
  changedFieldIds: z.array(Id("fields")).max(MAX_FIELDS),
  before: Cells,
  after: Cells,
  /** Who made it, or the agent whose Job did: an agent's own changes don't start it. */
  personId: Person,
  agentId: Agent,
  /** The Job or workflow run that made it, and in a workflow's the step; null for a person. */
  jobId: Named("jobs").nullable(),
  stepId: Named("steps").nullable(),
  /** The root cause its Jobs count for, once it has one. */
  rootId: Id("roots").nullable(),
  createdAt: Time,
  matched: z.boolean(),
  waitingTriggerIds: z.array(Id("triggers")).max(MAX_LISTED),
})
  .refine((c) => c.personId === null || c.agentId === null, { path: ["agentId"] })
  .refine((c) => c.matched === c.waitingTriggerIds.length > 0, { path: ["waitingTriggerIds"] });

const output = z.strictObject({ type: Ref.shape.type, nodeId: Ref.shape.nodeId, name: Ref.shape.name });
const From = oneOf("type", [z.strictObject({ type: z.literal("value"), value: Source.options[0].shape.value }), output]);
const Output = only(output.shape).nullable();
const step = { id: AgentStep.shape.id, key: AgentStep.shape.key, name: AgentStep.shape.name, loopId: AgentStep.shape.loopId };
const [CreateRow, , FindRows] = DataStep.options;
const inputs = z.array(only({ fieldId: Field, source: From })).max(maxOf(CreateRow.shape.inputs));
const data = { ...step, type: z.literal("data"), tableId: Id("tables").nullable() };
const [WaitEvent, WaitRow] = WaitStep.options;
const wait = { ...step, type: z.literal("wait"), tableId: Id("tables").nullable() };
const waitFilters = z.array(only({ fieldId: Field, op: DataFilter.shape.op, value: From.optional() })).max(maxOf(WaitEvent.shape.filters));
const [Button, Chat] = TriggerField.options;
/** A definition as the product has it, null for what isn't picked yet. A Job's `prompt` is longer: its trigger's, and what the engine adds. */
const defOf = <P extends z.ZodType<string>>(prompt: P) =>
  only({
    trigger: oneOf("type", [
      z.strictObject({
        type: z.literal("manual"),
        field: oneOf("type", [
          z.strictObject({ id: Button.shape.id, key: Button.shape.key, type: Button.shape.type, label: Button.shape.label }),
          z.strictObject({
            id: Chat.shape.id,
            key: Chat.shape.key,
            type: Chat.shape.type,
            label: Chat.shape.label,
            agentId: Agent,
            prompt: Chat.shape.prompt,
          }),
        ]),
      }),
      z.strictObject({
        type: z.literal("schedule"),
        field: only({
          id: ScheduleField.shape.id,
          key: ScheduleField.shape.key,
          type: ScheduleField.shape.type,
          label: ScheduleField.shape.label,
          cron: ScheduleField.shape.cron,
          timezone: ScheduleField.shape.timezone,
        }),
      }),
    ]),
    steps: z
      .array(
        oneOf("type", [
          z.strictObject({ ...step, type: z.literal("agent"), agentId: Agent, prompt }),
          z.strictObject({ ...step, type: z.literal("condition"), value: Output, op: ConditionStep.shape.op, operand: ConditionStep.shape.operand }),
          z.strictObject({ ...step, type: z.literal("loop"), list: Output, maxIterations: LoopStep.shape.maxIterations }),
          z.strictObject({
            ...step,
            type: z.literal("tool"),
            toolId: Id("tools").nullable(),
            action: ToolStep.shape.action,
            inputs: z.array(only({ param: ToolInput.shape.param, source: From })).max(maxOf(ToolStep.shape.inputs)),
          }),
          z.discriminatedUnion("action", [
            z.strictObject({ ...data, action: z.literal("create-row"), inputs }),
            z.strictObject({ ...data, action: z.literal("update-row"), rowId: From, inputs }),
            z.strictObject({
              ...data,
              action: z.literal("find-rows"),
              filters: z.array(only({ fieldId: Field, op: DataFilter.shape.op, value: From.optional() })).max(maxOf(FindRows.shape.filters)),
              limit: FindRows.shape.limit.unwrap(),
            }),
          ]),
          z.discriminatedUnion("waitFor", [
            z.strictObject({
              ...wait,
              waitFor: z.literal("event"),
              operation: WaitEvent.shape.operation,
              filters: waitFilters,
              deadlineHours: WaitEvent.shape.deadlineHours,
            }),
            z.strictObject({ ...wait, waitFor: z.literal("row"), rowId: From, filters: waitFilters, deadlineHours: WaitRow.shape.deadlineHours }),
            z.strictObject({ ...step, type: z.literal("wait"), waitFor: z.literal("time"), at: From }),
          ]),
        ]),
      )
      .max(maxOf(WorkflowDef.shape.steps)),
    edges: z.array(only({ from: Edge.shape.from, to: Edge.shape.to, branch: Edge.shape.branch })).max(maxOf(WorkflowDef.shape.edges)),
  });
export const Def = defOf(AgentStep.shape.prompt);
export const JobDef = defOf(StorableText(TEXT));
/** Its current version. The ones before go with the runs that started on them. */
const WorkflowRecord = only({
  id: Id("workflows"),
  ownerId: Person,
  /** `private`: its owner's alone. */
  access: z.enum(WORKFLOW_ACCESS),
  name: SaveInput.shape.name,
  version: z.int32().min(1),
  /** Who saved this version. */
  savedById: Person,
  def: Def,
  /** Its schedule's times, as a trigger's; the schedule itself is in `def`. Null for a workflow a person starts. */
  schedule: only({ ownerId: Person, enabled: z.boolean(), workspaceKey: z.boolean(), nextFireAt: Time, lastCheckedAt: Time }).nullable(),
}).refine((w) => (w.def.trigger.type === "schedule") === (w.schedule !== null), { path: ["schedule"] });

/** A page of the workspace's: what each approval of it let it run. The latest is the page. */
const PageRecord = only({
  id: Id("pages"),
  /** Whose Job built it; null for one built before that was kept, or whose person was deleted. */
  ownerId: Person,
  /** `private`: its owner's alone. */
  access: z.enum(PAGE_ACCESS),
  title: PageTitle,
  createdAt: Time,
  approvals: z
    .array(
      only({
        version: z.int32().min(1),
        /** An id of the workspace's in it is written `{{dispand:<archive id>}}` (`ids.ts`). */
        code: ShowInput.shape.code,
        powers: only({
          deleteTables: Tables.optional(),
          deleteRows: Tables.optional(),
          changeTables: Tables.optional(),
          createTables: z.literal(true).optional(),
          addRows: Tables.optional(),
          changeRows: Tables.optional(),
          startAgents: z.array(Id("triggers")).max(MAX_AGENT_TABLES).optional(),
          startWorkflows: z.array(Id("workflows")).max(MAX_AGENT_TABLES).optional(),
          switchTriggers: z
            .strictObject({
              triggers: z.array(Id("triggers")).max(MAX_AGENT_TABLES).optional(),
              agents: z.array(Id("agents")).max(MAX_AGENT_TABLES).optional(),
            })
            .optional(),
          askApproval: z
            .strictObject({
              to: z.array(Id("people")).max(MAX_AGENT_TABLES),
              /** The teams it asks, apart: they are teams of the archive, not people. */
              teams: z.array(Id("teams")).max(MAX_AGENT_TABLES).optional(),
              changes: z.strictObject({ addRows: Tables.optional(), changeRows: Tables.optional(), deleteRows: Tables.optional() }),
            })
            .optional(),
          seeJobs: z.literal(true).optional(),
          seeSpending: z.literal(true).optional(),
          seeWorkLists: Tables.optional(),
          seeTriggerEvents: z.literal(true).optional(),
          seeTimeline: Tables.optional(),
          stopJobs: z.literal(true).optional(),
          stopAnyJobs: z.literal(true).optional(),
          readAudit: z.literal(true).optional(),
          deleteAgents: z.literal(true).optional(),
          changeAgents: z.literal(true).optional(),
          setBudgets: z.literal(true).optional(),
          setPrices: z.literal(true).optional(),
          removePeople: z.literal(true).optional(),
          changeTeams: z.literal(true).optional(),
          changeToolPermissions: z.literal(true).optional(),
          managePlugins: z.literal(true).optional(),
          // Addresses, no id: the archive is the workspace's, as its invitations are.
          invitePeople: Powers.shape.invitePeople,
          installPlugins: z
            .strictObject({
              plugins: z
                .array(Powers.shape.installPlugins.unwrap().shape.plugins.element.extend({ marketplaceId: Id("marketplaces") }))
                .min(1)
                .max(10),
            })
            .optional(),
          read: Tables.optional(),
        } satisfies Record<PagePower, z.ZodType>),
        /** The agent that built it. */
        agentId: Agent,
        approvedById: Person,
        approvedAt: Time,
      }),
    )
    .min(1)
    .max(KEPT_VERSIONS),
}).refine((p) => new Set(p.approvals.map((a) => a.version)).size === p.approvals.length, { path: ["approvals"] });

/** An entry of the workspace's memory, or of a table's or an agent's. A person's private memory isn't the workspace's. */
const MemoryRecord = only({
  id: Id("memories"),
  /** Who wrote it first. */
  ownerId: Person,
  tableId: Id("tables").nullable(),
  agentId: Agent,
  path: MemoryEntryInput.shape.path,
  name: MemoryEntryInput.shape.name,
  description: MemoryEntryInput.shape.description,
  type: MemoryEntryInput.shape.type,
  body: MemoryEntryInput.shape.body,
  /** The agent that wrote it as it is, and whether it could configure the workspace; null for a person. */
  writtenBy: only({ agentId: Agent, configure: z.boolean() }).nullable(),
  acceptedAt: Time.nullable(),
  /** A removed entry can be restored. */
  removedAt: Time.nullable(),
  updatedAt: Time,
}).refine((m) => m.tableId === null || m.agentId === null, { path: ["agentId"] });

const SettingsRecord = only({
  id: Id("settings"),
  checkpoint: Checkpoint,
  strictPermissions: z.boolean(),
  budgetTimeZone: TimeZoneInput.shape.timeZone.min(1).nullable(),
  /** When budgets started counting, for a workspace older than they are. */
  budgetsSince: Time.nullable(),
  /** The manager who set Stem to read plugins' release notes; null: it doesn't. */
  releaseNotesById: Person,
  /** Since when every automation of the workspace is on hold, and who put it there: a loaded copy stays held. */
  automationsHeldAt: Time.nullable().default(null),
  automationsHeldById: Person.default(null),
}).refine((s) => s.automationsHeldAt !== null || s.automationsHeldById === null, { path: ["automationsHeldAt"] });

/** A budget, or a limit per Job, a person set: an agent's, a trigger's, else the workspace's. */
const BudgetRecord = only({
  id: Id("budgets"),
  kind: z.enum(["budget", "jobLimit"]),
  agentId: Agent,
  triggerId: Id("triggers").nullable(),
  period: z.enum(BUDGET_PERIODS).nullable(),
  /** Null for none. */
  cents: Cents.nullable(),
  setById: Person,
})
  .refine((b) => b.agentId === null || b.triggerId === null, { path: ["triggerId"] })
  .refine((b) => (b.kind === "budget") === (b.period !== null), { path: ["period"] })
  .refine((b) => b.period !== "day" || b.agentId !== null || b.triggerId !== null, { path: ["period"] });

const PriceRecord = only({
  id: Id("prices"),
  harnessId: Id("harnesses"),
  model: CloudFields.shape.model,
  /** Null for an endpoint that doesn't charge. */
  rates: only(PriceOf.options[1].shape).nullable(),
  setById: Person,
});

/** What an agent may do with a tool's action, as a person decided it. */
const DecisionRecord = only({
  id: Id("decisions"),
  agentId: Id("agents"),
  toolId: Id("tools"),
  action: McpAction.shape.name.min(1),
  decision: Permission,
  /** A `run` that holds under strict permissions too, for the agent and the tool as they are here. */
  strict: z.boolean(),
  /**
   * What lets a call run unasked or refuses it, by its arguments, whatever the decision is; null with none. `ended`: why they
   * held no more where they were made (`LimitsEnded`), as where they go they would let a call through unasked that a person
   * no longer looked at; null while they held.
   */
  limits: only({ runWhen: LimitRules, neverWhen: LimitRules, ended: z.enum(["tool", "input", "strict"]).nullable() }).nullable(),
}).refine((d) => d.decision === "run" || !d.strict, { path: ["strict"] });

const Secret = StorableText(SHORT).min(1);
const sent = { id: Id("secrets"), toolId: Id("tools"), value: JsonText(MAX_RESPONSE_BYTES) };
/** A secret, opened: whose it is, and which. The format never opens or seals one. */
const SecretRecord = oneOf("field", [
  z.strictObject({ id: Id("secrets"), harnessId: Id("harnesses"), field: z.literal("apiKey"), value: CloudFields.shape.apiKey.unwrap().min(1) }),
  /** An address saved with a user name or a password in it. */
  z.strictObject({ id: Id("secrets"), harnessId: Id("harnesses"), field: z.literal("baseUrl"), value: Url }),
  /** The whole address, and the parts of it that are secret. */
  z.strictObject({
    id: Id("secrets"),
    toolId: Id("tools"),
    field: z.literal("url"),
    value: only({ url: Url, secrets: z.array(Secret).max(MAX_URL_SECRETS) }),
  }),
  /** The address a plugin gives its tool, whole, where the tool's record can only show its template. */
  z.strictObject({ id: Id("secrets"), toolId: Id("tools"), field: z.literal("pluginUrl"), value: StorableText(MAX_JSON_BYTES).min(1) }),
  /** A mailbox's password too. `origin`: the only address it goes to. */
  z.strictObject({
    id: Id("secrets"),
    toolId: Id("tools"),
    field: z.literal("header"),
    // In lower case, as the product keeps it.
    name: z
      .string()
      .regex(HEADER_NAME)
      .refine((name) => name === name.toLowerCase()),
    origin: StorableText(maxOf(Url)).min(1),
    value: HeaderValue.min(1),
  }),
  /** A sign-in. One under way doesn't travel: it names a person and this install. */
  z.strictObject({
    id: Id("secrets"),
    toolId: Id("tools"),
    field: z.literal("oauth"),
    value: only({
      /** The issuer of the tokens saved last. */
      current: StorableText(TEXT).nullable(),
      signIn: StorableText(MAX_NAME).nullable(),
      /** The client a person entered. */
      entered: only({ client_id: Secret, client_secret: Secret.nullable(), issuer: StorableText(TEXT).nullable() }).nullable(),
      /** The client the install provided, by its id: its secret is the install's. */
      provided: StorableText(SHORT).nullable(),
    }),
  }),
  /** What the sign-in's servers sent, each a record as large as an answer may be: an authorization server's client and tokens, and where it is. */
  z.strictObject({ ...sent, field: z.literal("oauthClient"), issuer: StorableText(TEXT) }),
  z.strictObject({ ...sent, field: z.literal("oauthTokens"), issuer: StorableText(TEXT) }),
  z.strictObject({ ...sent, field: z.literal("oauthDiscovery") }),
  z.strictObject({ id: Id("secrets"), triggerId: Id("triggers"), field: z.literal("signingSecret"), value: SigningSecret }),
  /** The hash of the secret in a webhook's URL: the secret itself is kept nowhere. */
  z.strictObject({ id: Id("secrets"), triggerId: Id("triggers"), field: z.literal("webhookUrlHash"), value: z.string().regex(/^[0-9a-f]{64}$/) }),
  /** The hash of a paired runner's token, which only the runner has. */
  z.strictObject({ id: Id("secrets"), runnerId: Id("runners"), field: z.literal("runnerTokenHash"), value: z.string().regex(/^[0-9a-f]{64}$/) }),
]);

/** The schemas of the data's records, and of the setup's. */
export const DATA = { tables: TableRecord, fields: FieldRecord, rows: RowRecord, files: FileRecord, texts: TextRecord };
export const SETUP = {
  people: PersonRecord,
  invitations: InvitationRecord,
  teams: TeamRecord,
  runners: RunnerRecord,
  harnesses: HarnessRecord,
  marketplaces: MarketplaceRecord,
  plugins: PluginRecord,
  pluginTables: PluginTableRecord,
  tools: ToolRecord,
  skills: SkillRecord,
  agents: AgentRecord,
  triggers: TriggerRecord,
  items: ItemRecord,
  changes: ChangeRecord,
  takes: TakeRecord,
  workflows: WorkflowRecord,
  pages: PageRecord,
  grants: GrantRecord,
  memories: MemoryRecord,
  settings: SettingsRecord,
  budgets: BudgetRecord,
  prices: PriceRecord,
  decisions: DecisionRecord,
  secrets: SecretRecord,
} satisfies Record<SetupKind, z.ZodType>;

export type SetupRecord<K extends SetupKind> = z.infer<(typeof SETUP)[K]>;
export type StreamedKind = "items" | "changes" | "takes";
export type HeldSetupKind = Exclude<SetupKind, StreamedKind>;
/** The setup's kinds the writer holds whole. */
export const HELD_KINDS = SETUP_KINDS.filter((kind) => kind !== "items" && kind !== "changes" && kind !== "takes");
/** A workspace's setup as the writer takes it, each kind in the order its things were made. Items, changes and takes are streams, as rows are; it reads each more than once. */
export type SetupModel = { [K in HeldSetupKind]: SetupRecord<K>[] } & { [K in StreamedKind]: AsyncIterable<SetupRecord<K>> };
