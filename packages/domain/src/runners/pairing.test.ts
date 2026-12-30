import { createHash } from "node:crypto";
import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import { audit, harnesses, organizations, runnerPairRequests, runners, subscriptionChallenges, user, workspaceMembers, workspaces } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { approvePairing, collectPairing, findRunnerByToken, PairingRefused, refusePairing, requestPairing } from "./pairing.ts";
import { addRunner, collectAccepted, ownerContext, pairIn, pairRunner, personContext, recordScopes, runnerWithClis, secondWorkspace } from "./test-support.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";
import { inScope, SYSTEM } from "../db/scope.ts";

afterEach(() => {
  vi.useRealTimers();
});

const MACHINE = { name: "build-box", os: "linux 6.8.0", arch: "arm64", version: "1.2.3" };
const secretOf = (n: number) => String(n).padStart(43, "s");

test("runners.setup › gives a manager the pair command for this server and the runner image of its commit, and creates no runner", async () => {
  const context = { ...(await ownerContext()), commit: "0123456789abcdef0123456789abcdef01234567" };
  const setup = await call(router.runners.setup, undefined, { context });
  expect(setup).toEqual({
    // It shows a link to approve the machine: no code goes in the command line.
    pairCommand: "docker exec -it dispand-runner dispand-runner pair --server https://dispand.test --root /var/lib/dispand-runner/work",
    image: "ghcr.io/polystartup/dispand-runner:sha-0123456",
    // The setup files of the same commit: neither moves with main.
    ref: "0123456789abcdef0123456789abcdef01234567",
  });
  expect(await context.db.select().from(runners)).toEqual([]);
});

test.each(["http://127.0.0.1:3000", "http://localhost:3000", "https://localhost", "http://192.0.2.10:3000"])(
  "runners.setup › no pair command at %s, which a runner in a container can't pair with",
  async (baseURL) => {
    const context = await ownerContext();
    const auth = { ...context.auth, options: { ...context.auth.options, baseURL } } as typeof context.auth;
    expect((await call(router.runners.setup, undefined, { context: { ...context, auth } })).pairCommand).toBeNull();
  },
);

