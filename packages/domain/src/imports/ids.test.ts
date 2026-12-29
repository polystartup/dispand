// @module-tag long-running
import { getTableName, is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { expect, test } from "vitest";
import { z } from "zod";
import * as schema from "../db/schema.ts";
import { DATA, SETUP } from "../archive/setup.ts";
import { type ArchiveField, GONE, isData, isHistory, KINDS, type Kind, kindOf, MAX_HELD_BYTES } from "../archive/format.ts";
import { LATER } from "../archive/history.ts";
import { heldBytes } from "../archive/checks.ts";
import { IDS } from "../archive/ids.ts";
import { TABLES } from "../archive/tables.ts";
import { readModel, withHistory } from "../archive/test-fixture.ts";
import { GONE_ONLY, IdMap, NEW_IDS } from "./ids.ts";

const INTO = { organizationId: "org_here", workspaceId: "ws_here", ownerId: "user_here" };
const RECORDS = { ...DATA, ...SETUP, ...LATER } as Record<Kind, z.core.$ZodType>;
type Item = { id: string } & Record<string, unknown>;

/** The fixture's records, whose places hold an id of every kind they may, with their map. */
async function mapped() {
  const model = await readModel(await withHistory());
  const records = new Map<Kind, Item[]>();
  const map = new IdMap(INTO);
  for (const kind of KINDS) {
    if (kind === "texts") continue;
    const of: Item[] = [];
    for await (const record of model[kind] as AsyncIterable<Item>) {
      map.add(kind, record);
      of.push(record);
    }
    records.set(kind, of);
  }
  return { map, records };
}

/** Every text of a value, with its place as `IDS` writes one. */
function* textsIn(value: unknown, at = ""): Generator<{ at: string; text: string }> {
  if (typeof value === "string") yield { at, text: value };
  else if (Array.isArray(value)) for (const item of value) yield* textsIn(item, `${at}[]`);
  else if (typeof value === "object" && value !== null && !(Symbol.asyncIterator in value))
    for (const [key, item] of Object.entries(value)) {
      yield { at: `${at}.<key>`, text: key };
      yield* textsIn(item, at === "" ? key : `${at}.${key}`);
    }
}

/** Texts the fixture gives its records, which look like an id: names, a value, and a Job's first node, its definition's own. */
const GIVEN = ["triggers name", "triggers plugin.upstream.name", "jobs def.trigger.field.id", "steps nodeId", "messages shown.fields[].value"];
/** What looks like an id of the archive and isn't one, or is one nothing stores: anything else left is a place nobody mapped. */
const LEFT = [
  // The rows of these have no id.
  ...KINDS.filter((kind) => NEW_IDS[kind] === null && kind !== "organizations").map((kind) => `${kind} id`),
  // A choice's is its field's own, as a node's is its definition's.
  ...["fields choices[].id", "pluginTables definition.fields[].choices[].id", "rows cells", "changes before", "changes after"],
  ...GIVEN,
];

test("every id the fixture's records hold is a new one of this install, wherever it is, and none of the archive's is left", async () => {
  const { map, records } = await mapped();
  let changed = 0;
  const left = new Set<string>();
  for (const [kind, items] of records)
    for (const item of items) {
      const before = structuredClone(Object.fromEntries(Object.entries(item).filter(([key]) => key !== "bytes")));
      const named = [...textsIn(before)].filter(({ text }) => kindOf(text) || GONE.test(text)).length;
      changed += named;
      const made = map.record(kind as "tables", structuredClone(before) as Item);
      for (const { at, text } of textsIn(made)) {
        const place = `${kind} ${at}`;
        // What a provider signed is as it was, whatever it looks like.
        if (/(^|\.)raw$/.test(at)) continue;
        if (text.includes("{{dispand:")) left.add(`${place}: ${text}`);
        if ((kindOf(text) || GONE.test(text)) && !LEFT.some((of) => place === of || (/ (cells|before|after)$/.test(of) && place.startsWith(`${of}.`))))
          left.add(`${place}: ${text}`);
      }
    }
  expect([...left]).toEqual([]);
  expect(changed).toBeGreaterThan(500);
});

test("each place of the format's table gives the new id of what it names, and the session's owner and organization for the archive's", async () => {
  const { map, records } = await mapped();
  const valuesAt = (value: unknown, [step, ...rest]: string[]): unknown[] => {
    if (step === undefined) return [value];
    const list = step.endsWith("[]");
    const next = (value as Item | null | undefined)?.[list ? step.slice(0, -2) : step];
    if (next === undefined || next === null) return [];
    return list ? (Array.isArray(next) ? next.flatMap((item) => valuesAt(item, rest)) : []) : valuesAt(next, rest);
  };
  for (const [kind, items] of records) {
    const pairs = items.map(
      (item) => [structuredClone({ ...item, bytes: null }), map.record(kind as "tables", structuredClone({ ...item, bytes: null }))] as const,
    );
    for (const at of [...Object.keys(IDS[kind]), ...(GONE_ONLY[kind] ?? [])]) {
      if (IDS[kind][at] === "texts") continue;
      const steps = at.split(".");
      const [before, after] = [0, 1].map((i) => pairs.flatMap((pair) => valuesAt(pair[i as 0 | 1], steps)) as string[]);
      const ids = before!.flatMap((id, i) => (kindOf(id) ? [[id, after![i]!] as const] : []));
      // The fixture's setup, history and install have one at each place (`archive/setup.test.ts`), but of what is only ever gone.
      if (IDS[kind][at] && !isData(kind)) expect(ids.length, `${kind} ${at}`).toBeGreaterThan(0);
      for (const [id, made] of ids) expect(made, `${kind} ${at}`).toBe(map.of(id));
      for (const [i, id] of before!.entries()) if (GONE.test(id)) expect(after![i], `${kind} ${at}`).toMatch(/^gone_[0-9A-Z]{26}$/);
    }
  }
  expect(map.of("p1")).toBe(INTO.ownerId);
  expect(map.of("or1")).toBe(INTO.organizationId);
  expect(map.of("p2")).toMatch(/^user_[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(() => map.of("t99")).toThrow("no new one");
});

test("every kind another record names has ids of its own, and every place for what is only gone is known", () => {
  for (const kind of KINDS) for (const to of Object.values(IDS[kind]).flat()) if (to !== "texts") expect(NEW_IDS[to], `${kind} names ${to}`).not.toBeNull();
  const found: Partial<Record<Kind, string[]>> = {};
  const patternsOf = (of: z.core.$ZodType) => (of._zod.def.checks ?? []).flatMap((c) => ("pattern" in c._zod.def ? [String(c._zod.def.pattern)] : []));
  const walk = (kind: Kind, of: z.core.$ZodType, at: string): void => {
    if (of instanceof z.core.$ZodPipe) return walk(kind, of._zod.def.in instanceof z.core.$ZodTransform ? of._zod.def.out : of._zod.def.in, at);
    if (of instanceof z.core.$ZodOptional || of instanceof z.core.$ZodNullable || of instanceof z.core.$ZodDefault)
      return walk(kind, of._zod.def.innerType, at);
    if (of instanceof z.core.$ZodUnion) for (const option of of._zod.def.options) walk(kind, option, at);
    if (of instanceof z.core.$ZodArray) walk(kind, of._zod.def.element, `${at}[]`);
    if (of instanceof z.core.$ZodObject) for (const [key, value] of Object.entries(of._zod.def.shape)) walk(kind, value, at === "" ? key : `${at}.${key}`);
    if (patternsOf(of).includes(String(GONE)) && !IDS[kind][at]) (found[kind] ??= []).push(at);
  };
  for (const kind of KINDS) walk(kind, RECORDS[kind], "");
  expect(found).toEqual(GONE_ONLY);
});

/** The places of the archive that give a column its ids, each as `<kind> <where in it>`; the kind whose texts name them by marks; or why it holds none. */
type From = { from: string[] } | { marks: Kind } | { none: string };
const from = (...places: string[]): From => ({ from: places });
const none = (why: string): From => ({ none: why });
const marks = (kind: Kind): From => ({ marks: kind });
const AS_IS = "names, kinds and values of its own, as the record says them";
const SAID_AGAIN = "its runner or its source says it again";
const KEPT = "the database makes it of another column";
const APP = "a text of an app's own document, or the address or the scope a token names";

/** Every column that may hold an id and refers to no table: JSON, lists, and what is called one. */
const COLUMNS: Record<string, From> = {
  "user.last_workspace_id": none("the workspace that receives, by `lastHere`"),
  "workspace_invitations.invited": none("made anew as the link is sent again"),
  "account.account_id": none("the person's own new id for a password, else the provider's"),
  "account.provider_id": none("a provider's name"),
  "oauth_client.client_id": none("the address of an app's document"),
  "oauth_client.client_discovery_id": none(APP),
  ...Object.fromEntries(
    [
      "scopes",
      "client_credentials_scopes",
      "contacts",
      "software_id",
      "redirect_uris",
      "post_logout_redirect_uris",
      "grant_types",
      "response_types",
      "metadata",
    ].map((name) => [`oauth_client.${name}`, none(APP)]),
  ),
  "oauth_client.reference_id": none("the product never sets it"),
  ...Object.fromEntries(["identifier", "signing_key_id", "allowed_scopes", "custom_claims", "metadata"].map((name) => [`oauth_resource.${name}`, none(APP)])),
  "oauth_client_resource.metadata": none(APP),
  ...Object.fromEntries(
    ["oauth_refresh_token", "oauth_access_token"].flatMap((table) => [
      [`${table}.reference_id`, from(table === "oauth_refresh_token" ? "refreshTokens connectionId" : "accessTokens connectionId")],
      [`${table}.authorization_code_id`, none("a hash")],
      ...["resources", "requested_user_info_claims", "confirmation", "scopes"].map((name) => [`${table}.${name}`, none(APP)]),
    ]),
  ),
  "oauth_consent.reference_id": from("consents connectionId"),
  ...Object.fromEntries(["resources", "requested_user_info_claims", "scopes"].map((name) => [`oauth_consent.${name}`, none(APP)])),
  "push_keys.id": none("the install's own, one pair"),
  "connector_grants.client_id": from("connections clientId"),
  "runners.clis": none(SAID_AGAIN),
  "runners.tools": none(SAID_AGAIN),
  "runners.plan_limits": none(SAID_AGAIN),
  "runners.open_sessions": none(SAID_AGAIN),
  "runners.plan_caps": none(AS_IS),
  "runners.disk": none(SAID_AGAIN),
  "runners.drain": none(SAID_AGAIN),
  "agent_tool_decisions.limits": none("rules on an action's arguments, and fingerprints made again here"),
  "subscription_limits.limits": none(AS_IS),
  "subscription_plan_caps.caps": none(AS_IS),
  "personal_grants.enrollment_id": from("personalGrants enrollmentId"),
  "personal_grants.actor_id": from("personalGrants personId"),
  "agents.model_rule": from("agents modelRule"),
  "agents.bundles": none(AS_IS),
  "agents.self_learning": none(AS_IS),
  "agents.cli_rules": none(AS_IS),
  "workflow_versions.def": from("workflows def", "versions def"),
  "roots.run_id": from("roots jobId"),
  "roots.declined_job_id": from("roots declinedJobId"),
  "spending_limits.trigger_id": from("budgets triggerId", "endedBudgets triggerId"),
  "spending.agent_id": from("spending agentId"),
  "spending.trigger_id": from("spending triggerId"),
  "spending.run_id": from("spending jobId"),
  "tool_effects.tool_id": from("toolEffects toolId"),
  "tool_effects.own_user_id": from("toolEffects personId"),
  "tool_effects.call_id": none("a cloud session's call under way on the old install: none goes on here"),
  "tool_effects.step_run_id": from("toolEffects stepId"),
  "tool_effects.question_id": from("toolEffects questionId"),
  "tool_effects.settled_by": from("toolEffects settledById"),
  "job_helpers.usage": none("models' names and token counts"),
  "spending_calls.run_id": from("calls jobId"),
  "spending_calls.step_run_id": from("calls stepId"),
  "spending_calls.harness_id": from("calls harnessId"),
  "spending_calls.agent_id": from("calls agentId"),
  "spending_calls.trigger_id": from("calls triggerId"),
  "spending_calls.enrollment_id": from("calls enrollmentId"),
  "runs.job_trigger_id": from("jobs madeBy.triggerId"),
  "runs.def": from("jobs def"),
  "runs.snapshot": from("jobs agent"),
  "runs.remembered": from("jobs remembered"),
  "runs.cause": from("jobs cause"),
  "runs.cause_item_id": none(KEPT),
  "runs.trigger": from("jobs trigger", "jobs caseId"),
  "runs.trace_id": none("a trace stays where it was made"),
  "runs.span_id": none("a trace stays where it was made"),
  "runs.would_have": marks("jobs"),
  "runs.proof": from("jobs proof"),
  "cases.input": from("cases input"),
  "conversation_reads.source": from("reads source"),
  "run_limits.item_id": from("limits item"),
  "access_grants.item_id": from("grants item"),
  "triggers.config": from("triggers config"),
  "triggers.done_when": from("triggers doneWhen"),
  "triggers.poll_cursor": none(AS_IS),
  "triggers.upstream": from("triggers plugin.upstream"),
  "triggers.overridden": none(AS_IS),
  "triggers.webhook_filtered": none(AS_IS),
  "triggers.private_opened_for": none("the private accounts it used, which no archive holds: its owner opens that use again"),
  "step_runs.node_id": none("a node's, its definition's own"),
  "step_runs.session_id": from("steps sessionId"),
  "step_runs.chat_selection": from("steps chatSelection"),
  "step_runs.harness": from("steps harness"),
  "step_runs.runner_id": from("steps runsOn"),
  "step_runs.start": from("steps start"),
  "step_runs.cli_session_id": none("a CLI's session, on its runner"),
  "step_runs.resume_after_session": from("steps resumeAfter"),
  "step_runs.outputs": marks("steps"),
  "step_runs.matched": from("steps matched"),
  "step_runs.candidates": from("steps candidates"),
  "step_runs.turn_id": none("a turn's, its session's own"),
  "step_runs.codex_input_id": from("steps codexInputId"),
  "step_runs.worker_started_for": from("steps workerStartedForId"),
  "step_runs.pending_action": from("steps pendingAction"),
  "step_runs.placement": from("steps placement"),
  "step_runs.native_plugins": from("steps nativePlugins"),
  "step_runs.narrowed": none(AS_IS),
  "messages.files": from("messages files"),
  "messages.tool_call": none("a call's and a turn's, their session's own"),
  "messages.result": from("messages shown"),
  "messages.args": marks("messages"),
  "artifacts.replaces": from("artifacts replacesId"),
  "chat_queue.skill_id": from("queued skillId"),
  "chat_queue.files": from("queued files"),
  "cloud_sessions.harness_id": from("sessions harnessId"),
  "cloud_sessions.start": from("sessions start"),
  "cloud_sessions.items": from("transcript files", "transcript messageId"),
  "cloud_sessions.turn_id": none("a turn's, its session's own"),
  "cloud_sessions.queued": from("sessions queued"),
  "cloud_sessions.pending": from("sessions pending"),
  "cloud_sessions.approved_key": from("sessions approved"),
  "cloud_sessions.in_flight": from("sessions running"),
  "cloud_sessions.last_event": marks("sessions"),
  "proposals.agent_id": from("proposals agentId"),
  "proposals.items": from("proposals items"),
  "proposals.groups": none(AS_IS),
  "proposals.setup_notes": marks("proposals"),
  "proposals.notes": from("proposals notes"),
  "proposals.question_id": from("proposals questionId"),
  "setup_steps.instructions": marks("setupSteps"),
  "setup_steps.manager": from("setupSteps manager"),
  "questions.session_id": from("questions sessionId"),
  "questions.runner_question_id": none("a session's name for its question"),
  "questions.payload": from("questions payload"),
  "questions.remember": from("questions remember"),
  "questions.answer": marks("questions"),
  "questions.answered_by": from("questions answeredBy"),
  "questions.about": from("questions about"),
  "questions.proposal_id": from("questions proposalId"),
  "questions.route": from("questions route"),
  "questions.grant_id": from("questions grantId"),
  "questions.consent": from("questions consent"),
  "page_versions.powers": from("pages approvals[].powers"),
  "widgets.config": from("widgets fieldIds", "widgets coverFieldId", "widgets sort"),
  "widgets.layout": none(AS_IS),
  "tables.definition": none("a definition names by its plugin's own keys"),
  "events.table_id": from("changes tableId", "events about.tableId"),
  "events.row_id": from("changes rowId", "events about.rowId", "events about.questionId", "events about.jobId"),
  "events.changed_field_ids": from("changes changedFieldIds", "events about.changedFieldIds"),
  "events.before": from("events about.before"),
  "events.after": from("events about.after", "events about.agentId", "events about.stepId", "events about.triggerId"),
  "events.actor": from("changes personId", "changes stepId", "events actor"),
  "events.actor_run_id": none(KEPT),
  "events.actor_agent_id": from("changes agentId", "events agentId"),
  "event_fires.held_by": from("eventFires heldBy"),
  "poll_items.item_id": none("its source's own name for it"),
  "poll_items.held_by": none("found again at the scheduler's next tick"),
  "take_rows.id": none("its record's own, made anew as it loads (`NEW_IDS`)"),
  "take_rows.table_id": from("takes tableId"),
  "take_rows.row_id": from("takes rowId"),
  "take_rows.declined_job_id": from("takes declinedJobId"),
  "held_deliveries.item_id": none("its source's own name for it"),
  "held_records.person_id": none("each is the person's who accepts, or held under a new one again"),
  "held_records.record_id": none("its record's own, which says it as its kind does"),
  "held_records.conversation_id": none("the Job's its record is of"),
  "held_records.record": none("a record of another kind, by that one's places"),
  "fields.choices": none("a choice's, its field's own"),
  "rows.values": none("the cells, by `IdMap.record` as their fields' types say"),
  "attachments.owner_id": from("files ownerId"),
  "marketplaces.entries": none("read again from where it is"),
  "plugins.components": none("read again from the plugin"),
  "plugins.not_imported": none("read again from the plugin"),
  "plugins.definitions": none("read again from the plugin"),
  "plugins.created": from("plugins created"),
  "plugins.native_declined": none("read by nothing since the runner-wide install went"),
  "tools.headers_sealed": none("sealed anew, by names"),
  "tools.actions": none(AS_IS),
  "tools.disabled": none(AS_IS),
  "tools.actions_left_out": none(AS_IS),
  "tools.pollable": none(AS_IS),
  "tools.catalog_id": none("a catalog's own name"),
  "tools.upstream": none("a plugin's name, address and transport"),
  "tools.overridden": none(AS_IS),
  "tools.oauth_client_id": none("an authorization server's"),
  "tools.open_calls": none("none is under way in what was just loaded"),
  "plugin_conflicts.element_id": from("conflicts toolId", "conflicts triggerId", "conflicts tableId", "conflicts skillId"),
  "plugin_conflicts.old": marks("conflicts"),
  "plugin_conflicts.mine": marks("conflicts"),
  "plugin_conflicts.next": marks("conflicts"),
  "plugin_conflicts.merged": marks("conflicts"),
  "plugin_readings.facts": from("releaseNotes uses"),
  "audit.actor": from("audit actor"),
  "audit.actor_agent_id": from("audit agentId"),
  "audit.job_id": from("audit jobId"),
  "audit.resource_id": from("audit resourceId"),
  "audit.details": from("audit details"),
  "audit.trace_id": none("a trace stays where it was made"),
  "memories.author": from("memories writtenBy", "privateMemories writtenBy"),
  "memory_revisions.author": from("revisions author"),
};

test("every column of a table an archive holds that may have an id says which place gives it, or why none does", () => {
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const table of Object.values(schema)) {
    if (!is(table, PgTable)) continue;
    const { name, columns, foreignKeys } = getTableConfig(table);
    if (TABLES[name]![0]!.to === "stays") continue;
    const refers = new Map(
      foreignKeys.flatMap((key) => key.reference().columns.map((column) => [column.name, getTableName(key.reference().foreignTable)] as const)),
    );
    for (const column of columns) {
      const to = refers.get(column.name);
      if (to !== undefined) {
        // Which record it names, the archive's own references say; a session stays in its install.
        const kinds = TABLES[to]!.flatMap((place) => ("as" in place && place.as !== "manifest" ? place.as : []));
        // A page request stays (`archive/tables.ts`), and so does each question that hangs on one.
        if (!["workspaces", "organizations", "session", "page_requests"].includes(to))
          expect(
            kinds.some((kind) => NEW_IDS[kind] !== null),
            `${name}.${column.name}`,
          ).toBe(true);
        continue;
      }
      if (column.primary && column.name === "id" && !COLUMNS[`${name}.id`]) {
        const kinds = TABLES[name]!.flatMap((place) => ("as" in place && place.as !== "manifest" ? place.as : []));
        if (name !== "organizations" && name !== "workspaces" && kinds.every((kind) => NEW_IDS[kind] === null)) missing.push(`${name}.id`);
        continue;
      }
      const type = column.getSQLType();
      const named = type === "text" && !column.enumValues?.length && /(^|_)(id|ids|by|identifier|source|for|replaces|approved_key)$/.test(column.name);
      if (!/^jsonb?$|\[\]$/.test(type) && !named) continue;
      const place = `${name}.${column.name}`;
      seen.add(place);
      const said = COLUMNS[place];
      if (!said) missing.push(place);
      else if ("marks" in said) expect(isHistory(said.marks), place).toBe(true);
      else if ("from" in said)
        for (const at of said.from) {
          const [kind, where] = at.split(" ") as [Kind, string];
          const known = [...Object.keys(IDS[kind]), ...(GONE_ONLY[kind] ?? [])];
          expect(
            known.some((path) => path === where || path.startsWith(`${where}.`) || path.startsWith(`${where}[]`)),
            `${place}: ${at}`,
          ).toBe(true);
        }
    }
  }
  expect(
    missing,
    `a column that names something: say in COLUMNS here what it names, and carry it in archive/ids.ts $(see docs/architecture/workspace-archive.md#adding-a-table-or-a-field)`,
  ).toEqual([]);
  expect(Object.keys(COLUMNS).filter((place) => !seen.has(place))).toEqual([]);
});

test("ten million ids take eight bytes each, outside the heap, and as many new ones are all different", () => {
  const many = 10_000_000;
  const used = () => {
    globalThis.gc!();
    return process.memoryUsage();
  };
  const before = used();
  const map = new IdMap(INTO, { rows: many - 1000, fields: 1000 });
  for (let n = 1; n <= 1000; n++) map.add("fields", { id: `f${n}`, type: "text" } as ArchiveField);
  const record = { id: "" };
  for (let n = many - 1000; n > 0; n--) {
    record.id = `r${n}`;
    map.add("rows", record);
  }
  // Sorted as the first is looked for.
  const [first, second, last] = [map.of(`r${many - 1000}`), map.of(`r${many - 1001}`), map.of("r1")];
  const after = used();
  // In the file's order, whatever their numbers.
  expect([last, second, first].toSorted()).toEqual([first, second, last]);
  expect(first).toMatch(/^row_[0-9A-HJKMNP-TV-Z]{26}$/);
  const arrays = after.arrayBuffers - before.arrayBuffers;
  console.info(`the id map of ${many} records: ${(arrays / 1e6).toFixed(1)} MB of arrays, ${((after.heapUsed - before.heapUsed) / 1e6).toFixed(1)} MB of heap`);
  expect(arrays).toBeLessThan(81e6);
  expect(after.heapUsed - before.heapUsed).toBeLessThan(5e6);
  // Never more than the reader's own ceiling, whichever kinds they are of.
  expect(heldBytes({ rows: many }, 0)).toBeLessThan(MAX_HELD_BYTES);
  expect(new Set(Array.from({ length: 100_000 }, (_, i) => map.of(`r${i * 90 + 1}`))).size).toBe(100_000);
});
