import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, vi } from "vitest";
import type { Db, Tx } from "../db/client.ts";
import {
  type AccountShown,
  agents,
  pluginConflicts,
  plugins,
  pollItems,
  polls,
  proposals,
  questions,
  runners,
  runs,
  tables,
  toolSignIns,
  tools,
  triggers,
} from "../db/schema.ts";
import { settled, waitingSessions } from "../db/test-support.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { storedSentence } from "../messages/index.ts";
import { applyProposal, callPlatformTool, type JobIdentity } from "../platform/call.ts";
import type { CardRead } from "../questions/answer.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, stemOf } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { InstalledTools } from "../tools/executor.ts";
import type { PollCall, PollCaller } from "../tools/poll.ts";
import { keepAnswer } from "../tools/sign-in-for.ts";
import { signInOwn } from "../tools/test-support-own.ts";
import type { TriggerConfig } from "./model.ts";
import { connectedOn } from "./private-use.ts";
import { receiveDelivery } from "./webhooks.ts";

// Triggers on an agent with a tool of private accounts, for the tests of who uses which.

type Context = Awaited<ReturnType<typeof ownerContext>>;
export const MINUTE = 60_000;
const READ = { name: "list", description: "", inputSchema: { type: "object" }, readOnly: true as const };

/**
 * Pat and Sam, members, Mia, a manager, and the owner; "Mail", of private accounts, and "Shared", on the agent Clerk (`holds`: which it
 * has); a primitive table; Pat signed in on Mail; and a scheduler on a clock the test moves, whose polls read `mailbox`.
 */
