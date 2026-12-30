import { randomUUID } from "node:crypto";
import { call } from "@orpc/server";
import { asc, eq, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { Scheduler } from "../engine/scheduler.ts";
import { type JobIdentity } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { type Ids, readBy, readByJob, telling } from "../rpc/test-support.ts";
import { emptyContext, emptyDb, firedBySchedule, signedInAs } from "../runners/test-support.ts";
import { readableIds } from "../workspace/access.ts";
import { type Db, migrateDb } from "./client.ts";
import { agents, audit, conversationReads, eventFires, memories, memoryRevisions, questions, runs, spending, spendingCalls, spendingLimits } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

// One Stem per workspace, on an install where each person had their own. Everything of one person's holds their word, so
// a reader that shows someone else's is found whatever it shows it in.

const BEFORE = "0185_strict_permissions_audit";
const DAY_MS = 86_400_000;
const now = new Date();
const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
const tomorrow = new Date(today.getTime() + DAY_MS);
/** `days` ago, at a time of its own. */
const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);

/**
 * `space`: Olga owns the organization and has the newest Stem, Ada (a member) the oldest, Mia manages it, Lee has left,
 * Gil was deleted; Ben never had one. The word of each is in everything theirs.
 */
const WORDS = { ada: "zanzibar", mia: "marzipan", olga: "obsidian", lee: "licorice", gil: "gossamer", ben: "birchwood" } as const;
const STEMS = ["ada", "mia", "olga", "lee", "gil"] as const;
const PEOPLE = ["ada", "mia", "olga", "ben"] as const;

type Row = Record<string, unknown>;
/** Inserts rows as they are, whatever the code's schema is by now. */
async function put(db: Db, table: string, ...rows: Row[]) {
  for (const row of rows) {
    const entries = Object.entries(row).filter(([, v]) => v !== undefined);
    const value = (v: unknown) =>
      v instanceof Date ? sql`${v.toISOString()}::timestamptz` : typeof v === "object" && v !== null ? sql`${JSON.stringify(v)}::jsonb` : sql`${v}`;
    await db.execute(
      sql`insert into ${sql.identifier(table)} (${sql.join(
        entries.map(([k]) => sql.identifier(k)),
        sql`, `,
      )}) values (${sql.join(
        entries.map(([, v]) => value(v)),
        sql`, `,
      )})`,
    );
  }
}
const read = async <T>(db: Db, query: ReturnType<typeof sql>) => ((await db.execute(query)) as unknown as { rows: T[] }).rows;

async function old() {
  const db = await emptyDb();
  await migrateTo(db, BEFORE);
  await db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  return db;
}

const chatDef = (agentId: string, triggerId: string) => ({
  trigger: { type: "manual", field: { id: triggerId, key: "trigger", label: "Chat", type: "chat", agentId, prompt: "" } },
  steps: [],
  edges: [],
});
const jobDef = (agentId: string, name: string, triggerId: string, prompt = "Work.") => ({
  trigger: { type: "manual", field: { id: triggerId, key: "trigger", label: "Start", type: "button" } },
  steps: [{ id: "job", key: "job", type: "agent", name, agentId, prompt }],
  edges: [{ from: triggerId, to: "job" }],
});
const snapshot = (agentId: string, name: string) => ({
  ...{ id: agentId, name, harnessId: "cli", systemPrompt: "", skills: [], tools: [], bundles: ["data", "configure"], tables: "all" },
  ...{ selfLearning: ["agent", "workspace"], consults: [], escalations: [], revision: 0 },
});

