import { createECDH } from "node:crypto";
import { Answer, PlanLimits, QuestionPayload } from "@dispand/runner-protocol";
import { z } from "zod";
import { AgentFields } from "../agents/procedures.ts";
import { MAX_REMEMBERED } from "../agents/remember.ts";
import { Permission } from "../agents/tool-ask.ts";
import { ShowInput } from "../artifacts/show.ts";
import { httpsAddress } from "../connector/connect.ts";
import { PendingAction } from "../db/jsonb.ts";
import { ChatSelection, CloudFields, cloudRefusal, takesTemperature } from "../harnesses/model.ts";
import { ClaudeFields, CodexFields } from "../harnesses/procedures.ts";
import { MAX_HELPERS } from "../engine/helpers.ts";
import { MAX_CASES } from "../jobs/cases.ts";
import { MAX_MEMORY_ENTRIES, MemoryEntryInput } from "../memory/model.ts";
import { ChartConfig, GridConfig, NumberConfig, TableConfig } from "../pages/config.ts";
import { BREAKPOINTS, fits } from "../pages/layout.ts";
import { LeaveNoteInput, MAX_NOTES } from "../notes/notes.ts";
import { MAX_CLAIMS, ReportProofInput } from "../jobs/proof.ts";
import { MAX_PAGES, PageTitle } from "../pages/procedures.ts";
import { Powers } from "../pages/powers.ts";
import { MAX_BYTES as MAX_PROPOSAL, ProposeInput } from "../platform/proposals.ts";
import { AskStepsInput, MAX_STEPS } from "../platform/setup-steps.ts";
import { fieldsProblem } from "../plugins/definition-shape.ts";
import { AgentFrontmatter, MAX_DEFINITIONS } from "../plugins/definitions.ts";
import { MAX_JSON_BYTES, MAX_RUNNER_BYTES } from "../plugins/fs.ts";
import { SourceUrl } from "../plugins/marketplace-procedures.ts";
import { SubscribeInput } from "../push/procedures.ts";
import { Name as RunnerName } from "../runners/procedures.ts";
import { checkFiles, PackageError } from "../skills/package.ts";
import { BudgetInput, JobLimitInput, PriceInput, TimeZoneInput } from "../spending/procedures.ts";
import { namedZone } from "../spending/settings.ts";
import { NAMES, STARTING } from "../workspace/permissions.ts";
import { MAX_ACTIONS } from "../tools/inbound.ts";
import { IMAP_ENTRY, parseMailUrl } from "../tools/mail/address.ts";
import { MAX_ITEM_BYTES } from "../tools/poll.ts";
import { OAuthClient } from "../tools/procedures.ts";
import { Headers, MAX_HEADERS, Name as ToolName, Url } from "../tools/store.ts";
import { DoneWhen, JOB, takesItems, TriggerConfig, TriggerFields } from "../triggers/model.ts";
import { SigningSecret } from "../triggers/procedures.ts";
import { MAX_WAITING_DELIVERIES, MAX_WEBHOOK_BODY_BYTES } from "../triggers/webhooks.ts";
import { DisplayName } from "../text.ts";
import { ChatText, definitionProblem, SaveInput } from "../workflows/procedures.ts";
import { cronProblem, knownTimezone } from "../workflows/schedule.ts";
import { Email, Invited } from "../workspace/invitations.ts";
import { Days } from "../workspace/days.ts";
import { keptTeamName, TeamFields } from "../workspace/teams.ts";
import { Checkpoint } from "../engine/roots.ts";
import { Description as Profile } from "../workspace/profile.ts";
import type { LaterKind, SetupKind } from "./format.ts";
import type { HistoryRecord, RecordOf } from "./history.ts";
import type { Known } from "./known.ts";
import type { SetupRecord } from "./setup.ts";

// The one check of what the product accepts. Each record of the setup and the history is given back the form its procedure takes, and
// checked with that procedure's own schema, rules and counts, all imported: a limit the product changes is this one's too.
// What the product takes at creation but may keep in another state later (a poll whose action its server dropped, a table
// no longer primitive) isn't checked: the writer must write it.

/** Where a record isn't what the product takes, and the most it takes there when it is past that. Never a value: it may be a secret. */
export type Problem = { at: string; max?: number } | undefined;

function said(schema: z.ZodType, value: unknown, at?: string): Problem {
  let issue;
  try {
    issue = schema.safeParse(value).error?.issues[0];
  } catch (err) {
    // Nested deeper than a schema of the product's follows, which it would refuse as it was made.
    if (err instanceof RangeError) return { at: at ?? "input" };
    throw err;
  }
  if (!issue) return undefined;
  return { at: at ?? issue.path.join("."), ...(issue.code === "too_big" ? { max: Number(issue.maximum) } : {}) };
}
/** Stands for a thing that is gone, null in the archive, where the product still has its id. */
const GONE = "gone";