export async function privateMail(holds: ("mail" | "shared")[] = ["mail", "shared"]) {
  const base = await ownerContext();
  let at = new Date("2026-11-12T09:00:00Z");
  const time = { now: () => at, add: (ms: number) => (at = new Date(at.getTime() + ms)) };
  const owner: Context & { now: () => Date } = { ...base, now: time.now };
  const { db, workspaceId } = owner;
  const as = async (id: string, role: "member" | "manager") => ({ ...(await personContext(owner, id, role)), now: time.now });
  const [pat, sam, mia] = [await as("pat", "member"), await as("sam", "member"), await as("mia", "manager")];
  const { harnessId } = await harnessIn(db, workspaceId, owner.ownerId);
  // On Pat's runner: a runner runs only work its registrant may open (`holdsRun`), so Pat's private triggers' Jobs run on it.
  await db.update(runners).set({ ownerId: "pat" }).where(eq(runners.workspaceId, workspaceId));
  const tool = async (name: string, signInMode: "private" | "shared") => {
    const fields = { name, url: `https://${name.toLowerCase()}.example.com/mcp`, transport: "streamable-http" as const, headers: {}, auth: "oauth" as const };
    const { id } = await call(router.tools.create, { ...fields, signInMode }, { context: owner });
    await db
      .update(tools)
      .set({ actions: [READ], ...(signInMode === "shared" ? { oauthStatus: "connected" as const, signedInAt: time.now(), connectedBy: owner.ownerId } : {}) })
      .where(eq(tools.id, id));
    return id;
  };
  const toolIds = { mail: await tool("Mail", "private"), shared: await tool("Shared", "shared") };
  const table = await call(router.tables.create, { name: "Clients" }, { context: owner });
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context: owner });
  const clerk = { name: "Clerk", harnessId, systemPrompt: "", bundles: ["data" as const] };
  const agent = await call(router.agents.create, { ...clerk, toolIds: holds.map((h) => toolIds[h]) }, { context: owner });
  /** Clerk has these tools now, as `by` saves it. */
  const give = (by: Context, ...held: (keyof typeof toolIds)[]) =>
    call(router.agents.update, { ...clerk, id: agent.id, toolIds: held.map((h) => toolIds[h]) }, { context: by });
  const signIn = async (userId: string) => {
    const id = await signInOwn(owner, toolIds.mail, userId);
    await db.update(toolSignIns).set({ createdAt: time.now() }).where(eq(toolSignIns.id, id));
    return id;
  };
  await signIn("pat");
  time.add(MINUTE);

  const poll = (of: keyof typeof toolIds): TriggerConfig => ({
    ...{ kind: "poll", toolId: toolIds[of], action: "list", arguments: {}, itemsPath: "items", idPath: "id", interval: 300 },
  });
  const CONFIGS = {
    schedule: { kind: "schedule", cron: "* * * * *", timezone: "UTC" },
    poll: poll("mail"),
    webhook: { kind: "webhook" },
    table: { kind: "primitive", tableId: table.id, operations: ["created"] },
    button: { kind: "manual", placement: "button" },
  } satisfies Record<string, TriggerConfig>;
  /** The accounts a page read just now shows the person: those they have connected, on every private tool unless given, as a trigger is opened for those it uses. */
  const shown = async (by: Pick<Context, "ownerId">, toolIds?: string[]) =>
    connectedOn(db, by.ownerId, toolIds ?? (await db.select({ id: tools.id }).from(tools).where(eq(tools.signInMode, "private"))).map((t) => t.id));
  /** As a page sends them: a tool by its id alone is the account a page read just now shows there. */
  const sentAs = async (by: Context, accounts?: (string | AccountShown)[]) =>
    accounts
      ? [
          ...(await shown(
            by,
            accounts.filter((a) => typeof a === "string"),
          )),
          ...accounts.filter((a) => typeof a !== "string"),
        ]
      : shown(by);
  type Opens = { access?: "private" | "workspace"; accounts?: (string | AccountShown)[] };
  /** As the page sends it: with the accounts it shows (`shown`, unless given), which a save that opens nothing ignores. */
  const sent = async <T extends Opens>(by: Context, change: T) => ({ ...change, accounts: await sentAs(by, change.accounts) });
  const make = async (by: Context, config: TriggerConfig, extra: Opens = {}) =>
    call(router.triggers.create, { agentId: agent.id, name: "Morning", instructions: "Work.", config, ...(await sent(by, extra)) }, { context: by });
  const update = async (by: Context, id: string, change: Opens & Record<string, unknown>) =>
    call(router.triggers.update, { id, ...(await sent(by, change)) }, { context: by });
  const row = async (id: string) => (await db.select().from(triggers).where(eq(triggers.id, id)))[0]!;
  /** As the page sends it: for the access it shows, as saved unless given. */
  const allowAccount = async (by: Context, id: string, accounts?: (string | AccountShown)[], access?: "private" | "workspace" | "custom") =>
    call(router.triggers.allowAccount, { id, accounts: await sentAs(by, accounts), access: access ?? (await row(id)).access }, { context: by });

  const mailbox: { id: string }[] = [];
  /** The tool and trigger of each poll's call, what happens while it is under way, and what it answers in place of `mailbox`. */
  const calls: { toolId: string; work: unknown }[] = [];
  const during: { call?: () => Promise<unknown>; answer?: (args: Record<string, unknown>) => PollCall } = {};
  const caller: PollCaller = {
    call: async (tool, work, _action, args) => {
      calls.push({ toolId: tool.id, work });
      const data = { items: [...mailbox] };
      await during.call?.();
      return during.answer?.(args) ?? { ok: true, data, hasMore: false };
    },
  };
  const scheduler = new Scheduler(db, owner.engine, { now: time.now, polls: caller });
  const jobsOf = (triggerId: string) => db.select().from(runs).where(eq(runs.triggerId, triggerId));
  /** A delivery to Pat's webhook trigger, waiting for the next tick. */
  const deliver = async (id: string, at = time.now()) => {
    const { path } = await call(router.triggers.replaceUrl, { id }, { context: pat });
    const body = { body: "{}", raw: Buffer.from("{}"), signatures: {} as never, bytes: 2, contentType: "application/json", key: null };
    return receiveDelivery(db, owner.secrets, { secret: path.replace("/hooks/", ""), ...body }, at);
  };
  /** Pat's trigger of each kind fires once, by itself or, a button, as Pat presses it: its Job. */
  const fire = async (kind: keyof typeof CONFIGS, id: string) => {
    const before = new Set((await jobsOf(id)).map((r) => r.id));
    if (kind === "button") await call(router.jobs.start, { triggerId: id }, { context: pat });
    if (kind === "webhook") await deliver(id);
    if (kind === "table") await call(router.rows.create, { tableId: table.id, values: {} }, { context: owner });
    if (kind === "poll") {
      await scheduler.tick();
      mailbox.push({ id: `m${mailbox.length + 1}` });
    }
    time.add(10 * MINUTE);
    await scheduler.tick();
    return (await jobsOf(id)).find((r) => !before.has(r.id))!;
  };
  const itemsOf = async (id: string) =>
    Object.fromEntries((await db.select().from(pollItems).where(eq(pollItems.triggerId, id))).map((i) => [i.itemId, i.status]));
  const lastPoll = async (id: string) => (await db.select().from(polls).where(eq(polls.triggerId, id)).orderBy(polls.at)).at(-1);
  return {
    ...{ owner, db, pat, sam, mia, agent, clerk, toolIds, table, give, signIn, time, poll, CONFIGS, make, update, allowAccount, shown, row },
    ...{ mailbox, calls, during, scheduler, jobsOf, deliver, fire, itemsOf, lastPoll, harnessId },
  };
}

