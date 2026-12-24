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
} from "@dispand/runner-protocol";
import { z } from "zod";
import { MAX_CONSULTS, ROUTING_MODES } from "../agents/consults.ts";
import { MAX_ESCALATIONS } from "../agents/escalations.ts";
import { AgentFields } from "../agents/procedures.ts";
import { MAX_REMEMBERED } from "../agents/remember.ts";
import { Permission } from "../agents/tool-ask.ts";
import { ShowInput } from "../artifacts/show.ts";
import { MAX_FIELDS } from "../data/fields.ts";
import { AUTHS, BUDGET_PERIODS, MARKETPLACE_KINDS, OAUTH_STATUSES, POLL_ITEM_STATUSES, TRANSPORTS, WEBHOOK_SIGNATURES, WORKSPACE_ROLES } from "../db/schema.ts";
import { MAX_SESSION_NATIVE_PLUGINS } from "../engine/tooling.ts";
import { CloudFields, EFFORTS, Name as HarnessName } from "../harnesses/model.ts";
import { MaxWorking, ModelName } from "../harnesses/procedures.ts";
import { MEMORY_TARGETS, MemoryEntryInput } from "../memory/model.ts";
import { ModelRule } from "../models/match.ts";
import { PageTitle } from "../pages/procedures.ts";
import type { PagePower } from "../pages/powers.ts";
import { KEPT_VERSIONS } from "../pages/versions.ts";
import { BUNDLES, MAX_AGENT_TABLES } from "../platform/bundles.ts";
import { AgentFrontmatter, MAX_DEFINITIONS, PrimitiveDefinition } from "../plugins/definitions.ts";
import { SourceUrl } from "../plugins/marketplace-procedures.ts";
import { allStorable, EntryName, MAX_MARKETPLACE_BYTES, MAX_SKILL_FOLDER, MAX_SKILL_FOLDERS } from "../plugins/marketplace.ts";
import { MAX_RUNNER_FILES } from "../plugins/fs.ts";
import { ELEMENT_FIELDS } from "../plugins/overrides.ts";
import { Name as RunnerName } from "../runners/procedures.ts";
import { MAX_DESCRIPTION, MAX_FILES, SKILL_NAME } from "../skills/package.ts";
import { MAX_REQUIRED_TOOLS } from "../skills/procedures.ts";
import { Cents, PriceOf, TimeZoneInput } from "../spending/procedures.ts";
import { PersonName, StorableText } from "../text.ts";
import { MAX_ACTIONS } from "../tools/inbound.ts";
import { MAX_ITEM_BYTES, MAX_ITEM_ID, MAX_TOKEN } from "../tools/poll.ts";
import { HEADER_NAME, HeaderValue, Name as ToolName, splitSecretUrl, Url } from "../tools/store.ts";
import { SigningSecret } from "../triggers/procedures.ts";
import { JOB_OPERATIONS, MAX_POLL_ARGUMENTS, PollContinuation, ROW_OPERATIONS, TriggerConfig, TriggerFields } from "../triggers/model.ts";
import { MAX_WEBHOOK_BODY_BYTES } from "../triggers/webhooks.ts";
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
  WorkflowDef,
} from "../workflows/model.ts";
import { SaveInput } from "../workflows/procedures.ts";
import { Email } from "../workspace/invitations.ts";
import { Checkpoint } from "../workspace/procedures.ts";
import { Description as Profile } from "../workspace/profile.ts";
import {
  type ArchiveModel,
  Cells,
  FieldRecord,
  FileRecord,
  Id,
  isObject,
  type Kind,
  MAX_RECORDS,
  oneOf,
  Person,
  only,
  RowRecord,
  SETUP_KINDS,
  type SetupKind,
  TableRecord,
  Time,
  topKeys,
} from "./format.ts";

// The records of a workspace's setup, one kind per thing a person recognises. Every place that holds
// an archive id is in `IDS` (`ids.ts`). A key is null when the thing has none, never left out, but
// in a workflow's steps and a page's powers, which are as the product writes them.