type Config = SetupRecord<"triggers">["config"];
type DoneWhenRecord = NonNullable<SetupRecord<"triggers">["doneWhen"]>;
const conditionsOf = (conditions: DoneWhenRecord["rowMeets"]) =>
  conditions?.map(({ fieldId, op, value }) => ({ fieldId: fieldId ?? GONE, op, value: value ?? undefined }));
/** A trigger's check as its sheet saves it. */
const checkOf = (check: DoneWhenRecord) => ({
  ...(check.wroteIn ? { wroteIn: check.wroteIn.tableId ?? GONE } : {}),
  ...(check.rowMeets ? { rowMeets: conditionsOf(check.rowMeets) } : {}),
  ...(check.passes ? { passes: check.passes } : {}),
});
/** A Take next list's order as the product keeps it: its priority field's id, gone or not, or none. */
export const takeOf = (take: { byPriority: boolean; priorityFieldId: string | null } | null) =>
  take ? (take.byPriority ? { priorityFieldId: take.priorityFieldId ?? GONE } : {}) : undefined;
function configOf(config: Config): unknown {
  // One whose fields are all gone watches none, and the product's own list keeps their ids.
  if (config.kind === "primitive")
    return {
      ...{ ...config, tableId: config.tableId ?? GONE, conditions: conditionsOf(config.conditions), take: takeOf(config.take) },
      ...(config.fieldIds ? { fields: config.fieldIds.length ? config.fieldIds : [GONE] } : {}),
    };
  if (config.kind === "job") return { kind: "primitive", tableId: JOB, operations: config.operations };
  if (config.kind === "poll")
    return { ...config, toolId: config.toolId ?? GONE, arguments: JSON.parse(config.arguments) as unknown, continuation: config.continuation ?? undefined };
  return config;
}
type Def = SetupRecord<"workflows">["def"];
/** A workflow's definition as its editor saves it: "" for what isn't picked yet, or is gone. */
function definitionOf({ trigger, steps, edges }: Def): unknown {
  // A field that is gone has an id of its own, so that two of them aren't one set twice.
  const named = <T extends { fieldId: string | null }>(list: T[]) => list.map((item, i) => ({ ...item, fieldId: item.fieldId ?? `${GONE}_${i}` }));
  return {
    trigger: trigger.field.type === "chat" ? { ...trigger, field: { ...trigger.field, agentId: trigger.field.agentId ?? "" } } : trigger,
    steps: steps.map((step) => {
      if (step.type === "agent") return { ...step, agentId: step.agentId ?? "" };
      if (step.type === "tool") return { ...step, toolId: step.toolId ?? "" };
      if (step.type === "wait") return step.waitFor === "time" ? step : { ...step, tableId: step.tableId ?? "", filters: named(step.filters) };
      if (step.type !== "data") return step;
      const tableId = step.tableId ?? "";
      return step.action === "find-rows" ? { ...step, tableId, filters: named(step.filters) } : { ...step, tableId, inputs: named(step.inputs) };
    }),
    edges,
  };
}

const defFields = (def: Def, name: string): Problem => said(SaveInput, { name, def: definitionOf(def) });
function defProblem(def: Def, name: string): Problem {
  const parsed = SaveInput.safeParse({ name, def: definitionOf(def) });
  return parsed.success && definitionProblem(parsed.data.def) ? { at: "def" } : undefined;
}

const budgetProblem = (scope: object, { kind, period, cents }: Pick<SetupRecord<"budgets">, "kind" | "period" | "cents">): Problem =>
  kind === "jobLimit"
    ? said(JobLimitInput, { ...scope, cents }, "cents")
    : said(BudgetInput, { ...scope, cents, budget: cents === null ? null : { period, cents } }, "cents");

/** Files the product keeps as a skill package: their paths, how many they are and their sizes (`checkFiles`). */
function packageProblem(files: { path: string; fileId: string }[], at: string, known: Known): Problem {
  try {
    checkFiles(files.map(({ path, fileId }) => ({ path, size: known.sizeOf(fileId) })));
    return undefined;
  } catch (err) {
    if (err instanceof PackageError) return { at };
    throw err;
  }
}

