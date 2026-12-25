import { eq, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { limitsFor, periodState } from "../spending/scopes.ts";
import { emptyDb } from "../runners/test-support.ts";
import { audit, eventFires, pollItems, proposals, questions, spending, spendingCalls, spendingLimits, spendingReservations, stepRuns } from "./schema.ts";
import { migrateTo } from "./upgrade-fixture.ts";

// `home`: its Stems' budget was set to $20 a month by Ada; `plain`: nobody set it, so $5 a day held.
// Ada and Grace have a Stem in `home`, Ada one in `plain`; Linus left, and only his period's row is there.
const DAY = ["2026-12-16T00:00:00Z", "2026-12-17T00:00:00Z"] as const;
const MONTH = ["2026-12-01T00:00:00Z", "2027-01-01T00:00:00Z"] as const;

async function upgraded(stems = true) {
  const db = await emptyDb();
  await migrateTo(db, "0182_consults_any_configure");
  await db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  await db.execute(sql`insert into organizations (id) values ('org')`);
  await db.execute(sql`insert into workspaces (id, organization_id) values ('home', 'org'), ('plain', 'org')`);
  await db.execute(sql`insert into "user" (id, name, email, email_verified) values
    ('ada', 'Ada', 'ada@example.com', true), ('grace', 'Grace', 'grace@example.com', true), ('linus', 'Linus', 'linus@example.com', true)`);
  await db.execute(sql`insert into harnesses (id, workspace_id, name, type, kind, model, api_key_sealed) values
    ('h_home', 'home', 'Cloud', 'cloud', 'anthropic', 'claude-sonnet', 'sealed-key'), ('h_plain', 'plain', 'Cloud', 'cloud', 'anthropic', 'claude-sonnet', 'sealed-key')`);
  await db.execute(sql`insert into agents (id, workspace_id, owner_id, name, harness_id, system_prompt, built_in) values
    ('clerk', 'home', 'ada', 'Clerk', 'h_home', '', null)`);
  if (stems)
    await db.execute(sql`insert into agents (id, workspace_id, owner_id, name, harness_id, system_prompt, built_in) values
      ('stem_ada', 'home', 'ada', 'Stem', 'h_home', '', 'assistant'), ('stem_grace', 'home', 'grace', 'Stem', 'h_home', '', 'assistant'),
      ('stem_plain', 'plain', 'ada', 'Stem', 'h_plain', '', 'assistant')`);
  await db.execute(sql`insert into spending_limits (id, workspace_id, kind, scope, agent_id, period, amount_cents, set_by) values
    ('l_home', 'home', 'budget', 'workspace', null, 'month', 10000, 'ada'), ('l_stem', 'home', 'budget', 'stem', null, 'month', 2000, 'ada'),
    ('l_clerk', 'home', 'budget', 'agent', 'clerk', 'day', 700, 'ada')`);
  type Row = [id: string, ws: string, scope: string, period: "day" | "month" | null, settled: number];
  const row = ([id, ws, scope, period, settled]: Row, more: { agent?: string; person?: string; topUp?: number; reached?: string } = {}) => {
    const { agent = null, person = null, topUp = 0, reached = null } = more;
    const [start, end] = period === "day" ? DAY : MONTH;
    return sql`(${id}, ${ws}, ${scope}, ${agent}, ${person}, ${period}, ${start}::timestamptz, ${end}::timestamptz, ${settled}, ${topUp}, ${reached}::timestamptz)`;
  };
  await db.execute(sql`insert into spending (id, workspace_id, scope, agent_id, person_id, period, period_start, period_end, settled_micros, top_up_cents, reached_at) values
    ${sql.join(
      [
        row(["s_home", "home", "workspace", null, 31_000_000]),
        row(["s_clerk", "home", "agent", "day", 1_000_000], { agent: "clerk" }),
        row(["s_ada_day", "home", "stem", "day", 6_000_000], { person: "ada" }),
        row(["s_ada_month", "home", "stem", "month", 20_000_000], { person: "ada", reached: "2026-12-16T09:00:00Z" }),
        row(["s_grace", "home", "stem", "month", 8_000_000], { person: "grace" }),
        row(["s_linus", "home", "stem", "month", 2_000_000], { person: "linus" }),
        row(["s_plain", "plain", "stem", "day", 4_000_000], { person: "ada", topUp: 100 }),
      ],
      sql`, `,
    )}`);
  await db.execute(sql`insert into spending_reservations (id, workspace_id, spending_id, step_run_id, connection, micros) values
    ('held', 'plain', 's_plain', 'call', 'process', 250000)`);
  type Call = [id: string, ws: string, at: string, agent: string, person: string | null, cost: number];
  type More = { trigger?: string; plan?: boolean; name?: string | null; personal?: boolean };
  const call = ([id, ws, at, agent, person, cost]: Call, more: More = {}) => {
    const { trigger = null, plan = false, name = "Stem", personal = false } = more;
    return sql`(${id}, ${ws}, ${at}::timestamptz, 'run', 'step', 'claude-sonnet', ${agent}, ${name}, ${trigger}, ${person}, ${name !== "Clerk"}, 0, 0, 0, 0, 0, ${cost}, ${plan}, ${personal})`;
  };
  await db.execute(sql`insert into spending_calls (id, workspace_id, at, run_id, step_run_id, model, agent_id, agent_name, trigger_id, person_id, stem, input_tokens, cache_read_tokens,
    cache_write_tokens, cache_write_1h_tokens, output_tokens, cost_micros, plan_login, personal) values
    ${sql.join(
      [
        call(["c1", "home", "2026-12-03T10:00:00Z", "stem_ada", "ada", 14_000_000], { trigger: "t_stem" }),
        call(["c2", "home", "2026-12-16T08:00:00Z", "stem_ada", "ada", 4_000_000], { trigger: "t_stem", plan: true }),
        call(["c3", "home", "2026-12-16T09:00:00Z", "stem_ada", "ada", 2_000_000]),
        call(["c4", "home", "2026-12-16T09:00:00Z", "stem_ada", "ada", 0], { trigger: "t_stem", personal: true }),
        call(["c5", "home", "2026-12-10T09:00:00Z", "stem_grace", "grace", 8_000_000]),
        call(["c6", "home", "2026-12-10T09:00:00Z", "stem_linus", null, 2_000_000], { name: null }),
        call(["c7", "home", "2026-12-16T09:00:00Z", "clerk", null, 1_000_000], { name: "Clerk", trigger: "t_clerk" }),
        call(["c8", "plain", "2026-12-16T09:00:00Z", "stem_plain", "ada", 4_000_000]),
      ],
      sql`, `,
    )}`);
  const of = async () =>
    (
      (await db.execute(sql`select workspace_id, count(*) as calls, sum(cost_micros) as cost from spending_calls group by 1 order by 1`)) as unknown as {
        rows: unknown[];
      }
    ).rows;
  return { db, of };
}

test("on upgrade each Stem keeps its budget, what it spent, its top-up and its reservations, as an agent: no amount is lost or counted twice", async () => {
  const { db, of } = await upgraded();
  const before = await of();
  await migrateTo(db, "0184_stem_ordinary_budget");
  expect(await of()).toEqual(before);
  const limits = await db
    .select({
      ws: spendingLimits.workspaceId,
      scope: spendingLimits.scope,
      agent: spendingLimits.agentId,
      period: spendingLimits.period,
      cents: spendingLimits.amountCents,
      by: spendingLimits.setBy,
    })
    .from(spendingLimits)
    .orderBy(spendingLimits.workspaceId, spendingLimits.scope, spendingLimits.agentId);
  expect(limits).toEqual([
    { ws: "home", scope: "agent", agent: "clerk", period: "day", cents: 700, by: "ada" },
    { ws: "home", scope: "agent", agent: "stem_ada", period: "month", cents: 2000, by: "ada" },
    { ws: "home", scope: "agent", agent: "stem_grace", period: "month", cents: 2000, by: "ada" },
    { ws: "home", scope: "workspace", agent: null, period: "month", cents: 10000, by: "ada" },
    { ws: "plain", scope: "agent", agent: "stem_plain", period: "day", cents: 500, by: null },
  ]);
  const rows = await db.select().from(spending).orderBy(spending.id);
  expect(
    rows
      .filter((r) => r.scope !== "trigger")
      .map((r) => [r.id, r.scope, r.agentId, r.period, r.settledMicros, r.topUpCents, r.reachedAt?.toISOString() ?? null]),
  ).toEqual([
    ["s_ada_day", "agent", "stem_ada", "day", 6_000_000, 0, null],
    ["s_ada_month", "agent", "stem_ada", "month", 20_000_000, 0, "2026-12-16T09:00:00.000Z"],
    ["s_clerk", "agent", "clerk", "day", 1_000_000, 0, null],
    ["s_grace", "agent", "stem_grace", "month", 8_000_000, 0, null],
    ["s_home", "workspace", null, null, 31_000_000, 0, null],
    ["s_plain", "agent", "stem_plain", "day", 4_000_000, 100, null],
  ]);
  // What its trigger spent, from its calls: each period's, a personal subscription's left out; another agent's trigger isn't touched.
  expect(
    rows
      .filter((r) => r.scope === "trigger")
      .map((r) => [r.triggerId, r.period, r.settledMicros])
      .sort(),
  ).toEqual([
    ["t_stem", "day", 4_000_000],
    ["t_stem", "month", 18_000_000],
  ]);
  expect(await db.select({ id: spendingReservations.id, row: spendingReservations.spendingId }).from(spendingReservations)).toEqual([
    { id: "held", row: "s_plain" },
  ]);
  // The gate reads the same room as before: $5 and its $1 top-up, of which $4 is spent.
  const step = { workspaceId: "plain", agentId: "stem_plain", chat: true, placement: null, trigger: null };
  const { budgets, timeZone } = await limitsFor(db, step, new Date("2026-12-16T12:00:00Z"));
  expect(budgets.map((b) => b.scope)).toEqual(["workspace", "agent"]);
  const state = await db.transaction((tx) => periodState(tx, "plain", budgets[1]!, { zone: timeZone, now: new Date("2026-12-16T12:00:00Z") }));
  expect(state).toMatchObject({ id: "s_plain", limitMicros: 6_000_000, settledMicros: 4_000_000 });
  // The calls of a Stem gone with its person are still told as a Stem's.
  expect((await db.select({ name: spendingCalls.agentName }).from(spendingCalls).where(eq(spendingCalls.id, "c6")))[0]!.name).toBe("Stem");
});

test("on upgrade a workspace with no Stem left loses nothing but the budget nobody has", async () => {
  const { db, of } = await upgraded(false);
  const before = await of();
  await migrateTo(db, "0184_stem_ordinary_budget");
  expect(await of()).toEqual(before);
  expect((await db.select({ id: spending.id }).from(spending).orderBy(spending.id)).map((r) => r.id)).toEqual(["s_clerk", "s_home"]);
  expect((await db.select({ id: spendingLimits.id }).from(spendingLimits).orderBy(spendingLimits.id)).map((r) => r.id)).toEqual(["l_clerk", "l_home"]);
});

test("on upgrade what a Stem's budget holds, its Inbox item, a proposal and the Audit rows name the agent's", async () => {
  const { db } = await upgraded();
  const run = sql`insert into runs (id, workspace_id, agent_id, owner_id, version, status, source) values
    ('chat', 'home', 'stem_grace', 'grace', 0, 'running', 'agent'), ('job', 'home', 'clerk', 'ada', 0, 'running', 'agent')`;
  await db.execute(run);
  const by = (scope: string, id?: string) =>
    JSON.stringify({ kind: "deliver", paused: "budget", need: 5, by: { scope, ...(id ? { id } : {}), period: "month", never: true } });
  await db.execute(sql`insert into step_runs (id, run_id, node_id, status, pending_action) values
    ('step_chat', 'chat', 'chat', 'waiting', ${by("stem", "grace")}::jsonb), ('step_job', 'job', 'job', 'waiting', ${by("workspace")}::jsonb)`);
  await db.execute(sql`insert into triggers (id, agent_id, owner_id, kind, name, instructions, config) values
    ('t_stem', 'stem_ada', 'ada', 'poll', 'Mail', '', '{"kind":"poll"}'), ('t_table', 'stem_ada', 'ada', 'primitive', 'Rows', '', '{"kind":"primitive"}')`);
  const held = JSON.stringify({ scope: "stem", id: "ada", period: "month" });
  const says = JSON.stringify({ key: "spending.waitingAt.stem" });
  await db.execute(
    sql`insert into poll_items (id, trigger_id, item_id, content, first_seen, status, held_by, message) values ('mail', 't_stem', 'k', '{}', now(), 'deferred', ${held}::jsonb, ${says})`,
  );
  await db.execute(sql`insert into events (id, workspace_id, table_id, row_id, operation, changed_field_ids, before, after, actor) values
    ('event', 'home', 'table', 'row', 'created', '[]', '{}', '{}', '{"type":"user","userId":"ada"}')`);
  await db.execute(
    sql`insert into event_fires (id, trigger_id, event_id, status, held_by, message, created_at) values ('row', 't_table', 'event', 'deferred', ${held}::jsonb, ${says}, now())`,
  );
  const reached = {
    kind: "notice",
    notice: "reached",
    scope: "stem",
    period: "month",
    start: MONTH[0],
    end: MONTH[1],
    timeZone: "UTC",
    reachedAt: "2026-12-16T09:00:00Z",
    budgetCents: 2000,
  };
  await db.execute(sql`insert into questions (id, owner_id, addressee_id, kind, payload, status, placement, spending_id) values
    ('item', 'ada', 'ada', 'notice', ${JSON.stringify(reached)}::jsonb, 'pending', 'notifications', 's_ada_month')`);
  const change = { scope: "stem", period: "day", cents: 900 };
  const before = { period: "month", cents: 2000 };
  const items = [
    { tool: "tables_create", input: { name: "Suppliers" } },
    { tool: "spending_set_budget", input: { change, before }, shown: {} },
    { tool: "spending_set_budget", input: { change, before }, usedAt: "2026-12-02T10:00:00.000Z" },
  ];
  await db.execute(sql`insert into proposals (id, owner_id, run_id, agent_id, items, status) values
    ('p_ask', 'grace', 'chat', 'stem_grace', ${JSON.stringify(items)}::jsonb, 'asked'), ('p_no', 'ada', 'job', 'clerk', ${JSON.stringify(items.slice(0, 2))}::jsonb, 'declined')`);
  await db.execute(sql`insert into audit (id, workspace_id, actor, action, resource_type, result, details) values
    ('a1', 'home', '{"type":"stem"}', 'budget.reached', 'budget', 'ok', '{"scope":"stem","period":"month"}'),
    ('a2', 'home', '{"type":"user","userId":"ada"}', 'budget.set', 'budget', 'ok', '{"scope":"stem","setting":"budget","via":"stem","after":2000}'),
    ('a3', 'home', '{"type":"user","userId":"ada"}', 'budget.set', 'budget', 'ok', '{"scope":"workspace","after":10000}')`);

  await migrateTo(db, "0184_stem_ordinary_budget");
  expect(await db.select({ id: stepRuns.id, action: stepRuns.pendingAction }).from(stepRuns).orderBy(stepRuns.id)).toEqual([
    {
      id: "step_chat",
      action: { kind: "deliver", paused: "budget", need: 5, by: { scope: "agent", id: "stem_grace", name: "Stem", period: "month", never: true } },
    },
    { id: "step_job", action: { kind: "deliver", paused: "budget", need: 5, by: { scope: "workspace", period: "month", never: true } } },
  ]);
  const now = { heldBy: { scope: "agent", id: "stem_ada", period: "month" }, message: '{"key":"spending.waitingAt.agent"}' };
  expect(await db.select({ heldBy: pollItems.heldBy, message: pollItems.message }).from(pollItems)).toEqual([now]);
  expect(await db.select({ heldBy: eventFires.heldBy, message: eventFires.message }).from(eventFires)).toEqual([now]);
  expect((await db.select({ payload: questions.payload }).from(questions))[0]!.payload).toEqual({
    ...reached,
    scope: "agent",
    agentId: "stem_ada",
    name: "Stem",
    amounts: { limitCents: 2000, estimatedMicros: 16_000_000, subscriptionMicros: 4_000_000, reserveMicros: null },
  });
  // Its columns of then: a column added later is not there yet.
  const [ask, no] = await db.select({ items: proposals.items }).from(proposals).orderBy(proposals.id);
  const mine = { change: { scope: "agent", agentId: "stem_grace", budget: { period: "day", cents: 900 } }, before };
  expect(ask!.items).toEqual([
    items[0],
    // Asked for every person's Stem: it is never applied to one alone.
    { tool: "spending_set_budget", input: mine, shown: { name: "Stem" }, usedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/), failed: true },
    { tool: "spending_set_budget", input: mine, shown: { name: "Stem" }, usedAt: "2026-12-02T10:00:00.000Z" },
  ]);
  expect(no!.items[1]).toEqual({ tool: "spending_set_budget", input: { ...mine, change: { ...mine.change, agentId: "stem_ada" } }, shown: { name: "Stem" } });
  expect(await db.select({ actor: audit.actor, details: audit.details }).from(audit).orderBy(audit.id)).toEqual([
    { actor: { type: "scheduler" }, details: { scope: "agent", period: "month" } },
    { actor: { type: "user", userId: "ada" }, details: { scope: "agent", setting: "budget", after: 2000 } },
    { actor: { type: "user", userId: "ada" }, details: { scope: "workspace", after: 10000 } },
  ]);
});
