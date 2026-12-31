import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, harnesses, modelPrices, runs, spendingCalls, spendingLimits, stepRuns, triggers } from "../db/schema.ts";
import { keyTagOf } from "../harnesses/cloud.ts";
import { matches, ModelRule, type HarnessFacts } from "../models/match.ts";
import { payerChanged, ruleCandidates } from "../models/resolve.ts";
import { router } from "../rpc/router.ts";
import { serveProblem } from "../runners/serves.ts";
import { ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { limitsFor, stepOf } from "./scopes.ts";
import { billingOf } from "./own-key.ts";
import { stored } from "../messages/index.ts";
import { budgetHolds } from "./holds.ts";
import { members } from "./job-items.ts";
import { jobsPast } from "./past.ts";
import { decide } from "./reservations.ts";

// Who pays, and whether a budget holds, for each kind of harness, each way of choosing it and each change between that
// choice and its use. The workspace's budget is spent: work it pays for is held; work its owner pays for goes; work
// paid for otherwise than its rule chose is never spent on ("none"), as is work no rule matched.
type Kind = "workspaceKey" | "ownKey" | "keylessPrivate" | "cliPrivate";
type Choice = "ruleUser" | "ruleWorkspace" | "ruleBoth" | "fixed";
type Change = "unchanged" | "keyAdded" | "keyRemoved" | "accessChanged";
type Paid = "workspace" | "owner" | "none";

// Written out by hand: kind, then for each change the result of ruleUser, ruleWorkspace, ruleBoth, fixed.
const EXPECTED: Record<Kind, Record<Change, [Paid, Paid, Paid, Paid]>> = {
  workspaceKey: {
    unchanged: ["none", "workspace", "workspace", "workspace"],
    keyAdded: ["none", "workspace", "workspace", "workspace"],
    keyRemoved: ["none", "workspace", "workspace", "workspace"],
    // Made Private, it loses its key (`access.set`): a keyless endpoint, still the workspace's.
    accessChanged: ["none", "workspace", "workspace", "workspace"],
  },
  ownKey: {
    unchanged: ["owner", "none", "owner", "owner"],
    keyAdded: ["owner", "none", "owner", "owner"],
    keyRemoved: ["none", "none", "none", "workspace"],
    // Made Workspace, it keeps its key: the workspace's now.
    accessChanged: ["none", "none", "none", "workspace"],
  },
  keylessPrivate: {
    unchanged: ["none", "workspace", "workspace", "workspace"],
    keyAdded: ["none", "none", "none", "owner"],
    keyRemoved: ["none", "workspace", "workspace", "workspace"],
    accessChanged: ["none", "workspace", "workspace", "workspace"],
  },
  cliPrivate: {
    unchanged: ["none", "workspace", "workspace", "workspace"],
    keyAdded: ["none", "workspace", "workspace", "workspace"],
    keyRemoved: ["none", "workspace", "workspace", "workspace"],
    accessChanged: ["none", "workspace", "workspace", "workspace"],
  },
};
const CHOICES: Choice[] = ["ruleUser", "ruleWorkspace", "ruleBoth", "fixed"];
const BILLING: Record<Exclude<Choice, "fixed">, ("user" | "workspace")[]> = {
  ruleUser: ["user"],
  ruleWorkspace: ["workspace"],
  ruleBoth: ["user", "workspace"],
};

type State = { access: "private" | "workspace"; apiKeySealed: string | null };
const BEFORE: Record<Kind, State> = {
  workspaceKey: { access: "workspace", apiKeySealed: "sealed-1" },
  ownKey: { access: "private", apiKeySealed: "sealed-1" },
  keylessPrivate: { access: "private", apiKeySealed: null },
  cliPrivate: { access: "private", apiKeySealed: null },
};
function after(kind: Kind, change: Change): State {
  const s = BEFORE[kind];
  if (kind === "cliPrivate") return change === "accessChanged" ? { ...s, access: "workspace" } : s;
  if (change === "keyAdded") return { ...s, apiKeySealed: s.apiKeySealed ? "sealed-2" : "sealed-1" };
  if (change === "keyRemoved") return { ...s, apiKeySealed: null };
  if (change === "accessChanged") return s.access === "workspace" ? { access: "private", apiKeySealed: null } : { ...s, access: "workspace" };
  return s;
}

test("who pays: billing is the payer, chosen once and held to at each use, for every harness, choice and change", async () => {
  const context = await ownerContext();
  const cloud = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  await context.db
    .insert(modelPrices)
    .values({ harnessId: cloud.id, model: "m", inputMicros: 1e6, outputMicros: 1e6, cacheReadMicros: 1e6, cacheWriteMicros: 1e6 });
  const { runnerId } = await runnerWithClis(context);
  const cli = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Writer", harnessId: cloud.id, systemPrompt: "" }, { context });
  // A spent month: a cent, and every call's worst case is $0.10.
  await context.db
    .insert(spendingLimits)
    .values({ id: "lim", workspaceId: context.workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: 1 });
  const set = (id: string, s: State) =>
    context.db
      .update(harnesses)
      .set({ ...s, ownerId: context.ownerId })
      .where(eq(harnesses.id, id));
  const row = async (id: string) => (await context.db.select().from(harnesses).where(eq(harnesses.id, id)))[0]!;
  let n = 0;
  const got: string[] = [];
  const want: string[] = [];
  for (const kind of Object.keys(EXPECTED) as Kind[]) {
    const harnessId = kind === "cliPrivate" ? cli.id : cloud.id;
    for (const change of Object.keys(EXPECTED[kind]) as Change[]) {
      for (const [i, choice] of CHOICES.entries()) {
        await set(harnessId, BEFORE[kind]);
        const h0 = await row(harnessId);
        // Chosen: a rule matches the harness as `factsOf` gives it, billed as `payerOf` says.
        let billing: "user" | "workspace" | undefined;
        if (choice !== "fixed") {
          const facts: HarnessFacts = {
            id: h0.id,
            name: h0.name,
            kind: h0.kind,
            runnerId: h0.runnerId,
            bypass: false,
            model: "m",
            online: true,
            free: true,
            key: h0.type === "cli" || h0.apiKeySealed !== null || h0.kind === "openai-compatible",
            keyPayer: billingOf(h0),
            held: false,
            loginHeld: false,
            enrollment: null,
          };
          billing = matches(ModelRule.parse({ v: 1, harness: [h0.id], billing: BILLING[choice] }), [facts])[0]?.billing;
        }
        const tag0 = keyTagOf(h0);
        await set(harnessId, after(kind, change));
        let paid: Paid;
        if (choice !== "fixed" && !billing) paid = "none";
        else {
          const id = `m${n++}`;
          await context.db.insert(runs).values({
            id: `run_${id}`,
            workspaceId: context.workspaceId,
            ownerId: context.ownerId,
            source: "agent",
            version: 1,
            agentId: agent.id,
            status: "running",
          });
          await context.db.insert(stepRuns).values({
            id: `step_${id}`,
            runId: `run_${id}`,
            nodeId: id,
            status: "running",
            harnessId,
            ...(billing ? { matched: { harnessId, model: null, effort: null, billing } } : {}),
          });
          // A waiting candidate is dropped exactly when its call would be refused.
          if (billing && kind !== "cliPrivate")
            expect(await payerChanged(context.db, { harnessId, billing })).toBe(billingOf(await row(harnessId)) !== billing);
          // A CLI's turn has no worst case at a gate: who pays is whose budgets apply to it (`limitsFor`).
          if (kind === "cliPrivate") paid = (await limitsFor(context.db, (await stepOf(context.db, `step_${id}`))!)).budgets.length > 0 ? "workspace" : "owner";
          else {
            const ask = (keyTag: string) =>
              context.db.transaction((tx) => decide(tx, `step_${id}`, { tokens: 0, cap: 100_000, model: "m", keyTag }, "cloud_1"));
            // Made ready before the change: it waits, and is made again with the harness as it is now.
            let gate = await ask(tag0);
            if (gate.kind === "wait") gate = await ask(keyTagOf(await row(harnessId)));
            paid =
              gate.kind === "refused"
                ? "none"
                : gate.kind === "go" && gate.ownKey
                  ? "owner"
                  : gate.kind === "held" && gate.hold === "budget"
                    ? "workspace"
                    : "none";
            if (gate.kind === "go" && !gate.ownKey) paid = "none";
          }
        }
        const at = `${kind} ${change} ${choice}`;
        got.push(`${at}: ${paid}`);
        want.push(`${at}: ${EXPECTED[kind][change][i]}`);
      }
    }
  }
  expect(got).toEqual(want);
  // The agent kept its harness throughout.
  expect((await context.db.select({ h: agents.harnessId }).from(agents).where(eq(agents.id, agent.id)))[0]!.h).toBe(cloud.id);
});

// Whose work a Private harness may pay for: a person's own key only their own work, by the rule their subscription follows
// (`ownSpendOf`), as a match (`ruleCandidates`) and each call (`serveProblem`) read it. Written out by hand: for each work,
// what a rule that may bill either way picks, then what a Fixed agent's call does: who pays, or "none" (not served).
type Work = "own" | "keptOnWorkspaceKey" | "runAgainByOther";
const SERVED: Record<"ownKey" | "keylessPrivate", Record<Work, [Paid, Paid]>> = {
  ownKey: {
    own: ["owner", "owner"],
    keptOnWorkspaceKey: ["none", "none"],
    // A Private harness serves no Job someone else ran again, keyed or not (`servedFor`): never its owner's money either.
    runAgainByOther: ["none", "none"],
  },
  keylessPrivate: {
    own: ["workspace", "workspace"],
    // The workspace pays for a keyless one: kept on the workspace's key, its owner's schedule still runs on it.
    keptOnWorkspaceKey: ["workspace", "workspace"],
    runAgainByOther: ["none", "none"],
  },
};

test("who pays: a person's own key pays only for their own work, as their subscription does; a keyless Private harness for the workspace", async () => {
  const context = await ownerContext();
  const cloud = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  const agent = await call(router.agents.create, { name: "Writer", harnessId: cloud.id, systemPrompt: "" }, { context });
  const rule = ModelRule.parse({ v: 1, harness: [cloud.id], billing: ["user", "workspace"] });
  const got: string[] = [];
  const want: string[] = [];
  let n = 0;
  for (const [kind, sealed] of [
    ["ownKey", "sealed-1"],
    ["keylessPrivate", null],
  ] as const) {
    await context.db.update(harnesses).set({ access: "private", ownerId: context.ownerId, apiKeySealed: sealed }).where(eq(harnesses.id, cloud.id));
    const h = (await context.db.select().from(harnesses).where(eq(harnesses.id, cloud.id)))[0]!;
    for (const work of Object.keys(SERVED[kind]) as Work[]) {
      const id = `w${n++}`;
      // Their Private schedule's Job, the schedule kept on the workspace's model key or not, or run again by someone else.
      await context.db.insert(triggers).values({
        id: `trg_${id}`,
        ownerId: context.ownerId,
        agentId: agent.id,
        kind: "schedule",
        name: "Nightly",
        access: "private",
        config: { kind: "schedule", cron: "0 8 * * *", timezone: "UTC" },
        workspaceKey: work === "keptOnWorkspaceKey",
      });
      await context.db.insert(runs).values({
        id: `run_${id}`,
        workspaceId: context.workspaceId,
        ownerId: context.ownerId,
        source: "agent",
        version: 1,
        agentId: agent.id,
        status: "running",
        triggerId: `trg_${id}`,
        conversationId: `run_${id}`,
        cause: { kind: "schedule" } as never,
        trigger: { type: "schedule", scheduledFor: "2026-12-31T08:00:00.000Z", ...(work === "runAgainByOther" ? { byOther: true as const } : {}) },
      });
      const facts = (
        await context.db
          .select()
          .from(runs)
          .where(eq(runs.id, `run_${id}`))
      )[0]!;
      const [chosen] = await ruleCandidates(context.db, facts, rule, { toolIds: [], online: () => true, held: false, free: async () => true });
      const matched: Paid = !chosen ? "none" : chosen.billing === "user" ? "owner" : "workspace";
      const fixed: Paid = (await serveProblem(context.db, `run_${id}`, { id: cloud.id })) ? "none" : billingOf(h) === "user" ? "owner" : "workspace";
      got.push(`${kind} ${work}: ${matched} ${fixed}`);
      want.push(`${kind} ${work}: ${SERVED[kind][work].join(" ")}`);
    }
  }
  expect(got).toEqual(want);
});

// Two sums, never mixed: what a run spent on its owner's own key, and on the workspace's, each by its calls' payer as booked.
// The workspace's limit per Job, its items and its counts read only the workspace's; on the owner's key, the limit per Job in
// force is a hard stop on what that key spent. A $1 limit per Job; each row books its calls, then asks for its next one.
type Row = { own: number; workspace: number; nowOn: "ownKey" | "workspace"; next: number; source?: "workflow" };
type Outcome = "go" | "stopped" | "held";
// Written out by hand: dollars spent on each side, where its next call goes, what that call may cost, and what comes of it.
const SUMS: [string, Row, Outcome][] = [
  ["own key under its limit", { own: 0.9, workspace: 0, nowOn: "ownKey", next: 0.05 }, "go"],
  ["own key reaching its limit", { own: 0.8, workspace: 0, nowOn: "ownKey", next: 0.3 }, "stopped"],
  ["mixed, on the own key: the workspace's part not counted", { own: 0.5, workspace: 0.9, nowOn: "ownKey", next: 0.3 }, "go"],
  ["mixed, made Workspace mid-Job: the own key's part not counted", { own: 0.9, workspace: 0.1, nowOn: "workspace", next: 0.3 }, "go"],
  ["mixed, the workspace's part reaching its limit", { own: 0.8, workspace: 1, nowOn: "workspace", next: 0.05 }, "held"],
  ["a workflow's step on the own key reaching it", { own: 0.8, workspace: 0, nowOn: "ownKey", next: 0.3, source: "workflow" }, "stopped"],
  ["a workflow's step on the workspace's, beside it", { own: 0.8, workspace: 0.2, nowOn: "workspace", next: 0.3, source: "workflow" }, "go"],
];

test("who pays: a run's own-key and workspace spend are two sums; the limit per Job stops the own key hard and holds only the workspace's", async () => {
  const context = await ownerContext();
  const created = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  // $1 a million tokens: a call capped at `next` million tokens may cost `next` dollars.
  await context.db
    .insert(modelPrices)
    .values({ harnessId: created.id, model: "m", inputMicros: 1e6, outputMicros: 1e6, cacheReadMicros: 1e6, cacheWriteMicros: 1e6 });
  const agent = await call(router.agents.create, { name: "Writer", harnessId: created.id, systemPrompt: "" }, { context });
  await context.db.insert(spendingLimits).values({ id: "lim_job", workspaceId: context.workspaceId, kind: "jobLimit", scope: "workspace", amountCents: 100 });
  const STATES = { ownKey: { access: "private", apiKeySealed: "sealed-own" }, workspace: { access: "workspace", apiKeySealed: "sealed-own" } } as const;
  const got: string[] = [];
  const want: string[] = [];
  let n = 0;
  for (const [name, row, outcome] of SUMS) {
    const id = `s${n++}`;
    const source = row.source ?? "agent";
    await context.db.insert(runs).values({
      id: `run_${id}`,
      workspaceId: context.workspaceId,
      ownerId: context.ownerId,
      source,
      version: 1,
      ...(source === "agent" ? { agentId: agent.id } : {}),
      status: "running",
    });
    await context.db.insert(stepRuns).values({ id: `step_${id}`, runId: `run_${id}`, nodeId: id, status: "running", harnessId: created.id });
    // Its calls as booked: on the owner's key, theirs at its value and no cost; on the workspace's, its cost.
    const booked = (part: "own" | "workspace", dollars: number) =>
      context.db.insert(spendingCalls).values({
        id: `call_${id}_${part}`,
        workspaceId: context.workspaceId,
        at: new Date(),
        runId: `run_${id}`,
        stepRunId: `step_${id}`,
        harnessId: created.id,
        model: "m",
        agentId: agent.id,
        agentName: "Writer",
        inputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: 0,
        outputTokens: 1,
        ...(part === "own" ? { costMicros: 0, valueMicros: dollars * 1e6, personal: true, userId: context.ownerId } : { costMicros: dollars * 1e6 }),
      });
    if (row.own) await booked("own", row.own);
    if (row.workspace) await booked("workspace", row.workspace);
    await context.db
      .update(harnesses)
      .set({ ...STATES[row.nowOn], ownerId: context.ownerId })
      .where(eq(harnesses.id, created.id));
    const keyTag = keyTagOf({ ...STATES[row.nowOn], type: "cloud" });
    const gate = await context.db.transaction((tx) => decide(tx, `step_${id}`, { tokens: 0, cap: Math.round(row.next * 1e6), model: "m", keyTag }, "cloud_1"));
    const came: string =
      gate.kind === "go"
        ? "go"
        : gate.kind === "refused" && gate.message === stored("cloud.fail.ownKeyJobLimit")
          ? "stopped"
          : gate.kind === "held"
            ? "held"
            : gate.kind;
    got.push(`${name}: ${came}`);
    want.push(`${name}: ${outcome}`);
    // Never held on the own key, whatever it spent; and what the workspace's limit, its item and its count read is its part alone.
    if (row.nowOn === "ownKey") expect(await budgetHolds(context.db, `step_${id}`), name).toBeNull();
    const item = (await members(context.db, context.workspaceId)).find((m) => m.runId === `run_${id}`);
    if (item) expect(item.spentMicros, name).toBe(row.workspace * 1e6);
    await context.db.delete(spendingCalls).where(eq(spendingCalls.runId, `run_${id}`));
    await context.db
      .update(stepRuns)
      .set({ status: "succeeded" })
      .where(eq(stepRuns.id, `step_${id}`));
  }
  expect(got).toEqual(want);
  // "Jobs past an amount" counts the workspace's part alone: a Job that spent $5 on its owner's key is past no amount.
  await context.db.insert(runs).values({
    id: "run_rich",
    workspaceId: context.workspaceId,
    ownerId: context.ownerId,
    source: "agent",
    version: 1,
    agentId: agent.id,
    status: "running",
  });
  await context.db.insert(stepRuns).values({ id: "step_rich", runId: "run_rich", nodeId: "rich", status: "running", harnessId: created.id });
  await context.db.insert(spendingCalls).values({
    id: "call_rich",
    workspaceId: context.workspaceId,
    at: new Date(),
    runId: "run_rich",
    stepRunId: "step_rich",
    harnessId: created.id,
    model: "m",
    agentId: agent.id,
    agentName: "Writer",
    inputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 1,
    costMicros: 0,
    valueMicros: 5e6,
    personal: true,
    userId: context.ownerId,
  });
  expect(await jobsPast(context.db, context.workspaceId, { scope: "workspace" }, 1, undefined)).toBe(0);
});