/** A delivery as `receiveDelivery` keeps it, which its trigger's page reads as JSON. */
function deliveryProblem(content: string): Problem {
  try {
    const { contentType, body } = JSON.parse(content) as { contentType?: unknown; body?: unknown };
    if (typeof contentType !== "string" || typeof body !== "string") return { at: "content" };
    return Buffer.byteLength(body) > MAX_WEBHOOK_BODY_BYTES ? { at: "content", max: MAX_WEBHOOK_BODY_BYTES } : undefined;
  } catch {
    return { at: "content" };
  }
}

/** Whether rules of one CLI, of one agent, are more than the product remembers of a decision. */
function tooManyRules(rules: string[]): boolean {
  const counts = new Map<string, number>();
  for (const rule of rules) counts.set(rule, (counts.get(rule) ?? 0) + 1);
  return [...counts.values()].some((n) => n > MAX_REMEMBERED);
}

type Asked = Exclude<HistoryRecord<"questions">["payload"], { kind: "notice" }>;
type Given = Exclude<NonNullable<HistoryRecord<"questions">["answer"]>, { kind: "notice" }>;
/** A text that is an entry of its own is held to its place there (`LONG`): here, it stands as an empty one. */
const textOf = (value: string | { textId: string }) => (typeof value === "string" ? value : "");
const named = (values: { name: string; value: string | { textId: string } }[]) => Object.fromEntries(values.map(({ name, value }) => [name, textOf(value)]));
/** What a session asked, as its event gave it. */
function askedOf(asked: Asked): unknown {
  if (asked.kind === "permission")
    return { ...asked, input: typeof asked.input === "string" ? (JSON.parse(asked.input) as unknown) : {}, remembers: asked.remembers ?? undefined };
  if (asked.kind === "confirm-outputs") return { kind: asked.kind, values: named(asked.values) };
  if (asked.kind === "consult") return asked;
  const options = (list: { label: string; description: string | null }[]) => list.map((o) => ({ ...o, description: o.description ?? undefined }));
  return { kind: asked.kind, questions: asked.questions.map((q) => ({ ...q, options: options(q.options) })) };
}
/** An answer as the procedure that takes one was given it. */
function answerOf(given: Given): unknown {
  if (given.kind === "choice") return { kind: given.kind, answers: Object.fromEntries(given.answers.map(({ question, picked }) => [question, picked])) };
  if (given.kind === "permission") return { ...given, message: given.message ?? undefined, remember: given.remember ?? undefined };
  return given.kind === "confirm-outputs" ? { ...given, feedback: given.feedback ?? undefined } : given;
}
/** The writes a proposal lists, or a manager's step: no more than it could show whole. */
const writesProblem = (items: { input: string | { textId: string } }[], at: string): Problem =>
  items.some(({ input }) => typeof input !== "string") || items.reduce((size, { input }) => size + Buffer.byteLength(textOf(input)), 0) > MAX_PROPOSAL
    ? { at, max: MAX_PROPOSAL }
    : undefined;

/** Whether a private key is that of a public one, as `web-push` makes a pair. */
function isPair({ publicKey, privateKey }: { publicKey: string; privateKey: string }): boolean {
  const pair = createECDH("prime256v1");
  try {
    pair.setPrivateKey(privateKey, "base64url");
  } catch {
    // No number of the curve.
    return false;
  }
  return pair.getPublicKey("base64url") === publicKey;
}

/** The check of a kind only the engine writes, or the sign-in's library: nothing validates it as it is made, so its own schema is all it is held to. */
export const engineWritten = { none: (): Problem => undefined };

type Check<K extends SetupKind | LaterKind> = (record: RecordOf<K>, known: Known) => Problem;
/**
 * The checks of each kind's records, each by its name, in order: the first problem is the one said. A kind without one doesn't
 * compile. Of each, `product.test.ts` makes the state it refuses through the product, or says why the product never stores it.
 */