test("a machine's request waits for a manager, then its secret alone shows the approval, and collects the token once accepted", async () => {
  const context = await ownerContext();
  const { code, expiresAt } = await requestPairing(context.db, secretOf(1), MACHINE, "192.0.2.7");
  expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  expect(expiresAt.getTime() - Date.now()).toBeGreaterThan(9 * 60 * 1000);
  expect(await collectPairing(context.db, secretOf(1))).toEqual({ status: "pending" });
  // The approval page sees what the machine says and the address the request came from.
  expect(await call(router.runners.pairing, { code }, { context })).toMatchObject({ machine: MACHINE, address: "192.0.2.7", runnerId: null });

  const { runnerId } = await call(router.runners.approvePairing, { code, name: "Build box" }, { context });
  // The approval hands the browser no token.
  expect(await call(router.runners.pairing, { code }, { context })).toMatchObject({ runnerId });
  // Approved, it is its approver's to see: another member with the code finds nothing.
  const pat = await personContext(context, "pat", "member");
  await expect(call(router.runners.pairing, { code }, { context: pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // The code alone collects nothing: only the machine's own secret does.
  await expect(collectPairing(context.db, secretOf(2))).rejects.toBeInstanceOf(PairingRefused);
  // The machine is shown who approved it and for which workspace; nothing is saved until it answers.
  const shown = await collectPairing(context.db, secretOf(1));
  expect(shown).toEqual({ status: "approved", runnerId, approver: { name: "Ada", email: "ada@example.com" }, workspace: "Main workspace", unasked: true });
  expect((await context.db.select({ tokenHash: runners.tokenHash }).from(runners))[0]?.tokenHash).toBeNull();
  // An answer is for that one approval.
  await expect(collectPairing(context.db, secretOf(1), { runnerId: "runner_other", accept: true })).rejects.toBeInstanceOf(PairingRefused);
  const paired = await collectPairing(context.db, secretOf(1), { runnerId, accept: true });
  if (paired.status !== "paired") throw new Error(paired.status);
  expect(paired).toEqual({ status: "paired", runnerId, token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
  const [row] = await context.db.select().from(runners).where(eq(runners.id, runnerId));
  expect(row).toMatchObject({ name: "Build box", workspaceId: context.workspaceId, ownerId: context.ownerId });
  expect(row?.tokenHash).toBe(createHash("sha256").update(paired.token).digest("hex"));
  await expect(collectPairing(context.db, secretOf(1))).rejects.toBeInstanceOf(PairingRefused);
  await expect(collectPairing(context.db, secretOf(1), { runnerId, accept: true })).rejects.toBeInstanceOf(PairingRefused);
  // Nothing but hashes is kept.
  const [request] = await context.db.select().from(runnerPairRequests);
  expect(JSON.stringify(request)).not.toContain(secretOf(1));
  expect(JSON.stringify(request)).not.toContain(code.replace("-", ""));
});

test("a code typed in lower case, without its dash or with spaces, still finds the request", async () => {
  const context = await ownerContext();
  const { code } = await requestPairing(context.db, secretOf(1), MACHINE, null);
  const typed = ` ${code.replace("-", "").toLowerCase()}\n`;
  expect(await call(router.runners.pairing, { code: typed }, { context })).toMatchObject({ machine: MACHINE });
  expect(await call(router.runners.approvePairing, { code: typed, name: "Box" }, { context })).toMatchObject({ runnerId: expect.any(String) });
});

test("an unknown or second approval is refused, and a request approved in one workspace is invisible from another", async () => {
  const owner = await ownerContext();
  const { a, b } = await secondWorkspace(owner);
  await expect(call(router.runners.approvePairing, { code: "AAAA-AAAA", name: "Box" }, { context: a })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const { code } = await requestPairing(owner.db, secretOf(1), MACHINE, null);
  const { runnerId } = await call(router.runners.approvePairing, { code, name: "Box" }, { context: a });
  await expect(call(router.runners.approvePairing, { code, name: "Again" }, { context: a })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.runners.approvePairing, { code, name: "Mine" }, { context: b })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.runners.pairing, { code }, { context: b })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await call(router.runners.pairing, { code }, { context: a })).toMatchObject({ runnerId });
  expect((await owner.db.select({ id: runners.id }).from(runners)).map((r) => r.id)).toEqual([runnerId]);
});

test("a refused request can't be approved, and its machine learns it was refused", async () => {
  const context = await ownerContext();
  const { code } = await requestPairing(context.db, secretOf(1), MACHINE, null);
  await call(router.runners.refusePairing, { code }, { context });
  expect(await collectPairing(context.db, secretOf(1))).toEqual({ status: "refused" });
  await expect(call(router.runners.approvePairing, { code, name: "Box" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.runners.pairing, { code }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await context.db.select().from(audit)).filter((r) => r.action === "workspace.runnerPairingRefused")).toHaveLength(1);
  expect(await context.db.select().from(runners)).toEqual([]);
});

test("a request expires 10 minutes after it was made, and an approval 10 minutes after it was given", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const context = await ownerContext();
  const late = await requestPairing(context.db, secretOf(1), MACHINE, null);
  const kept = await requestPairing(context.db, secretOf(2), MACHINE, null);
  vi.setSystemTime(Date.now() + 9 * 60 * 1000);
  await call(router.runners.approvePairing, { code: kept.code, name: "Box" }, { context });
  vi.setSystemTime(Date.now() + 2 * 60 * 1000);
  await expect(call(router.runners.approvePairing, { code: late.code, name: "Box" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(collectPairing(context.db, secretOf(1))).rejects.toBeInstanceOf(PairingRefused);
  expect(await collectAccepted(context.db, secretOf(2))).toMatchObject({ status: "paired" });
  // An expired request goes at the next one.
  await requestPairing(context.db, secretOf(3), MACHINE, null);
  expect(await context.db.select({ id: runnerPairRequests.id }).from(runnerPairRequests)).toHaveLength(2);
});

test("5 pending requests from one address refuse a new one from it, not from another; a refused one frees its place", async () => {
  const context = await ownerContext();
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await requestPairing(context.db, secretOf(10 + i), MACHINE, "192.0.2.9")).code);
  await expect(requestPairing(context.db, secretOf(20), MACHINE, "192.0.2.9")).rejects.toBeInstanceOf(PairingRefused);
  await requestPairing(context.db, secretOf(21), MACHINE, "192.0.2.10");
  await refusePairing(context.db, context.ownerId, codes[0]!, context);
  await requestPairing(context.db, secretOf(22), MACHINE, "192.0.2.9");
  // No limit across the install: requests from many addresses all wait.
  for (let i = 0; i < 30; i++) await requestPairing(context.db, secretOf(100 + i), MACHINE, `198.51.100.${i}`);
});

test("requests from one address at once: no more than 5 wait, the rest are refused", async () => {
  const context = await ownerContext();
  const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => requestPairing(context.db, secretOf(30 + i), MACHINE, "192.0.2.9")));
  // One finding the address's lock held is refused too, rather than waiting for it.
  const accepted = results.filter((r) => r.status === "fulfilled").length;
  expect(accepted).toBeGreaterThan(0);
  expect(accepted).toBeLessThanOrEqual(5);
  for (const r of results) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(PairingRefused);
  expect(await context.db.select({ id: runnerPairRequests.id }).from(runnerPairRequests)).toHaveLength(accepted);
  for (let i = 0; i < 5; i++) await requestPairing(context.db, secretOf(50 + i), MACHINE, "192.0.2.9").catch(() => undefined);
  expect(await context.db.select({ id: runnerPairRequests.id }).from(runnerPairRequests)).toHaveLength(5);
});

test("an IPv6 /64 shares one limit, whatever the addresses in it; an IPv4-mapped address counts as its IPv4 one", async () => {
  const context = await ownerContext();
  for (const [i, address] of ["2001:db8:0:1::1", "2001:DB8:0:1::2", "2001:0db8:0000:0001:ffff::3", "2001:db8:0:1:a:b:c:d", "2001:db8::1:0:0:0:5"].entries())
    await requestPairing(context.db, secretOf(40 + i), MACHINE, address);
  await expect(requestPairing(context.db, secretOf(50), MACHINE, "2001:db8:0:1::99")).rejects.toBeInstanceOf(PairingRefused);
  await requestPairing(context.db, secretOf(51), MACHINE, "2001:db8:0:2::1");
  // The approval page shows the address as it came.
  expect((await context.db.select({ address: runnerPairRequests.address }).from(runnerPairRequests)).map((r) => r.address)).toContain("2001:DB8:0:1::2");

  for (let i = 0; i < 5; i++) await requestPairing(context.db, secretOf(60 + i), MACHINE, i % 2 ? "::ffff:192.0.2.7" : "192.0.2.7");
  await expect(requestPairing(context.db, secretOf(70), MACHINE, "192.0.2.7")).rejects.toBeInstanceOf(PairingRefused);
});

test("a runner revoked before its machine collects can't be collected", async () => {
  const context = await ownerContext();
  const { runnerId, secret } = await addRunner(context);
  await call(router.runners.revoke, { runnerId }, { context });
  await expect(collectPairing(context.db, secret)).rejects.toBeInstanceOf(PairingRefused);
});

test("an approval with the approver's subscription hands the machine an enrollment challenge of theirs", async () => {
  const context = await ownerContext();
  const { runnerId, secret } = await addRunner(context, "Box", true);
  const paired = await collectAccepted(context.db, secret);
  if (paired.status !== "paired") throw new Error(paired.status);
  expect(paired.enrollmentChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const [challenge] = await context.db.select().from(subscriptionChallenges);
  expect(challenge).toMatchObject({
    runnerId,
    userId: context.ownerId,
    workspaceId: context.workspaceId,
    codeHash: createHash("sha256").update(paired.enrollmentChallenge!).digest("hex"),
  });
  // Without it, none.
  const plain = await addRunner(context, "Other");
  expect(await collectAccepted(context.db, plain.secret)).not.toHaveProperty("enrollmentChallenge");
});

test("declined on the machine, the approval is undone: its runner is listed nowhere and nothing collects it again", async () => {
  const context = await ownerContext();
  const { runnerId, secret } = await addRunner(context, "Declined");
  await expect(collectPairing(context.db, secret, { runnerId, accept: false })).resolves.toEqual({ status: "declined" });
  expect(await call(router.runners.list, undefined, { context })).toEqual([]);
  const [row] = await context.db.select().from(runners).where(eq(runners.id, runnerId));
  expect(row?.revokedAt).not.toBeNull();
  expect(row?.tokenHash).toBeNull();
  expect(await collectPairing(context.db, secret)).toEqual({ status: "refused" });
  await expect(collectPairing(context.db, secret, { runnerId, accept: true })).resolves.toEqual({ status: "refused" });
  // Audited as Dispand's on the machine's word, not as the approver's doing.
  const [declined] = (await context.db.select().from(audit)).filter((r) => r.action === "workspace.runnerPairingDeclined");
  expect(declined).toMatchObject({ actor: { type: "scheduler" }, ownerId: context.ownerId, details: { runnerId } });
  expect((await context.db.select({ tokenHash: runners.tokenHash }).from(runners).where(eq(runners.id, runnerId)))[0]?.tokenHash).toBeNull();
});

test("an approval answered too late: a yes is refused, a no still undoes it", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const context = await ownerContext();
  const { runnerId, secret } = await addRunner(context, "Late");
  vi.setSystemTime(Date.now() + 11 * 60 * 1000);
  await expect(collectPairing(context.db, secret, { runnerId, accept: true })).rejects.toBeInstanceOf(PairingRefused);
  await expect(collectPairing(context.db, secret, { runnerId, accept: false })).resolves.toEqual({ status: "declined" });
  expect(await call(router.runners.list, undefined, { context })).toEqual([]);
});

test("an approver who no longer manages the workspace's runners is shown, but not saved unasked", async () => {
  const context = await ownerContext();
  const pat = await personContext(context, "pat", "manager");
  const { runnerId, secret } = await addRunner(pat, "Pat's box");
  await context.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "pat"));
  expect(await collectPairing(context.db, secret)).toEqual({
    status: "approved",
    runnerId,
    approver: { name: "pat", email: "pat@example.com" },
    workspace: "Main workspace",
    unasked: false,
  });
});

test("approval needs a manager of the workspace, checked again as it writes", async () => {
  const context = await ownerContext();
  const scope = { organizationId: context.organizationId, workspaceId: "sibling" };
  await context.db.insert(workspaces).values({ id: scope.workspaceId, organizationId: scope.organizationId });
  await context.db.insert(user).values({ id: "other", name: "Other", email: "other@example.com" });
  const { code } = await requestPairing(context.db, secretOf(1), MACHINE, null);
  await expect(approvePairing(context.db, "other", { code, name: "Other", enroll: false }, scope)).rejects.toMatchObject({ code: "NOT_FOUND" });
  const pat = await personContext(context, "pat", "member");
  await expect(call(router.runners.approvePairing, { code, name: "Mine" }, { context: pat })).rejects.toMatchObject({ code: "FORBIDDEN" });
  // A Read-only person pairs none, not even their own.
  const rita = await personContext(context, "rita", "reader");
  await expect(call(router.runners.approvePairing, { code, name: "Mine", access: "private" }, { context: rita })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await collectPairing(context.db, secretOf(1))).toEqual({ status: "pending" });
});

test("pairing and reconnect retain the selected workspace", async () => {
  const context = await ownerContext();
  const scope = { organizationId: context.organizationId, workspaceId: "sibling" };
  await context.db.insert(workspaces).values({ id: scope.workspaceId, organizationId: scope.organizationId });
  /** The owner's requests, in one workspace or the other. */
  const inWorkspace = (workspaceId: string) => ({
    ...context,
    headers: new Headers({ cookie: context.headers.get("cookie")!, [ORGANIZATION_HEADER]: scope.organizationId, [WORKSPACE_HEADER]: workspaceId }),
  });
  const sibling = inWorkspace("sibling");
  const { runnerId, token } = await pairRunner(sibling, "Selected");
  expect(await findRunnerByToken(context.db, token)).toMatchObject({ id: runnerId, workspaceId: "sibling" });
  await expect(call(router.runners.revoke, { runnerId }, { context: inWorkspace(context.workspaceId) })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await findRunnerByToken(context.db, token)).not.toBeNull();
  await context.db.insert(harnesses).values({ id: "attached", ownerId: context.ownerId, workspaceId: "sibling", name: "Codex", runnerId, kind: "codex" });
  await expect(call(router.runners.revoke, { runnerId }, { context: sibling })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await findRunnerByToken(context.db, token)).not.toBeNull();
  await context.db.delete(harnesses).where(eq(harnesses.id, "attached"));
  await call(router.runners.revoke, { runnerId }, { context: sibling });
  expect(
    (await context.db.select().from(audit))
      .filter((row) => row.details.runnerId === runnerId)
      .map((row) => row.action)
      .sort(),
  ).toEqual(["workspace.runnerRegistered", "workspace.runnerRevoked"]);
  expect(await findRunnerByToken(context.db, token)).toBeNull();
});

test("a manager's approval without a request context pairs into the scope given, under the name given", async () => {
  const context = await ownerContext();
  const scope = { organizationId: context.organizationId, workspaceId: "sibling" };
  await context.db.insert(workspaces).values({ id: scope.workspaceId, organizationId: scope.organizationId });
  const { runnerId, token } = await pairIn(context.db, context.ownerId, scope, "Build box");
  expect(await findRunnerByToken(context.db, token)).toMatchObject({ id: runnerId, workspaceId: "sibling" });
  const [row] = await context.db.select({ name: runners.name }).from(runners).where(eq(runners.id, runnerId));
  expect(row?.name).toBe("Build box");
});

test("collecting resolves the request's workspace under SYSTEM, then pairs in the runner's scope on the guarded db", { tags: ["pglite-only"] }, async () => {
  const context = await ownerContext();
  const { runnerId, secret } = await addRunner(context);
  const recorder = await recordScopes(context.db);
  const runnerScope = { organizationId: context.organizationId, workspaceId: context.workspaceId };
  // Shown, then accepted: each call reads under SYSTEM first, then works in the runner's scope only.
  for (const answer of [undefined, { runnerId, accept: true }]) {
    recorder.statements.length = 0;
    const collected = await inScope({ workspaceId: "ws_other" }, () => collectPairing(recorder.db, secret, answer));
    expect(collected).toMatchObject({ status: answer ? "paired" : "approved", runnerId });
    expect(recorder.statements[0]!.scope).toBe(SYSTEM);
    expect(recorder.statements.length).toBeGreaterThan(1);
    for (const { scope } of recorder.statements.slice(1)) expect(scope).toEqual(runnerScope);
  }
  // An unknown secret is refused from the SYSTEM read alone.
  recorder.statements.length = 0;
  await expect(collectPairing(recorder.db, secretOf(9))).rejects.toBeInstanceOf(PairingRefused);
  expect(recorder.statements.map((st) => st.scope)).toEqual([SYSTEM]);
});

test("list shows the workspace's runners only, and revoke hides them", async () => {
  const context = await ownerContext();
  const { runnerId } = await addRunner(context, "Workstation");
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await context.db.insert(runners).values({ id: "runner_other", workspaceId: "ws_other", ownerId: "user_other", name: "Eve's" });

  expect(await call(router.runners.list, undefined, { context })).toEqual([
    {
      id: runnerId,
      name: "Workstation",
      access: "workspace",
      mine: true,
      paused: false,
      status: "offline",
      kind: "unknown",
      sandboxImages: false,
      runnerUpdate: "unavailable",
      lastSeenAt: null,
      tools: [],
      clis: {},
      planLimits: {},
      planCaps: {},
      disk: null,
      draining: null,
      unheld: [],
    },
  ]);
  await expect(call(router.runners.revoke, { runnerId: "runner_other" }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await call(router.runners.revoke, { runnerId }, { context });
  expect(await call(router.runners.list, undefined, { context })).toEqual([]);
});

test("update renames the workspace's live runner only", async () => {
  const context = await ownerContext();
  const { runnerId } = await addRunner(context, "Workstation");
  await call(router.runners.update, { runnerId, name: " Laptop " }, { context });
  expect(await call(router.runners.list, undefined, { context })).toMatchObject([{ id: runnerId, name: "Laptop" }]);
  // The Audit says it was renamed, with its id alone: never a name.
  const renamed = await context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "workspace.runnerRenamed"));
  expect(renamed).toEqual([{ details: { runnerId } }]);
  // Saved with the same name: no rename to record.
  await call(router.runners.update, { runnerId, name: "Laptop " }, { context });
  expect(await context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "workspace.runnerRenamed"))).toHaveLength(1);
  await expect(call(router.runners.update, { runnerId, name: " " }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });

  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await context.db.insert(runners).values({ id: "runner_other", workspaceId: "ws_other", ownerId: "user_other", name: "Eve's" });
  await expect(call(router.runners.update, { runnerId: "runner_other", name: "Mine" }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  const [other] = await context.db.select().from(runners).where(eq(runners.id, "runner_other"));
  expect(other?.name).toBe("Eve's");

  await call(router.runners.revoke, { runnerId }, { context });
  await expect(call(router.runners.update, { runnerId, name: "Again" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a Private runner whose owner is made Read-only shows as paused, and again in use once the role comes back", async () => {
  const context = await ownerContext();
  const pat = await personContext(context, "pat", "member");
  const { runnerId } = await addRunner(context, "Pat's laptop");
  await context.db.update(runners).set({ access: "private", ownerId: "pat" }).where(eq(runners.id, runnerId));
  const role = (to: "reader" | "member") =>
    context.db
      .update(workspaceMembers)
      .set({ role: to })
      .where(and(eq(workspaceMembers.workspaceId, context.workspaceId), eq(workspaceMembers.userId, "pat")));
  expect(await call(router.runners.list, undefined, { context: pat })).toMatchObject([{ id: runnerId, mine: true, paused: false }]);
  await role("reader");
  // Whoever oversees still reads whose it is.
  expect(await call(router.runners.list, undefined, { context })).toMatchObject([{ id: runnerId, paused: true, owner: { name: "pat" } }]);
  await role("member");
  expect(await call(router.runners.list, undefined, { context })).toMatchObject([{ id: runnerId, paused: false }]);
});

test("revoke is refused while a harness uses the runner", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  await expect(call(router.runners.revoke, { runnerId }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await call(router.runners.list, undefined, { context })).toHaveLength(1);
  await call(router.harnesses.delete, { id: harness.id }, { context });
  await call(router.runners.revoke, { runnerId }, { context });
  expect(await call(router.runners.list, undefined, { context })).toEqual([]);
});

test("runners procedures require the owner's session", async () => {
  const context = { ...(await ownerContext()), headers: new Headers() };
  for (const procedure of [
    call(router.runners.approvePairing, { code: "ABCD-EFGH", name: "x" }, { context }),
    call(router.runners.list, undefined, { context }),
    call(router.runners.update, { runnerId: "runner_x", name: "x" }, { context }),
    call(router.runners.installUpdate, { runnerId: "runner_x" }, { context }),
    call(router.runners.revoke, { runnerId: "runner_x" }, { context }),
  ]) {
    await expect(procedure).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  }
});

test("a runner and its harness stay when the manager who registered them is deleted; the workspace's managers still revoke it", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "manager");
  const { runnerId, token } = await pairRunner(pat, "Pat's laptop");
  const harness = { id: "pats-codex" };
  await owner.db.insert(harnesses).values({ id: harness.id, ownerId: "pat", workspaceId: owner.workspaceId, name: "Codex", runnerId, kind: "codex" });
  await owner.db.delete(user).where(eq(user.id, "pat"));
  expect(await findRunnerByToken(owner.db, token)).toMatchObject({ id: runnerId, ownerId: null });
  expect(await owner.db.select({ ownerId: harnesses.ownerId }).from(harnesses).where(eq(harnesses.id, harness.id))).toEqual([{ ownerId: null }]);
  await owner.db.delete(harnesses).where(eq(harnesses.id, harness.id));
  await call(router.runners.revoke, { runnerId }, { context: owner });
  expect(await findRunnerByToken(owner.db, token)).toBeNull();
});

test("a member pairs their own Private runner: theirs to rename and revoke, seen by nobody else but whoever oversees, with their name", async () => {
  const context = await ownerContext();
  const pat = await personContext(context, "pat", "member");
  const sam = await personContext(context, "sam", "member");
  const shared = await addRunner(context, "Shared");
  const { code } = await requestPairing(context.db, secretOf(7), MACHINE, null);
  const { runnerId } = await call(router.runners.approvePairing, { code, name: "Pat's box", access: "private" }, { context: pat });
  expect(await context.db.select({ access: runners.access, ownerId: runners.ownerId }).from(runners).where(eq(runners.id, runnerId))).toEqual([
    { access: "private", ownerId: "pat" },
  ]);
  const registered = await context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "workspace.runnerRegistered"));
  expect(registered).toContainEqual({ details: { runnerId, access: "private" } });
  const listed = async (who: typeof pat) => (await call(router.runners.list, undefined, { context: who })).map(({ id, mine, owner }) => ({ id, mine, owner }));
  // Its owner sees it as theirs; another member never sees it, nor who registered the Workspace one.
  expect(await listed(pat)).toEqual([
    { id: shared.runnerId, mine: false, owner: undefined },
    { id: runnerId, mine: true, owner: undefined },
  ]);
  expect(await listed(sam)).toEqual([{ id: shared.runnerId, mine: false, owner: undefined }]);
  // Whoever oversees sees everyone's, with who registered one not theirs.
  expect(await listed(context)).toEqual([
    { id: shared.runnerId, mine: true, owner: undefined },
    { id: runnerId, mine: false, owner: { name: "pat" } },
  ]);
  // Its owner changes their own; nobody else without the permission, and another's Private one isn't there for them.
  await call(router.runners.update, { runnerId, name: "Renamed" }, { context: pat });
  await expect(call(router.runners.update, { runnerId: shared.runnerId, name: "Mine" }, { context: pat })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(call(router.runners.update, { runnerId, name: "Sam's" }, { context: sam })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.runners.revoke, { runnerId }, { context: sam })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await call(router.runners.revoke, { runnerId }, { context: pat });
  expect(await listed(pat)).toEqual([{ id: shared.runnerId, mine: false, owner: undefined }]);
});