/** A plugin, "Kit", whose elements are Clerk, Mail and Clients, and `triggers`: the plugin's instructions for them are "Next.", someone changed them, and that waits to be decided. */
export async function kit(s: PrivateMail, ...ofIt: string[]) {
  const id = "plugin_kit";
  const at = { url: "https://example.com/kit.git", sha: "0".repeat(40), layout: "standard" as const, digest: "0".repeat(64) };
  const definitions = { agents: [], primitives: [], triggers: [] };
  const created = { trigger: ofIt };
  await s.db.insert(plugins).values({
    ...at,
    id,
    workspaceId: s.owner.workspaceId,
    ownerId: s.owner.ownerId,
    name: "Kit",
    description: "",
    components: { skills: [], mcpServers: [], agents: [] },
    definitions,
    created,
  });
  await s.db.update(agents).set({ pluginId: id, pluginComponent: "Clerk" }).where(eq(agents.id, s.agent.id));
  await s.db.update(tools).set({ pluginId: id, pluginComponent: "mail" }).where(eq(tools.id, s.toolIds.mail));
  await s.db.update(tables).set({ pluginId: id, pluginComponent: "Clients" }).where(eq(tables.id, s.table.id));
  for (const elementId of ofIt) {
    const from = { pluginId: id, pluginComponent: "Morning", upstream: { instructions: "Next." }, overridden: ["instructions"] };
    const [t] = await s.db.update(triggers).set(from).where(eq(triggers.id, elementId)).returning();
    const conflict = { kind: "trigger" as const, elementId, field: "instructions", old: null, mine: t!.instructions, next: "Next." };
    await s.db.insert(pluginConflicts).values({ ...conflict, id: `conflict_${elementId}`, pluginId: id, status: "open" });
  }
  return id;
}

export type PrivateMail = Awaited<ReturnType<typeof privateMail>>;

/** What a call says for which no private account serves. */
export const NOBODY = /this work isn't one/;

/** What a trigger's Job is told as it calls Mail, or another tool, whose server answers "read". */
export async function calling() {
  const s = await privateMail();
  vi.spyOn(s.owner.tools, "callAction").mockResolvedValue({ text: "read", isError: false } as never);
  const installed = new InstalledTools(s.db, s.owner.secrets, s.owner.tools);
  const says = async (triggerId: string, toolId = s.toolIds.mail) => {
    s.time.add(MINUTE);
    await s.scheduler.tick();
    await s.owner.engine.idle();
    const job = (await s.jobsOf(triggerId)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).at(-1)!;
    const [tool] = await s.db.select().from(tools).where(eq(tools.id, toolId));
    const called = await installed.call(tool!, { runId: job.id, agentId: s.agent.id }, "list", {}, { signal: AbortSignal.timeout(5000) });
    return called.ok ? called.result.text : storedSentence(called.error);
  };
  /** As its person's Allow in a chat keeps it (`keepApproved`). */
  const allowAgent = async (userId = "pat", toolId = s.toolIds.mail, agentId = s.agent.id) => {
    const [mine] = await s.db
      .select()
      .from(toolSignIns)
      .where(and(eq(toolSignIns.toolId, toolId), eq(toolSignIns.userId, userId)));
    await s.db.transaction((tx) => keepAnswer(tx, mine!.id, agentId, true));
  };
  const disconnect = (context = s.pat) => call(router.tools.disconnectMine, { id: s.toolIds.mail }, { context });
  const allow = (id: string, context = s.pat) => s.allowAccount(context, id);
  const without = async (id: string, context = s.pat) => (await call(router.triggers.get, { id }, { context })).withoutAccount !== undefined;
  return { ...s, says, allowAgent, disconnect, allow, without };
}

