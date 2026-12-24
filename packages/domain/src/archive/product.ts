import { McpAction } from "@dispand/runner-protocol";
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
import { AgentFrontmatter, MAX_DEFINITIONS, shapeProblem } from "../plugins/definitions.ts";
import { SourceUrl } from "../plugins/marketplace-procedures.ts";
import { EntryName } from "../plugins/marketplace.ts";
import { Name as RunnerName } from "../runners/procedures.ts";
import { checkFiles, PackageError } from "../skills/package.ts";
import { BudgetInput, JobLimitInput, PriceInput, TimeZoneInput } from "../spending/procedures.ts";
import { namedZone } from "../spending/settings.ts";
import { PersonName } from "../text.ts";
import { MAX_ACTIONS, MAX_RESPONSE_BYTES } from "../tools/inbound.ts";
import { IMAP_ENTRY, parseMailUrl } from "../tools/mail/address.ts";
import { MAX_ITEM_BYTES, MAX_ITEM_ID } from "../tools/poll.ts";
import { OAuthClient } from "../tools/procedures.ts";
import { Headers, MAX_HEADERS, Name as ToolName, Url } from "../tools/store.ts";
import { JOB, takesItems, TriggerConfig, TriggerFields } from "../triggers/model.ts";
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
  const issue = schema.safeParse(value).error?.issues[0];
  if (!issue) return undefined;
  return { at: at ?? issue.path.join("."), ...(issue.code === "too_big" ? { max: Number(issue.maximum) } : {}) };
}
/** Stands for a thing that is gone, null in the archive, where the product still has its id. */
const GONE = "gone";

type Config = SetupRecord<"triggers">["config"];
function configOf(config: Config): unknown {
  // One whose fields are all gone watches none, and the product's own list keeps their ids.
  if (config.kind === "primitive")
    return { ...config, tableId: config.tableId ?? GONE, ...(config.fieldIds ? { fields: config.fieldIds.length ? config.fieldIds : [GONE] } : {}) };
  if (config.kind === "job") return { kind: "primitive", tableId: JOB, operations: config.operations };
  if (config.kind === "poll") return { ...config, toolId: config.toolId ?? GONE, continuation: config.continuation ?? undefined };
  return config;
}
const configProblem = (config: Config, at: string): Problem =>
  said(TriggerConfig, configOf(config), at) ?? (config.kind === "schedule" && cronProblem(config.cron, config.timezone) ? { at } : undefined);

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

/** An address the product takes from a person, or a mailbox's, which only its catalog entry has. */
function addressProblem(tool: Extract<SetupRecord<"tools">, { kind: "http" }>, known: Known): Problem {
  if (tool.catalog === IMAP_ENTRY && parseMailUrl(tool.url)) return undefined;
  const problem = said(Url, tool.url, "url");
  // Placeholders may be longer than what they stand for: past the limit, it must be what a whole address, itself within it, shows.
  return problem?.max !== undefined && known.shows(tool.id, tool.url) ? undefined : problem;
}

function skillProblem(files: { path: string; fileId: string }[], at: string, known: Known): Problem {
  try {
    checkFiles(files.map(({ path, fileId }) => ({ path, size: known.sizeOf(fileId) })));
    return undefined;
  } catch (err) {
    if (err instanceof PackageError) return { at };
    throw err;
  }
}

/** The bytes a tool's actions take as JSON, as its server's answer gave them. */
export const listedBytes = (actions: SetupRecord<"tools">["actions"]): number =>
  actions.reduce((size, action) => size + Buffer.byteLength(JSON.stringify(action)), 0);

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