export const PRODUCT: { [K in SetupKind | LaterKind]: Record<string, Check<K>> } = {
  // A name from before it had a limit, or none, is kept as it is.
  people: { fields: (person) => said(z.object({ email: Email, description: Profile.nullable() }), person) },
  invitations: { fields: (invitation) => said(Invited, invitation) },
  teams: {
    fields: (team) => said(TeamFields, team),
    // A built-in team has its own name, which no other may take.
    name: ({ name, builtin }) => ((builtin === null ? keptTeamName(name) : name !== NAMES[builtin]) ? { at: "name" } : undefined),
    // Managers and Members have their people by their role. Until the teams and permissions page decides who may give a permission,
    // nobody is put in Admins, Managers hold every one, as every check that still asks the role assumes, and no other team holds any.
    members: ({ builtin, memberIds }) => (builtin !== null && memberIds.length > 0 ? { at: "memberIds" } : undefined),
    permissions: ({ builtin, permissions }) =>
      (builtin === "managers" ? STARTING.managers.some((p) => !permissions.includes(p)) : permissions.length > 0) ? { at: "permissions" } : undefined,
  },
  runners: { fields: (runner) => said(z.object({ name: RunnerName }), runner) },
  harnesses: {
    cli: (harness) =>
      harness.kind === "claude-code" || harness.kind === "codex"
        ? said(harness.kind === "codex" ? CodexFields : ClaudeFields, { ...harness, type: "cli", model: harness.model ?? undefined })
        : undefined,
    cloud(harness) {
      if (harness.kind === "claude-code" || harness.kind === "codex") return undefined;
      const given = { baseUrl: harness.baseUrl ?? undefined, maxTokens: harness.maxTokens ?? undefined, effort: harness.effort ?? undefined };
      return said(CloudFields, { ...harness, ...given, type: "cloud", temperature: harness.temperature ?? undefined });
    },
    temperature: (harness) => ("temperature" in harness && harness.temperature !== null && !takesTemperature(harness.kind) ? { at: "temperature" } : undefined),
    address(harness, known) {
      if (harness.kind === "claude-code" || harness.kind === "codex") return undefined;
      // A key that no longer opens isn't in the archive: a person enters it again.
      const { kind, baseUrl, id } = harness;
      return cloudRefusal(kind, baseUrl ?? undefined, known.harness(id).hasKey || kind !== "openai-compatible") && { at: "baseUrl" };
    },
  },
  marketplaces: { fields: (marketplace) => said(z.object({ url: SourceUrl }), marketplace) },
  plugins: {
    address: (plugin) => (plugin.source === "generated" ? undefined : said(z.object({ url: SourceUrl }), plugin)),
    drafts: (plugin) =>
      plugin.source === "generated"
        ? said(z.array(AgentFrontmatter.extend({ systemPrompt: AgentFields.shape.systemPrompt })).max(MAX_DEFINITIONS), plugin.drafts, "drafts")
        : undefined,
    // A skill site gives each skill as a package of its own.
    site(plugin, known) {
      if (plugin.source !== "site") return undefined;
      const folders = new Map<string, typeof plugin.files>();
      for (const file of plugin.files) {
        const [folder] = file.path.split("/");
        folders.set(folder!, [...(folders.get(folder!) ?? []), file]);
      }
      for (const files of folders.values()) {
        const problem = packageProblem(files, "files", known);
        if (problem) return problem;
      }
      // One installed for none of its skills has none.
      return undefined;
    },
    native(plugin, known) {
      const files = (plugin.source === "git" && plugin.native?.files) || [];
      const bytes = files.reduce((size, { fileId }) => size + known.sizeOf(fileId), 0);
      return bytes > MAX_RUNNER_BYTES ? { at: "native.files", max: MAX_RUNNER_BYTES } : undefined;
    },
  },
  // Its parent may wait for a field or a table: the next update offers it again.
  pluginTables: { definition: ({ definition }) => (definition && fieldsProblem(definition.fields) ? { at: "definition" } : undefined) },
  tools: {
    // A server's whole answer, the actions too large to keep included.
    actions: ({ actions, actionsLeftOut }) => (actions.length + actionsLeftOut.length > MAX_ACTIONS ? { at: "actions", max: MAX_ACTIONS } : undefined),
    fields: (tool) => said(z.object({ name: ToolName }), tool),
    address(tool, known) {
      // A mailbox's, which only its catalog entry has.
      if (tool.kind === "runner" || (tool.catalog === IMAP_ENTRY && parseMailUrl(tool.url))) return undefined;
      const problem = said(Url, tool.url, "url");
      // Placeholders may be longer than what they stand for: past the limit, it must be what a whole address, itself within it, shows.
      return problem?.max !== undefined && known.shows(tool.id, tool.url) ? undefined : problem;
    },
    // Its plugin's own, longer than a plugin's file may give one: what the whole one shows.
    upstream({ id, plugin }, known) {
      const url = plugin?.upstream?.url;
      return url !== undefined && url.length > MAX_JSON_BYTES && !known.shows(id, url) ? { at: "plugin.upstream.url", max: MAX_JSON_BYTES } : undefined;
    },
  },
  // Each install has its own built-in skill, the only one with no files here (`filesAsMade`). What a SKILL.md says is checked with the files' bytes (`SkillTexts`).
  skills: {
    files: (skill, known) => (skill.files.length ? packageProblem(skill.files, "files", known) : undefined),
    upstream: (skill, known) => (skill.upstream.length ? packageProblem(skill.upstream, "upstream", known) : undefined),
  },
  agents: {
    fields: ({ modelRule, consults, escalations, ...agent }) =>
      said(AgentFields, {
        ...agent,
        // One a plugin's file named with spaces alone, from before it was called Agent.
        name: agent.name.trim() || GONE,
        model: agent.model ?? undefined,
        modelRule: modelRule && { ...modelRule, harness: modelRule.harnessIds.map((id) => id ?? GONE) },
        consults: consults.map((agentId) => ({ agentId })),
        escalations: escalations.map((userId) => ({ userId })),
      }),
    consultsItself: ({ id, consults }) => (consults.includes(id) ? { at: "consults" } : undefined),
    nativePlugins: ({ nativePluginIds }, known) => (nativePluginIds.some((id) => known.isGenerated(id)) ? { at: "nativePluginIds" } : undefined),
    remembered: ({ cliRules }) => (tooManyRules(cliRules.map(({ cli, decision }) => cli + decision)) ? { at: "cliRules", max: MAX_REMEMBERED } : undefined),
  },
  triggers: {
    fields: (trigger) => said(TriggerFields.omit({ config: true, doneWhen: true }), trigger),
    doneWhen: ({ doneWhen }) => (doneWhen ? said(DoneWhen, checkOf(doneWhen), "doneWhen") : undefined),
    config: ({ config }) => said(TriggerConfig, configOf(config), "config"),
    schedule: ({ config }) => (config.kind === "schedule" && cronProblem(config.cron, config.timezone) ? { at: "config" } : undefined),
    // Kept underneath as the plugin gives it: its schedule is read only once it is in effect.
    upstream({ plugin }) {
      const { config, doneWhen } = plugin?.upstream ?? {};
      return (
        (config && said(TriggerConfig, configOf(config), "plugin.upstream.config")) ??
        (doneWhen ? said(DoneWhen, checkOf(doneWhen), "plugin.upstream.doneWhen") : undefined)
      );
    },
  },
  items: {
    trigger: ({ triggerId }, known) => (takesItems(known.trigger(triggerId).kind) ? undefined : { at: "triggerId" }),
    delivery: ({ triggerId, content, contentRemovedAt }, known) =>
      known.trigger(triggerId).kind === "webhook" && contentRemovedAt === null ? deliveryProblem(content) : undefined,
    polled: ({ triggerId, content }, known) =>
      known.trigger(triggerId).kind === "poll" && content.length > MAX_ITEM_BYTES ? { at: "content", max: MAX_ITEM_BYTES } : undefined,
  },
  // The picker's decisions. A trigger switched off Take next, to any kind, keeps them, so its rows don't come back as new.
  takes: engineWritten,
  // Its cells are checked with their fields, by the grid's own schemas (`checkCells`).
  changes: { operation: ({ operation }) => said(TriggerConfig, { kind: "primitive", tableId: GONE, operations: [operation] }, "operation") },
  workflows: {
    fields: ({ name, def }) => defFields(def, name),
    definition: ({ name, def }) => defProblem(def, name),
  },
  pages: {
    title: ({ title }) => said(PageTitle, title, "title"),
    approvals({ approvals }, known) {
      for (const [i, { code, powers }] of approvals.entries()) {
        // A built-in team is asked nothing: a page asks the teams people made.
        const builtin = (powers.askApproval?.teams ?? []).findIndex((id) => known.isBuiltin(id));
        if (builtin !== -1) return { at: `approvals.${i}.powers.askApproval.teams.${builtin}` };
        // A power whose tables are all gone is one on none, which the product keeps by their ids.
        const given = Object.fromEntries(Object.entries(powers).map(([power, on]) => [power, Array.isArray(on) && on.length === 0 ? [GONE] : on]));
        // Its teams, apart in the file, are among whom it asks for the product (`imports/write.ts`).
        if (powers.askApproval) {
          const { teams = [], ...ask } = powers.askApproval;
          given.askApproval = { ...ask, to: [...ask.to, ...teams] };
        }
        const wrong = said(Powers, given, `approvals.${i}.powers`) ?? said(ShowInput.shape.code, code, `approvals.${i}.code`);
        if (wrong) return wrong;
      }
      return undefined;
    },
  },
  // Its subject and level are the schema's; who may set it is read where it is set, not stored.
  grants: engineWritten,
  memories: { fields: (memory) => said(MemoryEntryInput, memory) },
  settings: {
    checkpoint: ({ checkpoint }) => said(Checkpoint, checkpoint, "checkpoint"),
    timeZone: ({ budgetTimeZone: zone }) =>
      zone === null || (TimeZoneInput.safeParse({ timeZone: zone }).success && namedZone(zone) !== null) ? undefined : { at: "budgetTimeZone" },
  },
  budgets: {
    fields({ agentId, triggerId, ...budget }) {
      const scope = agentId !== null ? { scope: "agent", agentId } : triggerId !== null ? { scope: "trigger", triggerId } : { scope: "workspace" };
      return budgetProblem(scope, budget);
    },
  },
  prices: {
    harness: ({ harnessId }, known) => (["claude-code", "codex"].includes(known.harness(harnessId).kind) ? { at: "harnessId" } : undefined),
    free: ({ harnessId, rates }, known) => (rates === null && known.harness(harnessId).kind !== "openai-compatible" ? { at: "rates" } : undefined),
    fields: ({ harnessId, model, rates }) => said(PriceInput, { harnessId, model, price: rates ?? { free: true } }),
  },
  decisions: {
    action: ({ toolId, action }) => said(AgentFields.shape.toolPermissions.unwrap(), [{ toolId, unasked: [action] }], "action"),
    decision: ({ decision }) => said(Permission, decision, "decision"),
  },
  secrets: {
    apiKey: (s) => (s.field === "apiKey" ? said(CloudFields.shape.apiKey, s.value, "value") : undefined),
    modelAddress: (s) => (s.field === "baseUrl" ? said(Url, s.value, "value") : undefined),
    toolAddress: (s) => (s.field === "url" ? said(Url, s.value.url, "value.url") : undefined),
    // A tool that signs in another way sends no header, which would reach its authorization server too; nor is one sent in clear.
    headerOf: (s, known) => (s.field === "header" && (known.tool(s.toolId).auth !== "headers" || !known.tool(s.toolId).secure) ? { at: "toolId" } : undefined),
    header: (s) => (s.field === "header" ? said(Headers, { [s.name]: s.value }, "value") : undefined),
    entered(s) {
      const entered = s.field === "oauth" ? s.value.entered : null;
      return entered ? said(OAuthClient, { clientId: entered.client_id, clientSecret: entered.client_secret ?? undefined }, "value.entered") : undefined;
    },
    signing: (s) => (s.field === "signingSecret" ? said(SigningSecret, s.value, "value") : undefined),
  },

  deletedWorkflows: { fields: (workflow) => said(SaveInput.pick({ name: true }), workflow) },
  versions: { fields: ({ def }) => defFields(def, GONE), definition: ({ def }) => defProblem(def, GONE) },
  // Counted by the engine as it makes each Job.
  roots: engineWritten,
  // Its definition and its cause are the engine's, whose prompt is its trigger's and more.
  jobs: {
    // Named as its agent was: maybe by spaces alone.
    agent: ({ agent }) => (agent ? said(AgentFields.pick({ systemPrompt: true }), agent, "agent.systemPrompt") : undefined),
    doneWhen: ({ doneWhen }) =>
      doneWhen
        ? said(
            DoneWhen,
            { wroteIn: doneWhen.wroteInId ?? undefined, rowMeets: conditionsOf(doneWhen.rowMeets), passes: doneWhen.passes ?? undefined },
            "doneWhen",
          )
        : undefined,
    timeZone: ({ trigger }) =>
      trigger.type === "manual" && trigger.timezone !== null && !knownTimezone(trigger.timezone) ? { at: "trigger.timezone" } : undefined,
    // Its agent's claims, as `report_proof` takes them; the server's checks are the engine's.
    proof({ proof }) {
      const claims = (proof ?? []).flatMap((p, i) => (p.kind === "claim" ? [[p, i] as const] : []));
      if (claims.length > MAX_CLAIMS) return { at: "proof", max: MAX_CLAIMS };
      for (const [p, i] of claims) {
        const problem = said(ReportProofInput, { text: p.text }, `proof.${i}`);
        if (problem) return problem;
      }
      return undefined;
    },
    remembered({ remembered }) {
      for (const decision of ["allow", "deny"] as const)
        if (tooManyRules(remembered[decision].flatMap((s) => (s.kind === "cli" ? [`${s.cli} ${s.agentId}`] : []))))
          return { at: `remembered.${decision}`, max: MAX_REMEMBERED };
      return undefined;
    },
  },
  // A copy of its Job's input, with a title the product makes and a note its schema holds.
  cases: engineWritten,
  // The rest is the engine's, and what its session sent, which the runner's protocol bounded.
  steps: {
    chatSelection: ({ chatSelection }) => said(ChatSelection.nullable(), chatSelection, "chatSelection"),
    pendingAction({ pendingAction: held }) {
      const by = held?.by && {
        ...held.by,
        id: held.by.agentId ?? held.by.triggerId ?? undefined,
        name: held.by.name ?? undefined,
        never: held.by.never || undefined,
      };
      const action = held && {
        kind: held.kind,
        paused: held.paused ?? undefined,
        need: held.need ?? undefined,
        call: held.call ?? undefined,
        by: by ?? undefined,
      };
      return said(PendingAction.nullable(), action, "pendingAction");
    },
  },
  // What a person wrote is checked as it is sent, then kept with what the engine tells its agent beside it; the rest is streamed.
  messages: engineWritten,
  // Emptied once its Job's content is removed.
  artifacts: {
    fields: ({ title, format, code, replacesId }) =>
      title === "" && code === "" ? undefined : said(ShowInput, { title, format, code, replaces: replacesId ?? undefined }),
  },
  // Kept by the engine at each read.
  reads: engineWritten,
  // Kept by the engine at a run's first use of a restricted item.
  limits: engineWritten,
  // Emptied once it is in its chat, or taken back.
  queued: { text: ({ state, text }) => (state === "pending" || text !== "" ? said(ChatText, text, "text") : undefined) },
  // The rest is the loop's own that runs the session.
  sessions: { pending: ({ pending }) => (pending ? said(QuestionPayload, askedOf(pending.payload), "pending.payload") : undefined) },
  // What a model and its tools answered, as the loop keeps it.
  transcript: engineWritten,
  // Totals the ledger adds up.
  spending: engineWritten,
  // What a provider or a CLI reported, at the price then.
  calls: engineWritten,
  // What the engine recorded around a call.
  toolEffects: engineWritten,
  // What its CLI reported of a helper, kept for its Job's page.
  helpers: engineWritten,
  endedBudgets: { fields: (budget) => budgetProblem({ scope: "trigger", triggerId: GONE }, budget) },
  questions: {
    // A notice's words are the engine's.
    payload: ({ payload }) => (payload.kind === "notice" ? undefined : said(QuestionPayload, askedOf(payload), "payload")),
    answer: ({ answer }) => (answer === null || answer.kind === "notice" ? undefined : said(Answer, answerOf(answer), "answer")),
  },
  // Each input was parsed by its tool's schema then, which a later version may have changed. Its words go with its Job's content.
  proposals: {
    fields: ({ outcome, difference, plugin, groups }) =>
      said(ProposeInput.pick({ outcome: true, difference: true, plugin: true, groups: true }).partial(), {
        outcome: outcome ?? undefined,
        difference: difference ?? undefined,
        plugin: plugin ?? undefined,
        groups: groups ?? undefined,
      }),
    size: ({ items }) => writesProblem(items, "items"),
  },
  setupSteps: {
    manager: ({ manager }) => (manager ? writesProblem(manager.items, "manager.items") : undefined),
    // A manager's has a title of the engine's, and one whose content is removed none.
    fields: (step) =>
      step.manager || step.title === ""
        ? undefined
        : said(AskStepsInput.shape.add.unwrap().element, { ...step, note: step.note ?? undefined, otherwise: step.otherwise ?? undefined }),
  },
  // The values of a plugin's element and of its update, each checked where that was made.
  conflicts: engineWritten,
  // Computed from the plugin's files.
  releaseNotes: engineWritten,
  // The scheduler's log.
  fires: engineWritten,
  // The engine's log: the cells of a row are as the grid took them.
  events: engineWritten,
  eventFires: engineWritten,
  polls: engineWritten,
  notes: { fields: (note) => said(LeaveNoteInput, note) },
  // `recordAudit` holds what it is given to the schema the record's details have.
  audit: engineWritten,
  privateMemories: { fields: (memory) => said(MemoryEntryInput, memory) },
  revisions: { fields: (revision) => said(MemoryEntryInput, revision) },
  ownPages: { title: ({ title }) => said(PageTitle, title, "title") },
  widgets: {
    layout({ layout }) {
      const wide = BREAKPOINTS.find((bp) => !fits(bp, layout[bp]));
      return wide && { at: `layout.${wide}` };
    },
    title: ({ title }) => said(PageTitle, title, "title"),
    config(widget) {
      if (widget.type === "number" || widget.type === "chart") {
        // A field that is gone is as the product keeps one: its id, which names nothing.
        const filters = widget.filters.map((f) => ({ fieldId: f.fieldId ?? GONE, op: f.op, value: f.value ?? undefined }));
        const measure = "fieldId" in widget.measure ? { ...widget.measure, fieldId: widget.measure.fieldId ?? GONE } : widget.measure;
        if (widget.type === "number") return said(NumberConfig, { filters, measure });
        const groupBy = "fieldId" in widget.groupBy ? { ...widget.groupBy, fieldId: widget.groupBy.fieldId ?? GONE } : widget.groupBy;
        return said(ChartConfig, { filters, measure, groupBy, showAs: widget.showAs });
      }
      if (!("fieldIds" in widget)) return undefined;
      // One whose fields are all gone shows none, and the product's own list keeps their ids.
      const fieldIds = widget.fieldIds.length ? widget.fieldIds : [GONE];
      if (widget.type === "table") return said(TableConfig, { fieldIds, sort: widget.sort ?? undefined });
      return said(GridConfig, { fieldIds, coverFieldId: widget.coverFieldId ?? undefined });
    },
  },
  // A person's choice of a page alone, which is there.
  pins: engineWritten,
  // Better Auth's: the hash of a password it checked, or what a provider gave.
  accounts: engineWritten,
  organizations: {
    name: ({ name }) => said(DisplayName, name, "name"),
    retention: (organization) => said(z.object({ personRetentionDays: Days, auditRetentionDays: Days, contentRetentionDays: Days }), organization),
  },
  enrollments: {
    limits({ limits }) {
      if (limits === null) return undefined;
      const windows = limits.windows.map(({ reportedAt: _at, ...w }) => ({ ...w, resetsAt: w.resetsAt ?? undefined, model: w.model ?? undefined }));
      return said(PlanLimits, { windows, reached: limits.reached }, "limits");
    },
  },
  // Made and renewed at each use.
  personalGrants: engineWritten,
  // Its schema is the one a person's limit is set with.
  planCaps: engineWritten,
  // The rest is what its document says, which the provider's plugin checked as it read it.
  clients: { identifier: ({ identifier }) => (httpsAddress(identifier) ? undefined : { at: "identifier" }) },
  // The provider's plugin alone writes these.
  resources: engineWritten,
  clientResources: engineWritten,
  refreshTokens: engineWritten,
  accessTokens: engineWritten,
  consents: engineWritten,
  assertions: engineWritten,
  // Of an app and a workspace its person may open, with a label Dispand derives.
  connections: engineWritten,
  pushKeys: { pair: (keys) => (isPair(keys) ? undefined : { at: "privateKey" }) },
  pushSubscriptions: { fields: (subscription) => said(SubscribeInput, subscription) },
  // The sender's log.
  pushDeliveries: engineWritten,
  // Switches, and an hour its schema holds. A zone this version doesn't know sends none.
  notificationSettings: engineWritten,
  // The sender's log.
  summaries: engineWritten,
  emailSends: engineWritten,
  emailDeliveries: engineWritten,
};