/** "Diary", another tool of private accounts, that no agent has yet; Pat signed in on it. */
export async function withDiary(s: PrivateMail) {
  const server = { url: "https://diary.example.com/mcp", transport: "streamable-http" as const, headers: {}, auth: "oauth" as const };
  const { id } = await call(router.tools.create, { ...server, name: "Diary", signInMode: "private" }, { context: s.owner });
  const [mail] = await s.db.select().from(tools).where(eq(tools.id, s.toolIds.mail));
  await s.db.update(tools).set({ actions: mail!.actions }).where(eq(tools.id, id));
  const connect = async () => {
    const signIn = await signInOwn(s.owner, id, "pat");
    await s.db.update(toolSignIns).set({ createdAt: s.time.now() }).where(eq(toolSignIns.id, signIn));
  };
  await connect();
  const give = (...toolIds: string[]) => call(router.agents.update, { ...s.clerk, id: s.agent.id, toolIds }, { context: s.owner });
  return { id, connect, give };
}

/** Two operations at once, the first begun first: on PostgreSQL each goes on until it waits or ends, while `hold`'s row is held. What each threw, or null. */
export async function raced(db: Db, hold: (tx: Tx) => Promise<unknown>, first: () => Promise<unknown>, second: () => Promise<unknown>) {
  if (!onPostgres) return Promise.all([settled(first()), settled(second())]);
  let ended = 0;
  const run = (work: () => Promise<unknown>) => settled(work()).finally(() => ended++);
  const paused = (n: number) => vi.waitFor(async () => expect(ended + (await waitingSessions(db))).toBeGreaterThanOrEqual(n), { timeout: 10_000 });
  const begun: Promise<unknown>[] = [];
  await db.transaction(async (tx) => {
    await hold(tx);
    for (const work of [first, second]) {
      begun.push(run(work));
      await paused(begun.length);
    }
  });
  return Promise.all(begun);
}

/** An agent's proposal: `by`'s Stem proposes `items`, and asks them. */
export async function proposed(s: PrivateMail, by: Context, items: { tool: string; input: object }[]) {
  const stem = await stemOf(by, s.harnessId);
  const { runId } = await call(router.jobs.start, { triggerId: stem.triggerId }, { context: by });
  const job: JobIdentity = { runId, ownerId: by.ownerId, workspaceId: s.owner.workspaceId, agentId: stem.agentId };
  const made = (await callPlatformTool(s.owner, job, "propose", { outcome: "Open it", difference: "Everyone reads it.", items })) as {
    output: { proposalId: string };
    error?: string;
  };
  if (made.error) throw new Error(made.error);
  const { proposalId } = made.output;
  const questionId = `q_${proposalId}`;
  await s.db.insert(questions).values({
    ...{ id: questionId, ownerId: by.ownerId, addresseeId: by.ownerId, runId, placement: "notifications", kind: "approval", status: "pending", proposalId },
    payload: { kind: "permission", toolName: "request_approval", input: { proposal: proposalId }, canAlwaysAllow: false },
  });
  await s.db.update(proposals).set({ status: "asked", questionId }).where(eq(proposals.id, proposalId));
  /** Its card, as its page has it. */
  const read = async () => (await call(router.questions.list, { status: "all" }, { context: by })).find((q) => q.id === questionId)!.proposal!;
  /** The private accounts the card shows, by item, as its page sends them. */
  const accounts = async () =>
    (await read()).items.flatMap((i, item) =>
      "accounts" in i && i.accounts ? [{ item, shown: i.accounts.map(({ tool, signIn }) => ({ tool, signIn })) }] : [],
    );
  /** As the page answers: with the private accounts the card shows, unless given what it showed earlier. */
  const answer = async (decision: "allow" | "deny", named: CardRead = {}) => {
    const shown = await accounts();
    return call(router.questions.answer, { questionId, answer: { kind: "permission", decision }, accounts: shown, ...named }, { context: by });
  };
  const status = async () => (await s.db.select().from(proposals).where(eq(proposals.id, proposalId)))[0]!.status;
  return { job, proposalId, read, accounts, answer, status, apply: () => applyProposal(s.owner, job, proposalId) };
}