/** The check of each kind's records. A kind without one doesn't compile, and fails `product-limits.test.ts`. */
export const PRODUCT: { [K in SetupKind]: (record: SetupRecord<K>, known: Known) => Problem } = {
  people: (person) => said(z.object({ name: PersonName, email: Email, description: Profile.nullable() }), person),
  invitations: (invitation) => said(Invited, invitation),
  runners: (runner) => said(z.object({ name: RunnerName }), runner),
  harnesses(harness, known) {
    if (harness.kind === "claude-code" || harness.kind === "codex")
      return said(harness.kind === "codex" ? CodexFields : ClaudeFields, { ...harness, type: "cli", model: harness.model ?? undefined });
    const { kind, baseUrl, temperature } = harness;
    const given = { baseUrl: baseUrl ?? undefined, maxTokens: harness.maxTokens ?? undefined, effort: harness.effort ?? undefined };
    const problem = said(CloudFields, { ...harness, ...given, type: "cloud", temperature: temperature ?? undefined });
    if (problem) return problem;
    if (temperature !== null && !takesTemperature(kind)) return { at: "temperature" };
    // A key that no longer opens isn't in the archive: a person enters it again.
    const refused = cloudRefusal(kind, baseUrl ?? undefined, known.keys.has(harness.id) || kind !== "openai-compatible");
    return refused && { at: "baseUrl" };
  },
  marketplaces: (marketplace) => said(z.object({ name: EntryName, url: SourceUrl }), marketplace),
  plugins(plugin) {
    const problem = said(z.object({ name: EntryName }), plugin);
    if (problem) return problem;
    const wrong = plugin.tables.findIndex(({ definition }) => definition && shapeProblem(definition));
    if (wrong !== -1) return { at: `tables.${wrong}.definition` };
    if (plugin.source !== "generated") return said(z.object({ entryName: EntryName, url: SourceUrl }), plugin);
    return said(z.array(AgentFrontmatter.extend({ systemPrompt: AgentFields.shape.systemPrompt })).max(MAX_DEFINITIONS), plugin.drafts, "drafts");
  },
  tools(tool, known) {
    // A server's whole answer, the actions too large to keep included.
    if (tool.actions.length + tool.actionsLeftOut.length > MAX_ACTIONS) return { at: "actions", max: MAX_ACTIONS };
    if (listedBytes(tool.actions) > MAX_RESPONSE_BYTES) return { at: "actions", max: MAX_RESPONSE_BYTES };
    const problem = said(z.object({ name: ToolName, actions: z.array(McpAction) }), tool);
    if (problem || tool.kind === "runner") return problem;
    const upstream = tool.plugin?.upstream?.url;
    // A plugin's may be a template too, of the whole one kept with the secrets.
    const upstreamProblem = upstream === undefined ? undefined : said(Url, upstream, "plugin.upstream.url");
    if (upstreamProblem && !(upstreamProblem.max !== undefined && known.shows(tool.id, upstream!))) return upstreamProblem;
    return addressProblem(tool, known);
  },
  // Each install has its own built-in skill. What a SKILL.md says is checked with the files' bytes (`skillTexts`).
  skills: (skill, known) =>
    skill.builtIn
      ? undefined
      : (skillProblem(skill.files, "files", known) ?? (skill.upstream.length ? skillProblem(skill.upstream, "upstream", known) : undefined)),
  agents(agent, known) {
    const { modelRule, consults, escalations } = agent;
    const problem = said(AgentFields, {
      ...agent,
      model: agent.model ?? undefined,
      modelRule: modelRule && { ...modelRule, harness: modelRule.harnessIds.map((id) => id ?? GONE) },
      consults: consults.map((agentId) => ({ agentId })),
      escalations: escalations.map((userId) => ({ userId })),
    });
    if (problem) return problem;
    if (consults.includes(agent.id)) return { at: "consults" };
    if (agent.nativePluginIds.some((id) => known.plugins.get(id)?.generated)) return { at: "nativePluginIds" };
    const rules = new Map<string, number>();
    for (const { cli, decision } of agent.cliRules) rules.set(cli + decision, (rules.get(cli + decision) ?? 0) + 1);
    return [...rules.values()].some((n) => n > MAX_REMEMBERED) ? { at: "cliRules", max: MAX_REMEMBERED } : undefined;
  },
  triggers(trigger) {
    const upstream = trigger.plugin?.upstream?.config;
    return (
      said(TriggerFields.omit({ config: true }), trigger) ??
      configProblem(trigger.config, "config") ??
      // Kept underneath as the plugin gives it: its schedule is read only once it is in effect.
      (upstream && said(TriggerConfig, configOf(upstream), "plugin.upstream.config"))
    );
  },
  items({ triggerId, key, content, contentRemovedAt }, known) {
    const { kind } = known.triggers.get(triggerId)!;
    if (!takesItems(kind)) return { at: "triggerId" };
    if (key.length > MAX_ITEM_ID) return { at: "key", max: MAX_ITEM_ID };
    if (kind === "webhook") return contentRemovedAt === null ? deliveryProblem(content) : undefined;
    return content.length > MAX_ITEM_BYTES ? { at: "content", max: MAX_ITEM_BYTES } : undefined;
  },
  // Its cells are checked with their fields, by the grid's own schemas (`checkCells`).
  changes: ({ operation }) => said(TriggerConfig, { kind: "primitive", tableId: GONE, operations: [operation] }, "operation"),
  workflows(workflow) {
    const parsed = SaveInput.safeParse({ name: workflow.name, def: definitionOf(workflow.def) });
    if (!parsed.success) return { at: parsed.error.issues[0]!.path.join(".") };
    return definitionProblem(parsed.data.def) ? { at: "def" } : undefined;
  },
  pages({ title, approvals }) {
    const problem = said(PageTitle, title, "title");
    if (problem) return problem;
    for (const [i, { code, powers }] of approvals.entries()) {
      // A power whose tables are all gone is one on none, which the product keeps by their ids.
      const given = Object.fromEntries(Object.entries(powers).map(([power, on]) => [power, Array.isArray(on) && on.length === 0 ? [GONE] : on]));
      const wrong = said(Powers, given, `approvals.${i}.powers`) ?? said(ShowInput.shape.code, code, `approvals.${i}.code`);
      if (wrong) return wrong;
    }
    return undefined;
  },
  memories: (memory) => said(MemoryEntryInput, memory),
  settings: ({ checkpoint, budgetTimeZone: zone }) =>
    said(Checkpoint, checkpoint, "checkpoint") ??
    (zone === null || (TimeZoneInput.safeParse({ timeZone: zone }).success && namedZone(zone) !== null) ? undefined : { at: "budgetTimeZone" }),
  budgets({ kind, agentId, triggerId, period, cents }) {
    const scope = agentId !== null ? { scope: "agent", agentId } : triggerId !== null ? { scope: "trigger", triggerId } : { scope: "workspace" };
    if (kind === "jobLimit") return said(JobLimitInput, { ...scope, cents }, "cents");
    return said(BudgetInput, { ...scope, cents, budget: cents === null ? null : { period, cents } }, "cents");
  },
  prices({ harnessId, model, rates }, known) {
    const { kind } = known.harnesses.get(harnessId)!;
    if (kind === "claude-code" || kind === "codex") return { at: "harnessId" };
    if (rates === null && kind !== "openai-compatible") return { at: "rates" };
    return said(PriceInput, { harnessId, model, price: rates ?? { free: true } });
  },
  decisions: ({ toolId, action, decision }) =>
    said(AgentFields.shape.toolPermissions.unwrap(), [{ toolId, unasked: [action] }], "action") ?? said(Permission, decision, "decision"),
  secrets(secret, known) {
    switch (secret.field) {
      case "apiKey":
        return said(CloudFields.shape.apiKey, secret.value, "value");
      case "baseUrl":
      case "pluginUrl":
        return said(Url, secret.value, "value");
      case "url":
        return said(Url, secret.value.url, "value.url");
      case "header": {
        const { auth, secure } = known.tools.get(secret.toolId)!;
        // A tool that signs in another way sends no header, which would reach its authorization server too; nor is one sent in clear.
        if (auth !== "headers" || !secure) return { at: "toolId" };
        return said(Headers, { [secret.name]: secret.value }, "value");
      }
      case "oauth": {
        const { entered } = secret.value;
        return entered ? said(OAuthClient, { clientId: entered.client_id, clientSecret: entered.client_secret ?? undefined }, "value.entered") : undefined;
      }
      case "signingSecret":
        return said(SigningSecret, secret.value, "value");
      case "webhookUrlHash":
        return undefined;
    }
  },
};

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
    of: (i, known) => (i.status === "deferred" && known.triggers.get(i.triggerId)!.kind === "webhook" ? [i.triggerId] : null),
  },
};