/** The rows of `space`, and what each test asks about them. */
async function seeded() {
  const db = await old();
  const ws = { workspace_id: "space" };
  await put(db, "organizations", { id: "org" });
  await put(db, "workspaces", { id: "space", organization_id: "org" });
  for (const id of ["ada", "mia", "olga", "lee", "ben"])
    await put(db, "user", { id, name: `${id[0]!.toUpperCase()}${id.slice(1)}`, email: `${id}@example.com` });
  for (const id of PEOPLE) await put(db, "organization_members", { organization_id: "org", user_id: id, role: id === "olga" ? "owner" : "member" });
  for (const id of ["ada", "mia", "ben"]) await put(db, "workspace_members", { ...ws, user_id: id, role: id === "mia" ? "manager" : "member" });
  await put(db, "runners", { ...ws, id: "runner", owner_id: "olga", name: "Box", token_hash: "hash", clis: { claude: "2.1.248" }, last_seen_at: now });
  await put(db, "runners", { ...ws, id: "laptop", owner_id: "ada", name: "Laptop", token_hash: "hash_2" });
  await put(db, "harnesses", {
    ...{ ...ws, id: "cli", owner_id: "olga", name: "CLI", type: "cli", kind: "claude-code", permission_mode: "default", runner_id: "runner", max_working: 50 },
  });
  await put(db, "tables", { ...ws, id: "clients", name: "Clients" });
  await put(db, "agents", {
    ...{ ...ws, id: "quill", owner_id: "mia", name: "Quill", harness_id: "cli", system_prompt: "", bundles: ["data"], self_learning: ["agent"] },
    consult_mode: "auto",
  });
  const manual = (placement: string) => ({ kind: "manual", placement });
  await put(
    db,
    "triggers",
    { id: "quill_chat", agent_id: "quill", owner_id: "mia", kind: "manual", name: "Chat", config: manual("chat") },
    // Told of every Job that ends.
    { id: "quill_jobs", agent_id: "quill", owner_id: "mia", kind: "primitive", name: "Jobs", config: { kind: "primitive", tableId: "job", on: ["finished"] } },
  );
  await put(db, "workflows", { ...ws, id: "flow", owner_id: "ada", name: "Flow", current_version: 1 });
  await put(db, "workflow_versions", {
    ...{ workflow_id: "flow", version: 1, owner_id: "ada" },
    def: { ...jobDef("stem_ada", "Stem", "start"), steps: [{ id: "job", key: "job", type: "agent", name: "Stem", agentId: "stem_ada", prompt: WORDS.ada }] },
  });

  const attach = (id: string, person: string | null, jobId: string, word: string) =>
    put(db, "attachments", {
      ...{ ...ws, id, owner_id: person ?? "gil", job_id: jobId, name: `${word}.txt`, mime: "application/octet-stream", size: 5, image: false },
    });
  const asRun = (id: string, owner: string | null, agentId: string, status: string, more: Row) => ({
    ...{ ...ws, id, owner_id: owner, agent_id: agentId, source: "agent", version: 0, status, created_at: ago(2) },
    ...{ snapshot: snapshot(agentId, agentId === "quill" ? "Quill" : "Stem"), finished_at: ["succeeded", "failed"].includes(status) ? ago(1) : undefined },
    ...more,
  });
  /** A run with one step, what was asked and said in it, an artifact and a file; the step's id is the run's. */
  const run = async (
    row: Row & { id: string; owner_id: unknown; status: string; def: { steps: unknown[]; trigger: { field: { id: string } } } },
    word: string,
  ) => {
    await put(db, "runs", row);
    const { id, status } = row;
    const of = { owner_id: row.owner_id, run_id: id, step_run_id: `step_${id}` };
    const open = ["running", "waiting"].includes(status);
    await put(db, "step_runs", {
      ...{ id: `step_${id}`, run_id: id, node_id: row.def.steps.length ? "job" : row.def.trigger.field.id, status, harness_id: "cli", runner_id: "runner" },
      ...{ session_id: `session_${id}`, started_at: ago(2), finished_at: open ? undefined : ago(1), outputs: open ? undefined : { text: `Done: ${word}` } },
    });
    await put(
      db,
      "messages",
      { ...of, id: `asked_${id}`, role: "user", text: `Is ${word} safe?` },
      { ...of, id: `said_${id}`, role: "assistant", text: `Yes, ${word} ` },
    );
    await put(db, "artifacts", { id: `art_${id}`, run_id: id, step_run_id: `step_${id}`, message_id: `said_${id}`, title: word, format: "html", code: word });
    await attach(`file_${id}`, row.owner_id as string | null, id, word);
    return of;
  };
  const asks = (id: string, of: Row, person: string | null, more: Row) => ({ ...of, id, addressee_id: person, status: "pending", placement: "chat", ...more });

  /** An entry of `person`'s with `agentId`: `at` is its scope and its path. */
  const entry = async (id: string, at: [scope: string, path: string], [person, agentId]: [string | null, string | null], body: string, more: Row = {}) => {
    const [scope, path] = at;
    const author = { type: "agent", agentId: agentId ?? "quill", runId: `chat_${person}`, configure: false };
    const text = { path, name: body.slice(0, 80), description: body, type: "fact", body };
    await put(db, "memories", {
      ...ws,
      id,
      owner_id: person,
      scope,
      person_id: scope === "person" ? person : null,
      agent_id: agentId,
      ...text,
      revision: 2,
      author,
      ...more,
    });
    for (const revision of [1, 2])
      await put(db, "memory_revisions", { id: `${id}_${revision}`, memory_id: id, revision, ...text, author, removed: revision === 2 && !!more.removed_at });
    await put(db, "audit", {
      ...{ ...ws, id: `audit_${id}`, owner_id: person, actor: { type: "job", runId: `chat_${person}` }, action: "memory.written", resource_type: "memory" },
      ...{ resource_id: id, result: "ok", details: { memoryId: id, scope, operation: "add", ...(agentId && { agentId }) } },
    });
  };
  /** As long as a path may be, so a number beside it has no room. */
  const longPath = `${"📓".repeat(20)}${"a".repeat(77)}.md`;

  const calls = { input_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, cache_write_1h_tokens: 0, output_tokens: 1 };
  const amounts = {
    ada: { amount: 500, period: "day", day: 4_000_000, month: 4_500_000 },
    mia: { amount: 2000, period: "month", day: 1_000_000, month: 9_000_000 },
    olga: { amount: 1000, period: "month", day: 2_000_000, month: 6_000_000 },
    lee: { amount: 500, period: "day", day: 0, month: 3_000_000 },
    gil: { amount: 500, period: "day", day: 0, month: 250_000 },
  } as const;
  for (const [n, person] of STEMS.entries()) {
    const word = WORDS[person];
    const owner = person === "gil" ? null : person;
    const stem = `stem_${person}`;
    await put(db, "agents", {
      ...{ ...ws, id: stem, owner_id: owner, name: "Stem", harness_id: "cli", system_prompt: "", built_in: "assistant", created_at: ago(90 - n) },
      ...{ bundles: ["data", "configure"], self_learning: ["agent", "workspace"], consult_mode: "auto" },
      cli_rules: [{ cli: "claude-code", rule: `Bash(${word})`, decision: "allow" }],
    });
    const trigger = (id: string, kind: string, name: string, config: Row, more: Row = {}) => ({
      ...{ id: `${id}_${person}`, agent_id: stem, owner_id: owner, kind, name, config, created_at: ago(90 - n), updated_at: ago(90 - n) },
      ...more,
    });
    const weekly = { kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" };
    await put(
      db,
      "triggers",
      trigger("t_chat", "manual", "Chat", manual("chat")),
      // Mia turned hers on.
      trigger("t_review", "schedule", "Review the workspace", weekly, person === "mia" ? { updated_at: ago(3) } : { enabled: false }),
      trigger(
        "t_mail",
        "poll",
        "Mail",
        { kind: "poll", toolId: "mail", tool: "list", arguments: {}, items: "", id: "id", everyMinutes: 60 },
        { last_checked_at: now },
      ),
      trigger("t_rows", "primitive", "Rows", { kind: "primitive", tableId: "clients", on: ["created"] }),
    );
    if (person === "mia")
      await put(db, "trigger_fires", { id: "fired_mia", trigger_id: "t_review_mia", scheduled_for: ago(1), status: "started", owner_id: "mia" });

    // A chat under way, one that ended and one they shared; a Job that ended and one that waits.
    const chatting = chatDef(stem, `t_chat_${person}`);
    const chat = `chat_${person}`;
    const conversation = (id: string) => ({ def: chatting, trigger_id: `t_chat_${person}`, conversation_id: id });
    if (owner) {
      const of = await run({ ...asRun(chat, owner, stem, "running", conversation(chat)) } as never, word);
      await put(db, "message_parts", { message_id: `said_${chat}`, text: `it ` }, { message_id: `said_${chat}`, text: `is ${word}.` });
      await put(db, "chat_queue", { ...of, id: `queued_${person}`, text: `And ${word}?` });
      await run({ ...asRun(`ended_${person}`, owner, stem, "succeeded", conversation(`ended_${person}`)) } as never, word);
      // Consulted from their chat: read with it.
      await run({ ...asRun(`told_${person}`, owner, "quill", "running", { def: jobDef("quill", "Quill", "consult"), conversation_id: chat }) } as never, word);
      const consult = { kind: "consult", agentId: "quill", question: word };
      await put(
        db,
        "questions",
        asks(`consult_${person}`, of, null, { kind: "consult", addressee_agent_id: "quill", consult_run_id: `told_${person}`, payload: consult }),
      );
    }
    // Shared: the workspace's to read, before and after.
    await run(
      { ...asRun(`open_${person}`, owner, stem, "succeeded", { ...conversation(`open_${person}`), shared_at: ago(1), share_version: 1 }) } as never,
      `open-${person}`,
    );
    const past = `past_${person}`;
    const going = `going_${person}`;
    const job = (trigger: string) => ({ def: jobDef(stem, "Stem", trigger), trigger_id: trigger, job_trigger_id: trigger, job_trigger_name: "Mail" });
    await run(
      {
        ...asRun(past, owner, stem, "succeeded", { ...job(`t_review_${person}`), cause: { kind: "schedule", scheduledFor: ago(2).toISOString(), depth: 0 } }),
      } as never,
      word,
    );
    const of = await run(
      {
        ...asRun(going, owner, stem, "waiting", { ...job(`t_mail_${person}`), cause: { kind: "poll", triggerId: `t_mail_${person}`, itemId: "1", depth: 0 } }),
      } as never,
      word,
    );
    // What its Jobs asked another agent was the workspace's to read, and stays so.
    await run({ ...asRun(`asked_${person}`, owner, "quill", "running", { def: jobDef("quill", "Quill", "consult") }) } as never, `asked-${person}`);
    const proposal = { items: [{ tool: "tables_create", input: { name: word } }], agent_id: stem, run_id: going, owner_id: owner };
    await put(db, "proposals", { ...proposal, id: `prop_${person}`, status: "asked", question_id: `ask_${person}` });
    await put(
      db,
      "questions",
      asks(`q_${person}`, of, owner, {
        kind: "question",
        payload: { kind: "question", questions: [{ question: word, header: word, options: [], multiSelect: false }] },
      }),
      asks(`ask_${person}`, of, owner, {
        ...{ kind: "approval", placement: "notifications", proposal_id: `prop_${person}` },
        payload: { kind: "permission", toolName: "request_approval", input: { message: word }, canAlwaysAllow: false },
      }),
      asks(`asking_${person}`, of, null, {
        ...{ kind: "consult", addressee_agent_id: "quill", consult_run_id: `asked_${person}` },
        payload: { kind: "consult", agentId: "quill", question: `asked-${person}` },
      }),
    );
    // What told others of their Job and wasn't dealt with yet.
    const told = {
      ...ws,
      table_id: "job",
      row_id: past,
      operation: "finished",
      changed_field_ids: [],
      before: {},
      after: { agentId: stem, status: "succeeded" },
    };
    await put(db, "events", { ...told, id: `ended_job_${person}`, owner_id: owner, actor: { type: "job", runId: past } });
    await put(db, "event_fires", {
      id: `told_fire_${person}`,
      trigger_id: "quill_jobs",
      event_id: `ended_job_${person}`,
      status: "deferred",
      created_at: ago(1),
    });

    // Held by their Stem's budget.
    const held = { scope: "agent", id: stem, name: "Stem", period: "day" };
    await put(db, "polls", { id: `poll_${person}`, trigger_id: `t_mail_${person}`, at: ago(1), status: "polled", found: 2, fresh: 2, message: word });
    await put(
      db,
      "poll_items",
      { id: `mail_1_${person}`, trigger_id: `t_mail_${person}`, item_id: `${word}-1`, content: word, first_seen: ago(2), status: "started", run_id: going },
      { id: `mail_2_${person}`, trigger_id: `t_mail_${person}`, item_id: `${word}-2`, content: word, first_seen: ago(1), status: "deferred", held_by: held },
    );
    const created = { ...ws, table_id: "clients", operation: "created", changed_field_ids: [], before: {}, after: {}, processed_at: ago(1) };
    await put(db, "events", { ...created, id: `row_${person}`, row_id: `row_${person}`, actor: { type: "user", userId: "olga" } });
    await put(db, "event_fires", {
      id: `row_fire_${person}`,
      trigger_id: `t_rows_${person}`,
      event_id: `row_${person}`,
      status: "deferred",
      created_at: ago(1),
      held_by: held,
    });

    // Memory: what is private to them already, and what their Stem kept as its own since.
    if (owner) {
      await entry(`note_${person}`, ["person", "notes.md"], [owner, stem], `${word} one`);
      await entry(`long_${person}`, ["person", longPath], [owner, stem], `${word} long`);
      await entry(`quill_${person}`, ["person", "notes.md"], [owner, "quill"], `${word} with Quill`);
    }
    await entry(`own_${person}`, ["agent", "notes.md"], [owner, stem], `${word} two`);
    await entry(`own_long_${person}`, ["agent", longPath], [owner, stem], `${word} long two`);
    await entry(`own_gone_${person}`, ["agent", "old.md"], [owner, stem], `${word} removed`, { removed_at: ago(1) });

    // Money.
    const { amount, period, ...spent } = amounts[person];
    await put(db, "spending_limits", {
      ...ws,
      id: `limit_${person}`,
      kind: "budget",
      scope: "agent",
      agent_id: stem,
      period,
      amount_cents: amount,
      set_by: "olga",
    });
    await put(db, "spending_limits", {
      ...{
        ...ws,
        id: `limit_mail_${person}`,
        kind: "budget",
        scope: "trigger",
        trigger_id: `t_mail_${person}`,
        period: "day",
        amount_cents: 100,
        set_by: "olga",
      },
      name: "Mail",
    });
    // Still under way when the migration reads the clock, even begun just before midnight.
    const period_end = new Date(now.getTime() + 2 * DAY_MS);
    const per = { day: { period: "day", period_start: today, period_end }, month: { period: "month", period_start: month, period_end } };
    await put(
      db,
      "spending",
      { ...ws, id: `day_${person}`, scope: "agent", agent_id: stem, ...per.day, settled_micros: spent.day, top_up_cents: person === "ada" ? 300 : 0 },
      {
        ...ws,
        id: `month_${person}`,
        scope: "agent",
        agent_id: stem,
        ...per.month,
        settled_micros: spent.month,
        reached_at: person === "ada" ? ago(1) : undefined,
      },
      { ...ws, id: `mail_${person}`, scope: "trigger", trigger_id: `t_mail_${person}`, ...per.day, settled_micros: 10 },
    );
    await put(db, "spending_reservations", {
      ...ws,
      id: `held_${person}`,
      spending_id: `day_${person}`,
      step_run_id: `step_${going}`,
      connection: "process",
      micros: 5,
    });
    const name = { agent_id: stem, agent_name: "Stem" };
    await put(
      db,
      "spending_calls",
      {
        ...ws,
        ...calls,
        ...name,
        id: `call_1_${person}`,
        at: month,
        run_id: past,
        step_run_id: `step_${past}`,
        model: "opus",
        cost_micros: spent.month - spent.day,
      },
      {
        ...{ ...ws, ...calls, ...name, id: `call_2_${person}`, at: now, run_id: going, step_run_id: `step_${going}`, model: "opus", cost_micros: spent.day },
        ...{ trigger_id: `t_mail_${person}`, trigger_name: "Mail" },
      },
    );
    // Her Job at its limit, told to Mia: of the trigger it keeps, and of the Job itself.
    if (person === "ada")
      for (const [id, key, source] of [
        ["trigger", { trigger_id: "t_mail_ada" }, { kind: "trigger", triggerId: "t_mail_ada", name: "Mail" }],
        ["job", { run_id: going }, { kind: "job", runId: going }],
      ] as const) {
        await put(db, "spending", { ...ws, id: `limited_${id}`, scope: "jobLimit", ...key });
        await put(db, "questions", {
          ...{ id: `limited_${id}`, owner_id: "mia", addressee_id: "mia", kind: "notice", status: "pending", placement: "notifications" },
          ...{ spending_id: `limited_${id}`, payload: { kind: "notice", notice: "jobLimit", source, agentName: "Stem", openedAt: ago(1) } },
        });
      }
    if (person === "ada" || person === "mia")
      await put(db, "questions", {
        ...{
          id: `notice_${person}`,
          owner_id: owner,
          addressee_id: owner,
          kind: "notice",
          status: "pending",
          placement: "notifications",
          spending_id: `month_${person}`,
        },
        payload: {
          ...{ kind: "notice", notice: "reached", scope: "agent", agentId: stem, name: "Stem", period: "month", start: month, end: nextMonth, timeZone: "UTC" },
          ...{ reachedAt: ago(1), budgetCents: amount, amounts: { limitCents: amount, estimatedMicros: 1, subscriptionMicros: 0, reserveMicros: null } },
        },
      });
  }
  // Ada's memory is full, and over it once the two are one.
  for (let i = 0; i < 98; i++) await entry(`more_${i}`, ["person", `more/${i}.md`], ["ada", "stem_ada"], `${WORDS.ada} ${i}`);
  await entry("shared_note", ["workspace", "notes.md"], [null, null], "everyone-knows");
  // With an ordinary agent: Ada's chat, the one Ben shared, and its Job.
  const quillChat = (id: string, person: string, more: Row = {}) =>
    asRun(id, person, "quill", "running", { def: chatDef("quill", "quill_chat"), trigger_id: "quill_chat", conversation_id: id, ...more });
  await run(quillChat("quill_ada", "ada") as never, WORDS.ada);
  await run(quillChat("quill_ben", "ben") as never, WORDS.ben);
  await run(quillChat("quill_open", "ben", { shared_at: ago(1), share_version: 1 }) as never, "open-quill");
  await run(asRun("quill_job", "ada", "quill", "succeeded", { def: jobDef("quill", "Quill", "button") }) as never, "open-job");
  // Ada's workflow has a step of her Stem's.
  await put(db, "runs", { ...ws, id: "flow_run", owner_id: "ada", workflow_id: "flow", source: "workflow", version: 1, status: "running", created_at: ago(1) });
  await put(db, "step_runs", {
    id: "flow_step",
    run_id: "flow_run",
    node_id: "job",
    status: "running",
    harness_id: "cli",
    working: true,
    session_id: "flow_session",
  });
  await put(
    db,
    "questions",
    asks("flow_q", { run_id: "flow_run", step_run_id: "flow_step", owner_id: "ada" }, "ada", {
      kind: "question",
      payload: { kind: "question", questions: [] },
    }),
  );
  // Ada's computer signs in for her, and a plugin's fields wait for her Stem.
  await put(db, "subscription_enrollments", { ...ws, id: "enrolled", runner_id: "laptop", user_id: "ada", harness: "claude-code", identity: "ada" });
  await put(db, "personal_grants", {
    ...ws,
    id: "grant",
    step_run_id: "step_going_ada",
    runner_id: "laptop",
    enrollment_id: "enrolled",
    actor_id: "ada",
    expires_at: tomorrow,
  });
  await put(db, "plugins", { ...ws, id: "plugin", owner_id: "ada", name: "kit", description: "", components: { skills: [], mcpServers: [], agents: [] } });
  const conflict = { plugin_id: "plugin", owner_id: "ada", element_id: "quill", run_id: "going_ada" };
  await put(
    db,
    "plugin_conflicts",
    { ...conflict, id: "c_field", kind: "trigger", field: "name", status: "stem" },
    { ...conflict, id: "c_table", kind: "table", field: "clients", status: "approval", merged: {} },
  );
  // Each has a page; Ada and Mia kept their Stem's chat on it.
  for (const id of ["ada", "mia"]) {
    await put(db, "pages", { ...ws, id: `page_${id}`, owner_id: id, kind: "page", title: "Mine" });
    await put(db, "widgets", {
      id: `widget_${id}`,
      owner_id: id,
      page_id: `page_${id}`,
      type: "trigger-form",
      title: "Chat",
      trigger_id: `t_chat_${id}`,
      layout: { x: 0, y: 0, w: 1, h: 1 },
    });
  }
  return { db, longPath };
}

/** Whether each run was readable by `person`, as the rule was until now, were they in the workspace. */
async function readBefore(db: Db, person: string) {
  const rows = await read<{ id: string }>(
    db,
    sql`select r.id from runs r left join runs c on c.id = r.conversation_id left join agents a on a.id = r.agent_id
      where (r.conversation_id is null and (r.owner_id = ${person} or a.built_in is distinct from 'assistant'))
        or c.owner_id = ${person} or c.shared_at is not null`,
  );
  return rows.map((r) => r.id).sort();
}
const everyRun = async (db: Db) => (await read<{ id: string }>(db, sql`select id from runs order by id`)).map((r) => r.id);
const counts = async (db: Db) => {
  const tables = await read<{ name: string }>(db, sql`select tablename as name from pg_tables where schemaname = 'public' order by 1`);
  const out: Record<string, number> = {};
  for (const { name } of tables) out[name] = (await read<{ n: number }>(db, sql`select count(*)::int as n from ${sql.identifier(name)}`))[0]!.n;
  return out;
};
/** The memory texts `person` read before: their private ones, and what their own Stem kept. */
const memoryBefore = async (db: Db, person: string) =>
  (
    await read<{ body: string }>(
      db,
      sql`select m.body from memories m left join agents a on a.id = m.agent_id
        where m.person_id = ${person} or (m.scope = 'agent' and a.built_in = 'assistant' and a.owner_id = ${person}) order by 1`,
    )
  ).map((r) => r.body);

/** The server on the upgraded database, with each person signed in to it. */
async function server(db: Db) {
  const context = { ...(await emptyContext(db)), workspaceId: "space", organizationId: "org" };
  const people = {} as Record<(typeof PEOPLE)[number], Awaited<ReturnType<typeof signedInAs<typeof context>>>>;
  for (const id of PEOPLE) people[id] = await signedInAs(context, id);
  return { context, people };
}

test("on upgrade one Stem stays, the organization owner's, and every person reads exactly what they read before", { timeout: 240_000 }, async () => {
  const { db, longPath } = await seeded();
  const everyone = [...PEOPLE, "lee"];
  const before = Object.fromEntries(await Promise.all(everyone.map(async (p) => [p, await readBefore(db, p)] as const)));
  const memory = Object.fromEntries(await Promise.all(everyone.map(async (p) => [p, await memoryBefore(db, p)] as const)));
  // Each had something of their own, which no other read.
  for (const p of STEMS.filter((p) => p !== "gil"))
    expect(before[p]).toEqual(expect.arrayContaining([`chat_${p}`, `ended_${p}`, `told_${p}`, `past_${p}`, `going_${p}`]));
  expect(memory.ada).toHaveLength(104);
  const had = await counts(db);
  const total = await read(db, sql`select sum(cost_micros)::int as cost, count(*)::int as n from spending_calls`);

  await migrateDb(db);

  expect((await db.select().from(agents).where(eq(agents.builtIn, "assistant"))).map((a) => [a.id, a.ownerId, a.name, a.cliRules])).toEqual([
    ["stem_olga", "olga", "Stem", []],
  ]);
  // Nothing went but the other Stems, what a deleted person's Stem left to no one, and what a stopped run holds no more; each page is pinned for its person.
  const has = await counts(db);
  const changed = Object.fromEntries(Object.entries(has).flatMap(([t, n]) => (n === had[t] ? [] : [[t, n - (had[t] ?? 0)]])));
  expect(changed).toMatchInlineSnapshot(`
    {
      "access_grants": 0,
      "access_tokens": 0,
      "agent_tool_decisions": 0,
      "agents": -4,
      "artifact_consents": 0,
      "artifacts": -2,
      "attachment_texts": 0,
      "audit": 34,
      "cases": 0,
      "connector_grants": 0,
      "conversation_reads": 42,
      "email_deliveries": 0,
      "email_failure_deliveries": 0,
      "email_sends": 0,
      "event_fires": -5,
      "held_deliveries": 0,
      "held_records": 0,
      "import_parts": 0,
      "job_helpers": 0,
      "job_narrowings": 0,
      "job_repositories": 0,
      "memories": -3,
      "memory_revisions": -6,
      "message_parts": -6,
      "messages": -4,
      "morning_summaries": 0,
      "note_push_deliveries": 0,
      "notes": 0,
      "notification_settings": 0,
      "oauth_access_token": 0,
      "oauth_client": 0,
      "oauth_client_assertion": 0,
      "oauth_client_resource": 0,
      "oauth_consent": 0,
      "oauth_refresh_token": 0,
      "oauth_resource": 0,
      "page_pins": 2,
      "page_request_stops": 0,
      "page_requests": 0,
      "page_versions": 0,
      "personal_grants": -1,
      "plugin_conflicts": -1,
      "plugin_readings": 0,
      "polls": -5,
      "proposals": -1,
      "published_branches": 0,
      "push_failure_deliveries": 0,
      "questions": -3,
      "run_limits": 0,
      "runner_pair_requests": 0,
      "runs": -2,
      "setup_steps": 0,
      "spending_limits": -4,
      "staged_pushes": 0,
      "step_runs": -2,
      "subscription_limits": 0,
      "subscription_plan_caps": 0,
      "take_decisions": 0,
      "take_rows": 0,
      "team_members": 0,
      "team_permissions": 0,
      "teams": 0,
      "tool_effects": 0,
      "tool_sign_in_agents": 0,
      "tool_sign_ins": 0,
      "triggers": -7,
      "two_factor": 0,
      "waits": 0,
    }
  `);
  expect(await read(db, sql`select tablename from pg_tables where schemaname = 'public' and tablename like 'merging%'`)).toEqual([]);
  expect(await read(db, sql`select sum(cost_micros)::int as cost, count(*)::int as n from spending_calls`)).toEqual(total);

  const { context, people } = await server(db);
  const ids = await everyRun(db);
  // Gil's Jobs, which nobody could read, are gone.
  expect(
    Object.values(before)
      .flat()
      .filter((id) => !ids.includes(id)),
  ).toEqual([]);
  const mayRead = async (p: string) => [...(await readableIds({ db, ownerId: p }, ids))].sort();
  for (const p of PEOPLE) expect(await mayRead(p), p).toEqual(before[p]);
  expect(await mayRead("lee")).toEqual([]);
  for (const p of PEOPLE) {
    const { entries, removed } = await call(router.memories.list, { scope: "person", agentId: "stem_olga" }, { context: people[p] });
    const quill = await call(router.memories.list, { scope: "person", agentId: "quill" }, { context: people[p] });
    expect([...entries, ...removed, ...quill.entries].map((e) => e.body).sort(), p).toEqual([...memory[p]!].sort());
    expect((await call(router.memories.mine, undefined, { context: people[p] })).map((a) => a.id)).toEqual(p === "ben" ? [] : ["quill", "stem_olga"]);
  }
  // What Stem itself remembers starts empty, and is the workspace's.
  expect(await call(router.memories.list, { scope: "agent", agentId: "stem_olga" }, { context: people.ada })).toMatchObject({ entries: [], removed: [] });
  // Two entries at one path: the private one keeps it, the other is beside it, its history with it.
  const ada = await db.select().from(memories).where(eq(memories.personId, "ada")).orderBy(asc(memories.id));
  const pathOf = (id: string) => ada.find((m) => m.id === id)?.path;
  expect([pathOf("note_ada"), pathOf("own_ada"), pathOf("long_ada")]).toEqual(["notes.md", "notes-2.md", longPath]);
  expect(pathOf("own_long_ada")).toMatch(/^(📓){20}a{75}-2\.md$/u);
  expect(pathOf("own_long_ada")!.length).toBe(120);
  expect((await db.select().from(memoryRevisions).where(eq(memoryRevisions.memoryId, "own_ada"))).map((r) => r.path)).toEqual(["notes-2.md", "notes-2.md"]);

  // Lee comes back: what was theirs is there, and nothing of anyone else's.
  await put(db, "organization_members", { organization_id: "org", user_id: "lee", role: "member" });
  await put(db, "workspace_members", { workspace_id: "space", user_id: "lee", role: "member" });
  const lee = await signedInAs(context, "lee");
  expect(await mayRead("lee")).toEqual(before.lee);
  expect((await call(router.memories.list, { scope: "person", agentId: "stem_olga" }, { context: lee })).entries.map((e) => e.body).sort()).toEqual(
    memory.lee!.filter((b) => !b.endsWith("with Quill") && !b.endsWith("removed")).sort(),
  );
});

// Every reader as every person and Job: each read of a run also checks its limits (`access/limits.ts`).
test("after the upgrade no reader, whoever or whatever Job asks, shows one person's past to another", { timeout: 480_000 }, async () => {
  const { db } = await seeded();
  await migrateDb(db);
  const { context, people } = await server(db);
  const all = async (column: string, table: string) =>
    (await read<{ id: string }>(db, sql`select ${sql.identifier(column)} as id from ${sql.identifier(table)} order by 1`)).map((r) => r.id);
  const chatTrigger = "t_chat_olga";
  const button = async (agentId: string) =>
    (
      await call(
        router.triggers.create,
        { agentId, name: "Look around", instructions: "Look.", config: { kind: "manual", placement: "button" } },
        { context: people.mia },
      )
    ).id;
  const [stemButton, quillButton] = [await button("stem_olga"), await button("quill")];
  const start = async (p: (typeof PEOPLE)[number], agentId: string, triggerId: string): Promise<JobIdentity> => {
    const { runId } = await call(router.jobs.start, { triggerId }, { context: people[p] });
    return { runId, ownerId: p, workspaceId: "space", agentId };
  };
  const given: Ids = {
    agents: ["stem_olga", "quill"],
    runs: await everyRun(db),
    questions: await all("id", "questions"),
    artifacts: await all("id", "artifacts"),
    harnessId: "cli",
    runnerId: "runner",
    triggers: await all("id", "triggers"),
    words: [...Object.values(WORDS), "everyone-knows"],
  };
  const asked = { owner: { ...context, ownerId: "olga" }, given, files: [] };
  const others = (p: string | null) =>
    Object.entries(WORDS)
      .filter(([id]) => id !== p)
      .map(([, word]) => word);
  for (const p of PEOPLE) {
    const seen = await readBy(asked, people[p]);
    expect(telling(seen, others(p)), p).toEqual([]);
    // Their own is there to be found, and what everyone reads.
    for (const path of ["runs.get", "jobs.get", "artifacts.get", "runs.conversations", ...(p === "ben" ? [] : ["memories.list"])])
      expect(
        telling(seen, [WORDS[p]]).filter((name) => name.startsWith(path)),
        `${path} of ${p}`,
      ).not.toEqual([]);
    expect(telling(seen, ["open-mia"])).not.toEqual([]);
    expect(telling(seen, ["asked-mia"])).not.toEqual([]);
  }
  // Each starts a chat with the one Stem: it reads their private memory, no one else's, and none of anyone's chats.
  for (const p of PEOPLE) {
    const seen = await readByJob(asked, await start(p, "stem_olga", chatTrigger));
    expect(telling(seen, others(p)), `a chat of ${p}`).toEqual([]);
    const own = telling(seen, [WORDS[p]]).filter((name) => name.startsWith("memory_read"));
    expect(own.length > 0, `the memory of ${p}`).toBe(p !== "ben");
  }
  // A Job of the workspace's, whoever started it, by hand or on a schedule, of Stem or of another agent, and one that
  // answers in a shared conversation: nobody's.
  const scheduled = await start("olga", "stem_olga", stemButton);
  await firedBySchedule({ db }, scheduled.runId);
  const shared = await start("ada", "stem_olga", chatTrigger);
  await call(router.runs.share, { runId: shared.runId, version: 0 }, { context: people.ada });
  const jobs = [
    scheduled,
    shared,
    await start("ada", "stem_olga", stemButton),
    await start("olga", "stem_olga", stemButton),
    await start("ada", "quill", quillButton),
  ];
  for (const job of jobs) {
    const seen = await readByJob(asked, job);
    expect(telling(seen, Object.values(WORDS)), `${job.runId} of ${job.ownerId}`).toEqual([]);
    expect(telling(seen, ["everyone-knows"]), "it runs, and reads what everyone does").not.toEqual([]);
  }
});

test("on upgrade what a Stem that goes was doing stops whole, and nothing of it is left for the server to trip on", { timeout: 240_000 }, async () => {
  const { db } = await seeded();
  await migrateDb(db);
  const state = async () =>
    Object.fromEntries((await db.select({ id: runs.id, status: runs.status, error: runs.error }).from(runs)).map((r) => [r.id, r.error ?? r.status]));
  const stopped = '{"key":"engine.fail.stopped"}';
  const after = await state();
  for (const p of ["ada", "mia", "lee"])
    expect(
      [`chat_${p}`, `told_${p}`, `going_${p}`, `asked_${p}`].map((id) => after[id]),
      p,
    ).toEqual([stopped, stopped, stopped, stopped]);
  // Olga's chat goes on with the Stem that stays; her Job, half done as hers, doesn't go on as the workspace's.
  expect(["chat_olga", "told_olga", "going_olga", "asked_olga", "flow_run"].map((id) => after[id])).toEqual(["running", "running", stopped, stopped, stopped]);
  expect(["quill_ada", "quill_ben", "quill_open"].map((id) => after[id])).toEqual(["running", "running", "running"]);
  // What was said so far is in its message.
  expect(await read(db, sql`select text from messages where id = 'said_chat_ada'`)).toEqual([{ text: `Yes, ${WORDS.ada} it is ${WORDS.ada}.` }]);
  const left = await read(
    db,
    sql`select st.id from step_runs st join runs r on r.id = st.run_id where r.status = 'failed'
      and (st.status in ('pending', 'running', 'waiting') or st.working or st.queued_at is not null or st.pending_action ->> 'paused' is not null)`,
  );
  expect(left).toEqual([]);
  expect(await read(db, sql`select id from personal_grants`)).toEqual([]);
  const open = await db.select({ id: questions.id }).from(questions).where(eq(questions.status, "pending")).orderBy(asc(questions.id));
  expect(open.map((q) => q.id)).toEqual(["consult_olga", "limited_job", "limited_trigger", "notice_ada", "notice_mia"]);
  expect(await read(db, sql`select id, status, question_id from proposals where id = 'prop_ada'`)).toEqual([
    { id: "prop_ada", status: "draft", question_id: null },
  ]);
  expect(await read(db, sql`select id, status from plugin_conflicts`)).toEqual([{ id: "c_field", status: "open" }]);
  // Told as any stop: no word of what it was doing.
  const told = await db.select().from(audit).where(eq(audit.jobId, "going_ada")).orderBy(asc(audit.action));
  expect(told.map((r) => [r.action, r.result, r.details])).toEqual([
    ["consult.ended", "failed", { agentId: "quill", consultedJobId: "asked_ada", outcome: "stopped" }],
    ["job.failed", "failed", { reason: "stopped" }],
    ["question.expired", "ok", { questionKind: "approval" }],
    ["question.expired", "ok", { questionKind: "question" }],
  ]);

  // Triggers: the review nobody turned on and the plain chat go with the Stem; the rest is the one Stem's, off, its creator's still.
  const triggers = await read(db, sql`select id, agent_id, owner_id, enabled from triggers where id like 't_%' order by id`);
  expect(triggers).toMatchInlineSnapshot(`
    [
      {
        "agent_id": "stem_olga",
        "enabled": true,
        "id": "t_chat_olga",
        "owner_id": "olga",
      },
      {
        "agent_id": "stem_olga",
        "enabled": false,
        "id": "t_mail_ada",
        "owner_id": "ada",
      },
      {
        "agent_id": "stem_olga",
        "enabled": false,
        "id": "t_mail_gil",
        "owner_id": null,
      },
      {
        "agent_id": "stem_olga",
        "enabled": false,
        "id": "t_mail_lee",
        "owner_id": "lee",
      },
      {
        "agent_id": "stem_olga",
        "enabled": false,
        "id": "t_mail_mia",
        "owner_id": "mia",
      },
      {
        "agent_id": "stem_olga",
        "enabled": true,
        "id": "t_mail_olga",
        "owner_id": "olga",
      },
      {
        "agent_id": "stem_olga",
        "enabled": false,
        "id": "t_review_mia",
        "owner_id": "mia",
      },
      {
        "agent_id": "stem_olga",
        "enabled": false,
        "id": "t_review_olga",
        "owner_id": "olga",
      },
      {
        "agent_id": "stem_olga",
        "enabled": false,
        "id": "t_rows_ada",
        "owner_id": "ada",
      },
      {
        "agent_id": "stem_olga",
        "enabled": false,
        "id": "t_rows_gil",
        "owner_id": null,
      },
      {
        "agent_id": "stem_olga",
        "enabled": false,
        "id": "t_rows_lee",
        "owner_id": "lee",
      },
      {
        "agent_id": "stem_olga",
        "enabled": false,
        "id": "t_rows_mia",
        "owner_id": "mia",
      },
      {
        "agent_id": "stem_olga",
        "enabled": true,
        "id": "t_rows_olga",
        "owner_id": "olga",
      },
    ]
  `);
  expect(await read(db, sql`select id, trigger_id from widgets order by id`)).toEqual([
    { id: "widget_ada", trigger_id: "t_chat_olga" },
    { id: "widget_mia", trigger_id: "t_chat_olga" },
  ]);
  expect(await read(db, sql`select distinct status, held_by from poll_items where id like 'mail_2_%'`)).toEqual([{ status: "refused", held_by: null }]);
  expect(await read(db, sql`select id from polls`)).toEqual([]);
  expect(await db.select().from(eventFires).where(eq(eventFires.triggerId, "quill_jobs"))).toEqual([]);

  // A start of the server, and a tick of the scheduler: nothing fails, nothing starts for what went.
  const { context, people } = await server(db);
  const before = await everyRun(db);
  await context.engine.recover();
  const scheduler = new Scheduler(db, context.engine);
  await scheduler.tick();
  await scheduler.tick();
  await context.engine.idle();
  const started = (await everyRun(db)).filter((id) => !before.includes(id));
  expect(started).toEqual([]);
  // The notices of the budgets that went close as their people read them.
  for (const p of ["ada", "mia"] as const) expect(await call(router.questions.notices, { status: "pending" }, { context: people[p] })).toEqual([]);
  // Ada's Job was stopped and is a private conversation of hers: what told Mia it was at its limit says nothing of it any more.
  const limited = (await call(router.questions.notices, { status: "all" }, { context: people.mia })).filter((n) => n.notice.notice === "jobLimit");
  const opened = { kind: "notice", notice: "jobLimit", openedAt: expect.any(String) };
  expect(Object.fromEntries(limited.map((n) => [n.id, [n.status, n.notice, n.jobLimit]]))).toEqual({
    limited_job: ["answered", { ...opened, source: { kind: "conversation" } }, undefined],
    // Its trigger is the one Stem's now, for everyone to see.
    limited_trigger: ["answered", { ...opened, source: { kind: "trigger", triggerId: "t_mail_ada", name: "Mail" }, agentName: "Stem" }, undefined],
  });
  // Each can talk to Stem from their page at once.
  for (const p of PEOPLE) {
    const { runId } = await call(router.jobs.start, { triggerId: "t_chat_olga" }, { context: people[p] });
    expect(await call(router.runs.get, { runId }, { context: people[p] })).toMatchObject({ privateReads: expect.anything() });
  }
});

test("on upgrade the one Stem's budget holds what all of them spent, and no limit grows", async () => {
  const { db } = await seeded();
  await migrateDb(db);
  const limits = await db.select().from(spendingLimits).where(eq(spendingLimits.scope, "agent"));
  expect(limits.map((l) => [l.agentId, l.period, l.amountCents])).toEqual([["stem_olga", "month", 1000]]);
  const rows = await db.select().from(spending).where(eq(spending.agentId, "stem_olga")).orderBy(asc(spending.period));
  // Ada's top-up was for hers alone.
  expect(rows.map((r) => [r.period, r.settledMicros, r.topUpCents])).toEqual([
    ["day", 7_000_000, 0],
    ["month", 22_750_000, 0],
  ]);
  const calls = await db.select().from(spendingCalls);
  expect(new Set(calls.map((c) => [c.agentId, c.agentName, c.triggerId, c.triggerName].join()))).toEqual(new Set(["stem_olga,Stem,,"]));
  expect(calls.reduce((sum, c) => sum + c.costMicros, 0)).toBe(22_750_000);
});

/** One workspace more, `id`, with a Stem of each of `people`, each with a chat, a past Job and an entry. */
async function small(db: Db, id: string, people: (string | null)[]) {
  await put(db, "workspaces", { id, organization_id: `org_${id}` });
  await put(db, "harnesses", { workspace_id: id, id: `h_${id}`, name: "Cloud", type: "cloud", kind: "anthropic", model: "m", api_key_sealed: "sealed" });
  for (const [n, p] of people.entries()) {
    const stem = `stem_${id}_${p}`;
    await put(db, "agents", {
      workspace_id: id,
      id: stem,
      owner_id: p,
      name: "Stem",
      harness_id: `h_${id}`,
      system_prompt: "",
      built_in: "assistant",
      created_at: ago(9 - n),
    });
    const run = { workspace_id: id, owner_id: p, agent_id: stem, source: "agent", version: 0, status: "succeeded" };
    await put(db, "runs", { ...run, id: `job_${id}_${p}` });
    // A deleted person's chats went with them.
    if (p) await put(db, "runs", { ...run, id: `chat_${id}_${p}`, conversation_id: `chat_${id}_${p}` });
    await put(db, "memories", {
      ...{
        workspace_id: id,
        id: `m_${id}_${p}`,
        scope: "agent",
        agent_id: stem,
        owner_id: p,
        path: "n.md",
        name: "n",
        description: "n",
        type: "fact",
        body: "n",
      },
      ...{ revision: 1, author: { type: "user" } },
    });
  }
}

test("on upgrade a workspace of one keeps its Stem, one with none gains none, and one whose only Stem's person left keeps that one for everyone", async () => {
  const db = await old();
  for (const p of ["sol", "ann", "lee", "max", "kim"]) await put(db, "user", { id: p, name: p, email: `${p}@example.com` });
  for (const id of ["solo", "bare", "left", "kept"]) await put(db, "organizations", { id: `org_${id}` });
  const member = (id: string, user: string, role: string) => put(db, "organization_members", { organization_id: `org_${id}`, user_id: user, role });
  await member("solo", "sol", "owner");
  await member("bare", "ann", "owner");
  await member("left", "max", "owner");
  await member("kept", "kim", "owner");
  await small(db, "solo", ["sol"]);
  await small(db, "bare", []);
  await small(db, "left", ["lee", null]);
  // Retention has deleted the one Job of Kim's Stem since; their chat may still quote it.
  await small(db, "kept", ["kim"]);
  await db.delete(runs).where(eq(runs.id, "job_kept_kim"));
  const call = { input_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cache_write_1h_tokens: 0, output_tokens: 0, run_id: "r", step_run_id: "s" };
  await put(db, "spending_calls", {
    ...call,
    workspace_id: "bare",
    id: "b1",
    at: now,
    model: "m",
    agent_id: "stem_one",
    agent_name: "Stem",
    trigger_id: "t",
    trigger_name: "Mail",
    cost_micros: 3,
  });
  await put(db, "spending_calls", { ...call, workspace_id: "bare", id: "b2", at: now, model: "m", agent_id: "stem_two", agent_name: "Stem", cost_micros: 4 });

  await migrateDb(db);
  expect((await db.select({ id: agents.id }).from(agents).orderBy(asc(agents.id))).map((a) => a.id)).toEqual([
    "stem_kept_kim",
    "stem_left_lee",
    "stem_solo_sol",
  ]);
  const ran = await db.select({ id: runs.id, owner: runs.ownerId, of: runs.conversationId, agent: runs.agentId }).from(runs).orderBy(asc(runs.id));
  expect(ran).toEqual([
    { id: "chat_kept_kim", owner: "kim", of: "chat_kept_kim", agent: "stem_kept_kim" },
    { id: "chat_left_lee", owner: "lee", of: "chat_left_lee", agent: "stem_left_lee" },
    { id: "chat_solo_sol", owner: "sol", of: "chat_solo_sol", agent: "stem_solo_sol" },
    { id: "job_left_lee", owner: "lee", of: "job_left_lee", agent: "stem_left_lee" },
    { id: "job_solo_sol", owner: "sol", of: "job_solo_sol", agent: "stem_solo_sol" },
  ]);
  // Max, who owns the organization, reads nothing of Lee's.
  const max = await readableIds(
    { db, ownerId: "max" },
    ran.map((r) => r.id),
  );
  expect([...max]).toEqual([]);
  expect((await db.select().from(memories).orderBy(asc(memories.id))).map((m) => [m.id, m.scope, m.personId, m.agentId])).toEqual([
    ["m_kept_kim", "person", "kim", "stem_kept_kim"],
    ["m_left_lee", "person", "lee", "stem_left_lee"],
    ["m_solo_sol", "person", "sol", "stem_solo_sol"],
  ]);
  const reads = await db.select().from(conversationReads).orderBy(asc(conversationReads.conversationId), asc(conversationReads.source));
  expect(reads.filter((r) => r.conversationId.endsWith("sol")).map((r) => [r.conversationId, r.source])).toEqual([
    // Its chat may quote that Stem's Job, a private conversation from here on.
    ["chat_solo_sol", "before"],
    ["chat_solo_sol", "memory"],
    ["job_solo_sol", "before"],
    ["job_solo_sol", "memory"],
  ]);
  expect(reads.filter((r) => r.conversationId === "chat_kept_kim").map((r) => r.source)).toEqual(["before", "memory"]);
  // With no Stem, what one spent is told as Stem's, of no agent and one row.
  expect((await db.select().from(spendingCalls).orderBy(asc(spendingCalls.id))).map((c) => [c.agentId, c.agentName, c.triggerId, c.costMicros])).toEqual([
    [null, "Stem", null, 3],
    [null, "Stem", null, 4],
  ]);
});

test("an upgrade that stops halfway changes nothing, and works when it is run again", { timeout: 240_000 }, async () => {
  const { db } = await seeded();
  const rows = () =>
    Promise.all(
      [
        "agents",
        "runs",
        "step_runs",
        "messages",
        "memories",
        "memory_revisions",
        "questions",
        "triggers",
        "spending",
        "spending_calls",
        "audit",
        "widgets",
      ].map((t) => read(db, sql`select to_jsonb(t) as row from ${sql.identifier(t)} t order by t.id`)),
    );
  const before = [await counts(db), await rows(), await read(db, sql`select count(*)::int as n from drizzle.__drizzle_migrations`)];
  // Its last step but one, once everything else is done.
  await db.execute(sql`create function stops() returns trigger language plpgsql as $$ begin raise exception 'power cut'; end $$`);
  await db.execute(sql`create trigger stops before delete on agents for each row execute function stops()`);
  await expect(migrateDb(db)).rejects.toThrow();
  await db.execute(sql`drop trigger stops on agents`);
  await db.execute(sql`drop function stops()`);
  expect([await counts(db), await rows(), await read(db, sql`select count(*)::int as n from drizzle.__drizzle_migrations`)]).toEqual(before);
  await migrateDb(db);
  expect((await db.select({ id: agents.id }).from(agents).where(eq(agents.builtIn, "assistant"))).map((a) => a.id)).toEqual(["stem_olga"]);
  // One Stem per workspace from here on, whoever asks.
  await expect(
    put(db, "agents", { workspace_id: "space", id: randomUUID(), owner_id: "ada", name: "Stem", harness_id: "cli", system_prompt: "", built_in: "assistant" }),
  ).rejects.toThrow();
});