/** The most characters of a text, or items of a list, a procedure's schema takes: its number is there alone. */
function maxOf(schema: z.core.$ZodType): number {
  if (schema instanceof z.core.$ZodPipe) return maxOf(schema._zod.def.in);
  if (schema instanceof z.core.$ZodDefault || schema instanceof z.core.$ZodOptional) return maxOf(schema._zod.def.innerType);
  for (const check of schema._zod.def.checks ?? []) {
    const { def } = check._zod;
    if (def.check === "max_length") return (def as z.core.$ZodCheckMaxLengthDef).maximum;
  }
  throw new Error("This schema has no maximum");
}

/** The most an archive takes of what the product sets no limit to. */
const MAX_CREATED = 10_000;
const MAX_ISSUERS = 20;
/** An address of 2,000 characters has room for some 330 parameters, each kept as it is sent and decoded. */
const MAX_URL_SECRETS = 700;
/**
 * An address with its secrets' names in their place: a parameter takes up to twice its length, and a character nine once
 * encoded. One longer than a person may type must be what a whole address shows (`product.ts`).
 */
const MAX_TEMPLATE = 18 * 2000;
// Sizes, in bytes. Where the product counts characters, each may take three.
const MAX_OAUTH_JSON = 256 * 1024;
const MAX_ARGUMENTS_JSON = 3 * MAX_POLL_ARGUMENTS;
/** A delivery's body as JSON, where a control character takes six, and its content type: more than an item a poll read, at three a character. */
const MAX_ITEM_CONTENT = 6 * Math.max(MAX_ITEM_BYTES, MAX_WEBHOOK_BODY_BYTES) + 2000;

/** A text that may pass the ceiling of a line alone: in parts, a list of its pieces (`parts.ts`). */
const LongText = <T extends z.ZodType>(text: T) =>
  z.preprocess((value) => (Array.isArray(value) && value.every((piece) => typeof piece === "string") ? value.join("") : value), text);

/** An object someone else defines, as the text of its JSON: past the ceiling of a line, its keys could be taken for the parts' own. */
export const EntryManifest = LongText(
  z.string().refine((text) => {
    if (Buffer.byteLength(text) > MAX_MARKETPLACE_BYTES) return false;
    try {
      const value: unknown = JSON.parse(text);
      return isObject(value) && allStorable(value);
    } catch {
      return false;
    }
  }),
);

/** What someone else defines, as JSON: measured before anything reads it. It holds no id of the archive. */
const JsonObject = (max: number) =>
  z.custom<Record<string, unknown>>(
    (value) => typeof value === "object" && value !== null && !Array.isArray(value) && Buffer.byteLength(JSON.stringify(value)) <= max && allStorable(value),
  );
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
/** Whoever is in the workspace, or is named by another record. */
const PersonRecord = only({
  id: Id("people"),
  name: PersonName,
  email: Email,
  /** In the workspace; null for someone no longer in it. */
  role: Role.nullable(),
  /** Their profile, in their words: an agent that asks people on its own asks only those who have one. */
  description: Profile.refine((text) => text !== "").nullable(),
});

/** An invitation nobody accepted yet. Its link never travels: whoever loads the archive sends another. */
const InvitationRecord = only({ id: Id("invitations"), email: Email, role: Role, inviterId: Id("people"), expiresAt: Time });

/** A machine to pair again: what ran on one runner stays together. Its token never travels. */
const RunnerRecord = only({ id: Id("runners"), name: RunnerName });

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

/** Its plugins are listed again at its first sync. */
const MarketplaceRecord = only({
  id: Id("marketplaces"),
  ownerId: Person,
  name: EntryName,
  url: SourceUrl,
  kind: z.enum(MARKETPLACE_KINDS),
  builtIn: z.boolean(),
});

const PackageFile = only({ path: z.string().refine(isSafeRelativePath), fileId: Id("files") });
/** What a plugin lists as created from it: `from`, the definition it was made from. */
const created = <K extends string>(key: K, kind: "tables" | "fields" | "agents" | "triggers" | "tools") =>
  z
    .array(only({ [key]: Id(kind), from: StorableText(SHORT).nullable() } as Record<K, z.ZodString> & { from: z.ZodNullable<ReturnType<typeof StorableText>> }))
    .max(MAX_CREATED);