/** The first of its kind's checks a record fails. */
export function productProblem<K extends SetupKind | LaterKind>(kind: K, record: RecordOf<K>, known: Known): Problem {
  for (const check of Object.values<Check<K>>(PRODUCT[kind])) {
    const problem = check(record, known);
    if (problem) return problem;
  }
  return undefined;
}

/** What the product counts across records as it makes one: the most there may be for one `of`; null for a record that isn't counted. */
export const COUNTS: { [K in SetupKind | LaterKind]?: { at: string; max: number; of: (record: RecordOf<K>, known: Known) => unknown[] | null } } = {
  pages: { at: "pages", max: MAX_PAGES, of: () => [] },
  ownPages: { at: "ownPages", max: MAX_PAGES, of: (p) => [p.ownerId] },
  // A removed one isn't live.
  memories: { at: "memories", max: MAX_MEMORY_ENTRIES, of: (m) => (m.removedAt === null ? [m.tableId, m.agentId] : null) },
  privateMemories: { at: "privateMemories", max: MAX_MEMORY_ENTRIES, of: (m) => (m.removedAt === null ? [m.personId, m.agentId] : null) },
  cases: { at: "cases", max: MAX_CASES, of: (c) => [c.agentId] },
  notes: { at: "notes", max: MAX_NOTES, of: (n) => [n.jobId] },
  helpers: { at: "helpers", max: MAX_HELPERS, of: (h) => [h.jobId] },
  // A manager's is the engine's, over the count.
  setupSteps: { at: "setupSteps", max: MAX_STEPS, of: (s) => (s.manager === null && s.title !== "" ? [s.jobId] : null) },
  secrets: { at: "headers", max: MAX_HEADERS, of: (s) => (s.field === "header" ? [s.toolId] : null) },
  // A poll's items wait however many they are.
  items: {
    at: "items",
    max: MAX_WAITING_DELIVERIES,
    of: (i, known) => (i.status === "deferred" && known.trigger(i.triggerId).kind === "webhook" ? [i.triggerId] : null),
  },
};
