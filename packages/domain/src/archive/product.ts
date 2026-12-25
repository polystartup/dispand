import { z } from "zod";
import { AgentFields } from "../agents/procedures.ts";
import { MAX_REMEMBERED } from "../agents/remember.ts";
import { Permission } from "../agents/tool-ask.ts";
import { ShowInput } from "../artifacts/show.ts";
import { CloudFields, cloudRefusal, takesTemperature } from "../harnesses/model.ts";
import { ClaudeFields, CodexFields } from "../harnesses/procedures.ts";
import { MAX_MEMORY_ENTRIES, MemoryEntryInput } from "../memory/model.ts";
import { MAX_PAGES, PageTitle } from "../pages/procedures.ts";
import { Powers } from "../pages/powers.ts";
import { fieldsProblem } from "../plugins/definition-shape.ts";
import { AgentFrontmatter, MAX_DEFINITIONS } from "../plugins/definitions.ts";
import { MAX_JSON_BYTES, MAX_RUNNER_BYTES } from "../plugins/fs.ts";
import { SourceUrl } from "../plugins/marketplace-procedures.ts";
import { Name as RunnerName } from "../runners/procedures.ts";
import { checkFiles, PackageError } from "../skills/package.ts";
import { BudgetInput, JobLimitInput, PriceInput, TimeZoneInput } from "../spending/procedures.ts";
import { namedZone } from "../spending/settings.ts";
import { MAX_ACTIONS } from "../tools/inbound.ts";
import { IMAP_ENTRY, parseMailUrl } from "../tools/mail/address.ts";
import { MAX_ITEM_BYTES } from "../tools/poll.ts";
import { OAuthClient } from "../tools/procedures.ts";
import { Headers, MAX_HEADERS, Name as ToolName, Url } from "../tools/store.ts";
import { DoneWhen, JOB, takesItems, TriggerConfig, TriggerFields } from "../triggers/model.ts";
import { SigningSecret } from "../triggers/procedures.ts";
import { MAX_WAITING_DELIVERIES, MAX_WEBHOOK_BODY_BYTES } from "../triggers/webhooks.ts";
import { definitionProblem, SaveInput } from "../workflows/procedures.ts";
import { cronProblem } from "../workflows/schedule.ts";
import { Email, Invited } from "../workspace/invitations.ts";
import { Checkpoint } from "../workspace/procedures.ts";
import { Description as Profile } from "../workspace/profile.ts";
import type { SetupKind } from "./format.ts";
import type { Known } from "./known.ts";
import type { SetupRecord } from "./setup.ts";

// The one check of what the product accepts. Each record of the setup is given back the form its procedure takes, and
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
});
function configOf(config: Config): unknown {
  // One whose fields are all gone watches none, and the product's own list keeps their ids.
  if (config.kind === "primitive")
    return {
      ...{ ...config, tableId: config.tableId ?? GONE, conditions: conditionsOf(config.conditions) },
      ...(config.fieldIds ? { fields: config.fieldIds.length ? config.fieldIds : [GONE] } : {}),
    };
  if (config.kind === "job") return { kind: "primitive", tableId: JOB, operations: config.operations };
  if (config.kind === "poll")
    return { ...config, toolId: config.toolId ?? GONE, arguments: JSON.parse(config.arguments) as unknown, continuation: config.continuation ?? undefined };
  return config;
}
/** A workflow's definition as its editor saves it: "" for what isn't picked yet, or is gone. */
function definitionOf({ trigger, steps, edges }: SetupRecord<"workflows">["def"]): unknown {
  // A field that is gone has an id of its own, so that two of them aren't one set twice.
  const named = <T extends { fieldId: string | null }>(list: T[]) => list.map((item, i) => ({ ...item, fieldId: item.fieldId ?? `${GONE}_${i}` }));
  return {
    trigger: trigger.field.type === "chat" ? { ...trigger, field: { ...trigger.field, agentId: trigger.field.agentId ?? "" } } : trigger,
    steps: steps.map((step) => {
      if (step.type === "agent") return { ...step, agentId: step.agentId ?? "" };
      if (step.type === "tool") return { ...step, toolId: step.toolId ?? "" };
      if (step.type !== "data") return step;
      const tableId = step.tableId ?? "";
      return step.action === "find-rows" ? { ...step, tableId, filters: named(step.filters) } : { ...step, tableId, inputs: named(step.inputs) };
    }),
    edges,
  };
}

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