const plugin = {
  id: Id("plugins"),
  ownerId: Person,
  name: EntryName,
  description: StorableText(MAX_DESCRIPTION),
  created: only({
    tables: created("tableId", "tables"),
    fields: created("fieldId", "fields"),
    agents: created("agentId", "agents"),
    triggers: created("triggerId", "triggers"),
    tools: created("toolId", "tools"),
  }),
  /** Its tables, whose own records say nothing of a plugin: their names in it, and the definition each was last merged with. */
  tables: z
    .array(
      only({
        tableId: Id("tables"),
        component: StorableText(MAX_NAME).nullable(),
        definition: PrimitiveDefinition.nullable(),
        fields: z.array(only({ fieldId: Id("fields"), name: StorableText(MAX_NAME) })).max(MAX_FIELDS),
      }),
    )
    .max(MAX_DEFINITIONS),
};
const installed = {
  ...plugin,
  marketplaceId: Id("marketplaces"),
  entryName: EntryName,
  url: SourceUrl,
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  /** Its skills come from the public skill directory: whoever carries one asks before every change. */
  community: z.boolean(),
};
const PluginRecord = oneOf("source", [
  /** Read again from the repository at `sha`: what it offers, its definitions and its files all follow from it. */
  z.strictObject({
    ...installed,
    source: z.literal("git"),
    /** Its folder in the repository. */
    root: StorableText(SHORT).nullable(),
    /**
     * What its marketplace's entry says of it that the repository doesn't, as that may be another one: its skills' folders,
     * and the parts of a manifest it carries. Null when it says neither.
     */
    entry: only({
      skills: z.array(StorableText(MAX_SKILL_FOLDER)).max(MAX_SKILL_FOLDERS).optional(),
      manifest: EntryManifest.optional(),
    }).nullable(),
    /**
     * The files a manager approved for agents' sessions, by the digest of their content, and the commit they were read at.
     * They are read again there, or travel (`files`) once the plugin moved on without them: where they were read is then
     * known no more.
     */
    native: only({
      sha: z.string().regex(/^[0-9a-f]{40}$/),
      digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      url: SourceUrl.nullable(),
      root: StorableText(SHORT).nullable(),
      files: z.array(only({ path: z.string().refine(isNativePluginPath), fileId: Id("files") })).max(MAX_RUNNER_FILES),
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
    drafts: z.array(only({ ...AgentFrontmatter.shape, systemPrompt: AgentFields.shape.systemPrompt })).max(MAX_DEFINITIONS),
  }),
]);

/** An address that holds a secret is a secret (`url`): here it is its template, as the product shows it. */
const ToolUrl = StorableText(MAX_TEMPLATE).refine((url) => splitSecretUrl(url).url === url);
const tool = {
  id: Id("tools"),
  ownerId: Person,
  name: ToolName,
  /** As last listed: a poll and a step need them before the tool is listed again. */
  actions: z
    .array(
      only({
        name: McpAction.shape.name,
        description: McpAction.shape.description,
        inputSchema: McpAction.shape.inputSchema,
        outputSchema: McpAction.shape.inputSchema.optional(),
        readOnly: McpAction.shape.readOnly,
      }),
    )
    .max(MAX_ACTIONS),
  actionsLeftOut: z.array(McpAction.shape.name).max(MAX_ACTIONS),
  refreshedAt: Time.nullable(),
  disabled: z.array(McpAction.shape.name).max(MAX_ACTIONS),
  /** The actions a poll may read; null: those the server marks read-only. */
  pollable: z.array(McpAction.shape.name).max(MAX_ACTIONS).nullable(),
  /** The catalog entry it was added from. */
  catalog: StorableText(MAX_NAME).nullable(),
  plugin: fromPlugin({ name: ToolName.optional(), url: ToolUrl.optional(), transport: z.enum(TRANSPORTS).optional() }, ELEMENT_FIELDS.tool.overridable),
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
  }),
  /** `runnerTool`: the server's name in the runner's own config; null for its plugin's. */
  z.strictObject({ ...tool, kind: z.literal("runner"), runnerId: Id("runners").nullable(), runnerTool: McpServerName.nullable() }),
]);

/** Each install has its own built-in skill: only that one travels without its files. */
const filesAsMade = (skill: { builtIn: boolean; files: unknown[] }) => skill.builtIn === (skill.files.length === 0);
/**
 * The files in effect, and for a plugin's skill the plugin's own (`upstream`), which its next update compares both with. A file
 * its owner left alone is one file of the archive, named in both. The built-in one has none: each install brings its own.
 */
const SkillRecord = only({
  id: Id("skills"),
  ownerId: Person,
  name: z.string().regex(SKILL_NAME),
  description: StorableText(MAX_DESCRIPTION),
  pluginId: Id("plugins").nullable(),
  builtIn: z.boolean(),
  community: z.boolean(),
  requiredToolIds: z.array(Id("tools")).max(MAX_REQUIRED_TOOLS),
  files: z.array(PackageFile).max(MAX_FILES),
  upstream: z.array(PackageFile).max(MAX_FILES),
}).refine(filesAsMade, { path: ["files"] });

const configured = {
  name: AgentFields.shape.name,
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
  /** `assistant`: Stem. */
  builtIn: z.literal("assistant").nullable(),
  ...configured,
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
  plugin: fromPlugin(z.strictObject(configured).partial().shape, ELEMENT_FIELDS.agent.overridable),
});

const [Manual, Schedule, Primitive, Poll] = TriggerConfig.options;
const Config = oneOf("kind", [
  z.strictObject({ kind: z.literal("manual"), placement: Manual.shape.placement }),
  z.strictObject({ kind: z.literal("schedule"), cron: Schedule.shape.cron, timezone: Schedule.shape.timezone }),
  /** `tableId`: null once the table is gone. `fieldIds`: null for any field; those that are gone are left out, down to none. */
  z.strictObject({
    kind: z.literal("primitive"),
    tableId: Id("tables").nullable(),
    operations: z.array(z.enum(ROW_OPERATIONS)).min(1).max(ROW_OPERATIONS.length),
    fieldIds: z.array(Id("fields")).max(maxOf(Primitive.shape.fields)).nullable(),
  }),
  /** Other agents' Jobs. */
  z.strictObject({ kind: z.literal("job"), operations: z.array(z.enum(JOB_OPERATIONS)).min(1).max(JOB_OPERATIONS.length) }),
  z.strictObject({
    kind: z.literal("poll"),
    toolId: Id("tools").nullable(),
    action: Poll.shape.action,
    arguments: JsonObject(MAX_ARGUMENTS_JSON),
    itemsPath: Poll.shape.itemsPath.unwrap(),
    idPath: Poll.shape.idPath,
    interval: Poll.shape.interval.unwrap(),
    continuation: only(PollContinuation.shape).nullable(),
  }),
  z.strictObject({ kind: z.literal("webhook") }),
]);
const fires = {
  name: TriggerFields.shape.name,
  instructions: TriggerFields.shape.instructions.unwrap(),
  concurrency: TriggerFields.shape.concurrency.unwrap(),
  rateCap: TriggerFields.shape.rateCap.unwrap(),
  config: Config,
};
/** With its times as they are: an import turns on what was on, and a poll goes on from where it was. */
const TriggerRecord = only({
  id: Id("triggers"),
  ownerId: Person,
  agentId: Id("agents"),
  enabled: z.boolean(),
  ...fires,
  nextFireAt: Time.nullable(),
  /** A poll's: when its baseline was recorded; null, its next poll is one. */
  lastCheckedAt: Time.nullable(),
  /** Where a poll's walk of its result's pages is; `nextPage` is what its server gave to ask for the next one. */
  pollCursor: only({ lastPoll: Time, startedAt: Time, nextPage: StorableText(MAX_TOKEN).nullable() }).nullable(),
  webhookUrlAt: Time.nullable(),
  webhookSignature: z.enum(WEBHOOK_SIGNATURES).nullable(),
  workspaceKey: z.boolean(),
  changedById: Person,
  /** What a poll that found nothing yet reads from. */
  createdAt: Time,
  updatedAt: Time,
  plugin: fromPlugin(z.strictObject(fires).partial().shape, ELEMENT_FIELDS.trigger.overridable),
});