type Check<K extends SetupKind> = (record: SetupRecord<K>, known: Known) => Problem;
/**
 * The checks of each kind's records, each by its name, in order: the first problem is the one said. A kind without one doesn't
 * compile. Of each, `product.test.ts` makes the state it refuses through the product, or says why the product never stores it.
 */
export const PRODUCT: { [K in SetupKind]: Record<string, Check<K>> } = {
  // A name from before it had a limit, or none, is kept as it is.
  people: { fields: (person) => said(z.object({ email: Email, description: Profile.nullable() }), person) },
  invitations: { fields: (invitation) => said(Invited, invitation) },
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
      return folders.size === 0 ? { at: "files" } : undefined;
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
    remembered({ cliRules }) {
      const counts = new Map<string, number>();
      for (const { cli, decision } of cliRules) counts.set(cli + decision, (counts.get(cli + decision) ?? 0) + 1);
      return [...counts.values()].some((n) => n > MAX_REMEMBERED) ? { at: "cliRules", max: MAX_REMEMBERED } : undefined;
    },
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
  // Its cells are checked with their fields, by the grid's own schemas (`checkCells`).
  changes: { operation: ({ operation }) => said(TriggerConfig, { kind: "primitive", tableId: GONE, operations: [operation] }, "operation") },
  workflows: {
    fields: ({ name, def }) => said(SaveInput, { name, def: definitionOf(def) }),
    definition({ name, def }) {
      const parsed = SaveInput.safeParse({ name, def: definitionOf(def) });
      return parsed.success && definitionProblem(parsed.data.def) ? { at: "def" } : undefined;
    },
  },
  pages: {
    title: ({ title }) => said(PageTitle, title, "title"),
    approvals({ approvals }) {
      for (const [i, { code, powers }] of approvals.entries()) {
        // A power whose tables are all gone is one on none, which the product keeps by their ids.
        const given = Object.fromEntries(Object.entries(powers).map(([power, on]) => [power, Array.isArray(on) && on.length === 0 ? [GONE] : on]));
        const wrong = said(Powers, given, `approvals.${i}.powers`) ?? said(ShowInput.shape.code, code, `approvals.${i}.code`);
        if (wrong) return wrong;
      }
      return undefined;
    },
  },
  memories: { fields: (memory) => said(MemoryEntryInput, memory) },
  settings: {
    checkpoint: ({ checkpoint }) => said(Checkpoint, checkpoint, "checkpoint"),
    timeZone: ({ budgetTimeZone: zone }) =>
      zone === null || (TimeZoneInput.safeParse({ timeZone: zone }).success && namedZone(zone) !== null) ? undefined : { at: "budgetTimeZone" },
  },
  budgets: {
    fields({ kind, agentId, triggerId, period, cents }) {
      const scope = agentId !== null ? { scope: "agent", agentId } : triggerId !== null ? { scope: "trigger", triggerId } : { scope: "workspace" };
      if (kind === "jobLimit") return said(JobLimitInput, { ...scope, cents }, "cents");
      return said(BudgetInput, { ...scope, cents, budget: cents === null ? null : { period, cents } }, "cents");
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
};

/** The first of its kind's checks a record fails. */
export function productProblem<K extends SetupKind>(kind: K, record: SetupRecord<K>, known: Known): Problem {
  for (const check of Object.values<Check<K>>(PRODUCT[kind])) {
    const problem = check(record, known);
    if (problem) return problem;
  }
  return undefined;
}

/** What the product counts across records as it makes one: the most there may be for one `of`; null for a record that isn't counted. */
export const COUNTS: { [K in SetupKind]?: { at: string; max: number; of: (record: SetupRecord<K>, known: Known) => unknown[] | null } } = {
  // The workspace's, as a person's own pages aren't in the setup.
  pages: { at: "pages", max: MAX_PAGES, of: () => [] },
  // A removed one isn't live.
  memories: { at: "memories", max: MAX_MEMORY_ENTRIES, of: (m) => (m.removedAt === null ? [m.tableId, m.agentId] : null) },
  secrets: { at: "headers", max: MAX_HEADERS, of: (s) => (s.field === "header" ? [s.toolId] : null) },
  // A poll's items wait however many they are.
  items: {
    at: "items",
    max: MAX_WAITING_DELIVERIES,
    of: (i, known) => (i.status === "deferred" && known.trigger(i.triggerId).kind === "webhook" ? [i.triggerId] : null),
  },
};