/** An item a poll saw, or a webhook's delivery: seen once, whatever it did. A `deferred` one still waits for its Job. */
const ItemRecord = only({
  id: Id("items"),
  triggerId: Id("triggers"),
  /** What its source calls it. */
  key: StorableText(MAX_ITEM_ID).min(1),
  content: LongText(Bytes(MAX_ITEM_CONTENT)),
  firstSeen: Time,
  status: z.enum(POLL_ITEM_STATUSES),
  message: StorableText(SHORT).nullable(),
  startedAt: Time.nullable(),
  contentRemovedAt: Time.nullable(),
});

/** A change of a row that triggers still have to see: not `matched` with them yet, or waiting for the Job of some. */
const ChangeRecord = only({
  id: Id("changes"),
  ownerId: Person,
  tableId: Id("tables"),
  /** Null once the row is gone. */
  rowId: Id("rows").nullable(),
  operation: z.enum(ROW_OPERATIONS),
  changedFieldIds: z.array(Id("fields")).max(MAX_FIELDS),
  before: Cells,
  after: Cells,
  /** Who made it, or the agent whose Job did: an agent's own changes don't start it. */
  personId: Person,
  agentId: Agent,
  createdAt: Time,
  matched: z.boolean(),
  waitingTriggerIds: z.array(Id("triggers")).max(MAX_RECORDS),
})
  .refine((c) => c.personId === null || c.agentId === null, { path: ["agentId"] })
  .refine((c) => c.matched === c.waitingTriggerIds.length > 0, { path: ["waitingTriggerIds"] });

const output = z.strictObject({ type: Ref.shape.type, nodeId: Ref.shape.nodeId, name: Ref.shape.name });
const From = oneOf("type", [z.strictObject({ type: z.literal("value"), value: Source.options[0].shape.value }), output]);
const Output = only(output.shape).nullable();
/** Null once the field is gone: the step then fails, as it does today. */
const Field = Id("fields").nullable();
const step = { id: AgentStep.shape.id, key: AgentStep.shape.key, name: AgentStep.shape.name, loopId: AgentStep.shape.loopId };
const [CreateRow, , FindRows] = DataStep.options;
const inputs = z.array(only({ fieldId: Field, source: From })).max(maxOf(CreateRow.shape.inputs));
const data = { ...step, type: z.literal("data"), tableId: Id("tables").nullable() };
const [Button, Chat] = TriggerField.options;
/** As the product has it, null for what isn't picked yet. */
const Def = only({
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
        z.strictObject({ ...step, type: z.literal("agent"), agentId: Agent, prompt: AgentStep.shape.prompt }),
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
      ]),
    )
    .max(maxOf(WorkflowDef.shape.steps)),
  edges: z.array(only({ from: Edge.shape.from, to: Edge.shape.to, branch: Edge.shape.branch })).max(maxOf(WorkflowDef.shape.edges)),
});
/** Its current version. The ones before go with the runs that started on them. */
const WorkflowRecord = only({
  id: Id("workflows"),
  ownerId: Person,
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
  title: PageTitle,
  createdAt: Time,
  approvals: z
    .array(
      only({
        version: z.int32().min(1),
        /** An id of the workspace's in it is written `{{dispand:<archive id>}}` (`ids.ts`). */
        code: LongText(ShowInput.shape.code),
        powers: only({
          deleteTables: Tables.optional(),
          deleteRows: Tables.optional(),
          changeTables: Tables.optional(),
          createTables: z.literal(true).optional(),
          addRows: Tables.optional(),
          changeRows: Tables.optional(),
          startAgents: z.array(Id("triggers")).max(MAX_AGENT_TABLES).optional(),
          startWorkflows: z.array(Id("workflows")).max(MAX_AGENT_TABLES).optional(),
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
});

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
}).refine((d) => d.decision === "run" || !d.strict, { path: ["strict"] });

const Secret = StorableText(SHORT).min(1);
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
  z.strictObject({ id: Id("secrets"), toolId: Id("tools"), field: z.literal("pluginUrl"), value: Url }),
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
  /** A sign-in: the client and the tokens of each authorization server. One under way doesn't travel: it names a person and this install. */
  z.strictObject({
    id: Id("secrets"),
    toolId: Id("tools"),
    field: z.literal("oauth"),
    value: only({
      issuers: z
        .array(only({ issuer: StorableText(SHORT), client: JsonObject(MAX_OAUTH_JSON).nullable(), tokens: JsonObject(MAX_OAUTH_JSON).nullable() }))
        .max(MAX_ISSUERS),
      /** The issuer of the tokens saved last. */
      current: StorableText(SHORT).nullable(),
      signIn: StorableText(MAX_NAME).nullable(),
      discovery: JsonObject(MAX_OAUTH_JSON).nullable(),
      /** The client a person entered. */
      entered: only({ client_id: Secret, client_secret: Secret.nullable(), issuer: StorableText(SHORT).nullable() }).nullable(),
      /** The client the install provided, by its id: its secret is the install's. */
      provided: StorableText(SHORT).nullable(),
    }),
  }),
  z.strictObject({ id: Id("secrets"), triggerId: Id("triggers"), field: z.literal("signingSecret"), value: SigningSecret }),
  /** The hash of the secret in a webhook's URL: the secret itself is kept nowhere. */
  z.strictObject({ id: Id("secrets"), triggerId: Id("triggers"), field: z.literal("webhookUrlHash"), value: z.string().regex(/^[0-9a-f]{64}$/) }),
]);

/** The schema of each kind's records. */
export const SETUP = {
  people: PersonRecord,
  invitations: InvitationRecord,
  runners: RunnerRecord,
  harnesses: HarnessRecord,
  marketplaces: MarketplaceRecord,
  plugins: PluginRecord,
  tools: ToolRecord,
  skills: SkillRecord,
  agents: AgentRecord,
  triggers: TriggerRecord,
  items: ItemRecord,
  changes: ChangeRecord,
  workflows: WorkflowRecord,
  pages: PageRecord,
  memories: MemoryRecord,
  settings: SettingsRecord,
  budgets: BudgetRecord,
  prices: PriceRecord,
  decisions: DecisionRecord,
  secrets: SecretRecord,
} satisfies Record<SetupKind, z.ZodType>;

const KEYS = Object.fromEntries(
  Object.entries({ tables: TableRecord, fields: FieldRecord, rows: RowRecord, files: FileRecord, ...SETUP } satisfies Record<Kind, z.ZodType>).map(
    ([kind, schema]) => [kind, new Set(topKeys(schema))],
  ),
) as Record<Kind, Set<string>>;
/** The first key of a record, or of a part of one, that its kind doesn't have. */
export function unknownKey(kind: Kind, part: Record<string, unknown>): string | undefined {
  for (const key in part) if (!KEYS[kind].has(key)) return key;
  return undefined;
}

export type SetupRecord<K extends SetupKind> = z.infer<(typeof SETUP)[K]>;
export type StreamedKind = "items" | "changes";
export type HeldSetupKind = Exclude<SetupKind, StreamedKind>;
/** The setup's kinds the writer holds whole. */
export const HELD_KINDS = SETUP_KINDS.filter((kind) => kind !== "items" && kind !== "changes");
/** A workspace's setup as the writer takes it, each kind in the order its things were made. Items and changes are streams, as rows are; it reads each more than once. */
export type SetupModel = { [K in HeldSetupKind]: SetupRecord<K>[] } & { [K in StreamedKind]: AsyncIterable<SetupRecord<K>> };
/** A workspace as the reader gives it: every kind of its setup is a stream, read again from the archive, as any may be too large to hold. */
export type WorkspaceModel = ArchiveModel & { [K in SetupKind]: AsyncIterable<SetupRecord<K>> };
