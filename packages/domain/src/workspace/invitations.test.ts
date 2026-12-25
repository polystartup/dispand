import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { closeDb, createDb } from "../db/client.ts";
import { account, audit, organizationMembers, organizations, runs, user, workspaceInvitations, workspaceMembers, workspaces } from "../db/schema.ts";
import type { InvitationEmail } from "../rpc/context.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, recordScopes, refusing } from "../runners/test-support.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { ORGANIZATION_HEADER } from "./authorize.ts";

/** A person with an account, signed in: the owner's context with their session. */
async function signedIn(context: Awaited<ReturnType<typeof ownerContext>>, id: string, name: string, email: string) {
  const password = `this is ${id}'s password`;
  const auth = await context.auth.$context;
  await context.db.insert(user).values({ id, name, email });
  await context.db
    .insert(account)
    .values({ id: `acct_${id}`, accountId: id, userId: id, providerId: "credential", password: await auth.password.hash(password) });
  const login = await context.auth.api.signInEmail({ body: { email, password }, returnHeaders: true });
  return {
    ...context,
    headers: new Headers({
      cookie: login.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
    }),
  };
}

async function fixture() {
  const context = await ownerContext();
  const { organizationId, workspaceId } = context;
  const pat = await signedIn(context, "pat", "Pat", "pat@example.test");
  const scope = { organizationId, workspaceId };
  const api = router.workspace;
  const issue = (where = scope) => call(api.invite, { ...where, email: "PAT@example.test", role: "member" }, { context });
  const accept = (token: string) => call(api.acceptInvitation, { token }, { context: pat });
  return { api, context, pat, scope, issue, accept };
}

test("only the intended signed-in account may see and accept the latest invitation once", async () => {
  const { api, context, pat, scope, issue, accept } = await fixture();
  const { db } = context;
  await db.update(organizations).set({ name: "Northwind" }).where(eq(organizations.id, scope.organizationId));
  await db.update(workspaces).set({ name: "Design" }).where(eq(workspaces.id, scope.workspaceId));
  await db.insert(organizations).values({ id: "other" });
  await db.insert(organizationMembers).values({ organizationId: "other", userId: "pat", role: "owner" });
  const old = await issue();
  const current = await issue();
  const missing = { code: "NOT_FOUND" };
  await expect(accept(old.token)).rejects.toMatchObject(missing);
  await expect(call(api.invitation, { token: current.token }, { context })).rejects.toMatchObject(missing);
  await expect(call(api.acceptInvitation, { token: current.token }, { context })).rejects.toMatchObject(missing);
  expect(await call(api.invitation, { token: current.token }, { context: pat })).toMatchObject({
    ...scope,
    organizationName: "Northwind",
    workspaceName: "Design",
    role: "member",
    inviterName: "Ada",
  });
  const pending = await call(api.invitations, scope, { context });
  expect(pending).toMatchObject([{ id: current.id, email: "pat@example.test", role: "member" }]);
  expect(JSON.stringify([pending, await db.select().from(workspaceInvitations)])).not.toContain(current.token);
  const results = await Promise.allSettled([accept(current.token), accept(current.token)]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(await db.select().from(organizationMembers).where(eq(organizationMembers.userId, "pat")).orderBy(organizationMembers.role)).toMatchObject([
    { role: "member" },
    { role: "owner" },
  ]);
  expect(await db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, "pat"))).toEqual([
    { workspaceId: scope.workspaceId, userId: "pat", role: "member" },
  ]);
  expect(await db.select({ actor: audit.actor }).from(audit).where(eq(audit.action, "workspace.invitationAccepted"))).toEqual([
    { actor: { type: "user", userId: "pat" } },
  ]);
  const pendingAtRemoval = await issue();
  await call(api.removePerson, { ...scope, userId: "pat" }, { context });
  await expect(accept(pendingAtRemoval.token)).rejects.toMatchObject(missing);
  await expect(accept(current.token)).rejects.toMatchObject(missing);
});

test("inviting and revoking require current authority in the named workspace", async () => {
  const { api, context, scope, issue, accept } = await fixture();
  const { db, ownerId } = context;
  const missing = { code: "NOT_FOUND" };
  await db.insert(workspaces).values({ id: "sibling", organizationId: scope.organizationId });
  await db.update(organizationMembers).set({ role: "member" }).where(eq(organizationMembers.userId, ownerId));
  await db.insert(workspaceMembers).values({ workspaceId: scope.workspaceId, userId: ownerId, role: "manager" });
  await expect(issue({ ...scope, workspaceId: "sibling" })).rejects.toMatchObject(missing);
  await expect(issue({ ...scope, organizationId: "foreign" })).rejects.toMatchObject(missing);
  const first = await issue();
  await expect(call(api.revokeInvitation, { ...scope, workspaceId: "sibling", id: first.id }, { context })).rejects.toMatchObject(missing);
  await call(api.revokeInvitation, { ...scope, id: first.id }, { context });
  await expect(accept(first.token)).rejects.toMatchObject(missing);
  const second = await issue();
  await db
    .update(workspaceInvitations)
    .set({ expiresAt: new Date(0) })
    .where(eq(workspaceInvitations.id, second.id));
  await expect(accept(second.token)).rejects.toMatchObject(missing);
  await db.insert(runs).values({ id: "run", workspaceId: context.workspaceId, ownerId: ownerId, source: "agent", version: 0, status: "running" });
  const job = { ...context, job: { ownerId, workspaceId: context.workspaceId, agentId: "agent", runId: "run" } };
  await expect(call(api.invite, { ...scope, email: "pat@example.test", role: "member" }, { context: job })).rejects.toMatchObject({ code: "FORBIDDEN" });
  const last = await issue();
  await db.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, scope.workspaceId), eq(workspaceMembers.userId, ownerId)));
  await expect(accept(last.token)).rejects.toMatchObject(missing);
  expect(await db.select().from(workspaceMembers)).toEqual([]);
});

test("the installation owner can onboard a new identity by trusted handoff without taking over an existing account", async () => {
  const { api, context, scope } = await fixture();
  const email = "new@example.test";
  const password = "the invited user's new password";
  const { token } = await call(api.invite, { ...scope, email, role: "manager" }, { context });
  const anonymous = { ...context, headers: new Headers() };
  const register = (value: string, targetEmail = email) =>
    call(api.registerInvitation, { token: value, name: "New", email: targetEmail, password }, { context: anonymous });
  const preview = (token: string, email: string) => call(api.registrationPreview, { token, email }, { context: anonymous });
  await expect(preview(token, "different@example.test")).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(preview(token, email)).resolves.toMatchObject({
    ...scope,
    organizationName: "My organization",
    workspaceName: "Main workspace",
    inviterName: "Ada",
    role: "manager",
  });
  await expect(register(token, "different@example.test")).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(register(token)).resolves.toEqual({ ...scope, workspaces: [{ workspaceId: scope.workspaceId, role: "manager" }], deleted: [] });
  await expect(register(token)).rejects.toMatchObject({ code: "NOT_FOUND" });
  const login = await context.auth.api.signInEmail({ body: { email, password } });
  expect(login.user.email).toBe(email);
  expect(await context.db.select().from(workspaceMembers).where(eq(workspaceMembers.userId, login.user.id))).toEqual([
    { workspaceId: scope.workspaceId, userId: login.user.id, role: "manager" },
  ]);
  const existing = await call(api.invite, { ...scope, email: "pat@example.test", role: "member" }, { context });
  await expect(preview(existing.token, "pat@example.test")).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(register(existing.token, "pat@example.test")).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await context.db.select().from(workspaceInvitations).where(eq(workspaceInvitations.id, existing.id))).toHaveLength(1);
  const other = await call(api.invite, { ...scope, email: "other@example.test", role: "member" }, { context });
  // A server whose people come from another flow enrolls nobody through an invitation.
  const elsewhere = { ...anonymous, setup: false };
  await expect(call(api.registrationPreview, { token: other.token, email: "other@example.test" }, { context: elsewhere })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(
    call(api.registerInvitation, { token: other.token, name: "New", email: "other@example.test", password }, { context: elsewhere }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  // An organization owner no longer: their invitation enrolls nobody, checked when it is used.
  await context.db.update(organizationMembers).set({ role: "member" }).where(eq(organizationMembers.userId, context.ownerId));
  await context.db.insert(workspaceMembers).values({ workspaceId: scope.workspaceId, userId: context.ownerId, role: "manager" });
  await expect(preview(other.token, "other@example.test")).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(register(other.token, "other@example.test")).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("the registration preview refuses an email whose account is on a separate authDb only", async () => {
  const { api, context, scope } = await fixture();
  const email = "elsewhere@example.test";
  const { token } = await call(api.invite, { ...scope, email, role: "member" }, { context });
  // A database adapter may serve identities on their own handle, and db may see only the workspace's people.
  const authDb = await createDb("pglite://memory");
  onTestFinished(() => closeDb(authDb));
  await authDb.insert(user).values({ id: "elsewhere", name: "Elsewhere", email });
  const preview = (handle: typeof authDb) =>
    call(api.registrationPreview, { token, email }, { context: { ...context, authDb: handle, headers: new Headers() } });
  await expect(preview(context.db)).resolves.toMatchObject(scope);
  await expect(preview(authDb)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test(
  "an invitation token resolves its workspace under SYSTEM, then is read and accepted in that workspace, on the guarded db",
  { tags: ["pglite-only"] },
  async () => {
    const { api, context, pat, scope, issue } = await fixture();
    const { token } = await issue();
    const recorder = await recordScopes(context.db);
    const guarded = { ...pat, db: recorder.db, authDb: recorder.db };
    const from = <T>(work: () => Promise<T>) => inScope({ workspaceId: "ws_other" }, work);
    await from(() => call(api.invitation, { token }, { context: guarded }));
    await from(() => call(api.acceptInvitation, { token }, { context: guarded }));
    const patScope = { userId: "pat", ...scope };
    // Each call: the token's workspace under SYSTEM, then every statement in the person's scope there.
    const systemAt = recorder.statements.flatMap((st, i) => (st.scope === SYSTEM ? [i] : []));
    expect(systemAt).toHaveLength(2);
    for (const [i, { scope: seen }] of recorder.statements.entries()) if (!systemAt.includes(i)) expect(seen).toEqual(patScope);
    recorder.statements.length = 0;
    await expect(from(() => call(api.acceptInvitation, { token }, { context: guarded }))).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(recorder.statements.map((st) => st.scope)).toEqual([SYSTEM]);
  },
);

test(
  "a registration by invitation runs in the invitation's workspace, as the new person once known, on the guarded db",
  { tags: ["pglite-only"] },
  async () => {
    const { api, context, scope } = await fixture();
    const email = "new@example.test";
    const { token } = await call(api.invite, { ...scope, email, role: "member" }, { context });
    const recorder = await recordScopes(context.db);
    const anonymous = { ...context, db: recorder.db, authDb: recorder.db, headers: new Headers() };
    const from = <T>(work: () => Promise<T>) => inScope({ workspaceId: "ws_other" }, work);
    await from(() => call(api.registrationPreview, { token, email }, { context: anonymous }));
    expect(
      await from(() => call(api.registerInvitation, { token, email, name: "New", password: "the new person's password" }, { context: anonymous })),
    ).toEqual({ ...scope, workspaces: [{ workspaceId: scope.workspaceId, role: "member" }], deleted: [] });
    const seen = recorder.statements.map((st) => st.scope);
    expect(seen.filter((s) => s === SYSTEM)).toHaveLength(2);
    for (const s of seen) if (s !== SYSTEM) expect(s).toMatchObject(scope);
    const [created] = await context.db.select({ id: user.id }).from(user).where(eq(user.email, email));
    expect(seen.at(-1)).toEqual({ userId: created!.id, ...scope });
  },
);

/** The fixture with two more workspaces, Finance and Ops, its owner's calls naming the organization, and an invitation to several. */
async function several() {
  const f = await fixture();
  const { db } = f.context;
  const { organizationId, workspaceId } = f.scope;
  await db.update(workspaces).set({ name: "Design" }).where(eq(workspaces.id, workspaceId));
  await db.insert(workspaces).values([
    { id: "finance", organizationId, name: "Finance" },
    { id: "ops", organizationId, name: "Ops" },
  ]);
  const named = <C extends { headers: Headers }>(context: C) => ({
    ...context,
    headers: new Headers([...context.headers, [ORGANIZATION_HEADER, organizationId]]),
  });
  const owner = named(f.context);
  const inviteTo = (picked: { workspaceId: string; role: "manager" | "member" }[], email = "PAT@example.test") =>
    call(router.organization.invite, { email, workspaces: picked }, { context: owner });
  const preview = (token: string) => call(f.api.invitation, { token }, { context: f.pat });
  const rolesOf = async (userId: string) =>
    (
      await db
        .select({ workspaceId: workspaceMembers.workspaceId, role: workspaceMembers.role })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.userId, userId))
    ).sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
  return { ...f, owner, patInOrganization: named(f.pat), inviteTo, preview, rolesOf };
}

test("an owner invites a person to several workspaces with a role for each; accepting assigns them all at once and keeps a role already held", async () => {
  const { api, context, scope, patInOrganization, inviteTo, preview, accept, rolesOf } = await several();
  const { db } = context;
  // Pat already manages Finance: the invitation's member role there doesn't replace it.
  await db.insert(organizationMembers).values({ organizationId: scope.organizationId, userId: "pat", role: "member" });
  await db.insert(workspaceMembers).values({ workspaceId: "finance", userId: "pat", role: "manager" });
  const issued = await inviteTo([
    { workspaceId: "finance", role: "member" },
    { workspaceId: scope.workspaceId, role: "manager" },
  ]);
  expect(issued.invitations.map((i) => i.workspaceId).sort()).toEqual(["finance", scope.workspaceId].sort());
  expect(JSON.stringify(await db.select().from(workspaceInvitations))).not.toContain(issued.token);
  // Each workspace lists its own part, and a manager there revokes only that one.
  expect(await call(api.invitations, scope, { context })).toMatchObject([{ email: "pat@example.test", role: "manager" }]);
  expect(await call(api.invitations, { ...scope, workspaceId: "ops" }, { context })).toEqual([]);
  const auditedIn = async (action: "workspace.invited" | "workspace.invitationAccepted") =>
    (await db.select({ workspaceId: audit.workspaceId }).from(audit).where(eq(audit.action, action))).map((r) => r.workspaceId).sort();
  expect(await auditedIn("workspace.invited")).toEqual(["finance", scope.workspaceId].sort());
  expect(await preview(issued.token)).toEqual({
    organizationId: scope.organizationId,
    organizationName: "My organization",
    inviterName: "Ada",
    expiresAt: expect.any(Date),
    // The first by name, as when an invitation named one workspace.
    workspaceId: scope.workspaceId,
    workspaceName: "Design",
    role: "manager",
    workspaces: [
      { workspaceId: scope.workspaceId, workspaceName: "Design", role: "manager", currentRole: null },
      { workspaceId: "finance", workspaceName: "Finance", role: "member", currentRole: "manager" },
    ],
    deleted: [],
  });
  // Another signed-in account sees nothing of it.
  await expect(call(api.invitation, { token: issued.token }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const results = await Promise.allSettled([accept(issued.token), accept(issued.token)]);
  const fulfilled = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  expect(fulfilled).toHaveLength(1);
  expect(fulfilled[0]).toMatchObject({ organizationId: scope.organizationId, deleted: [] });
  expect(fulfilled[0]!.workspaces.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId))).toEqual(
    [
      { workspaceId: "finance", role: "member" },
      { workspaceId: scope.workspaceId, role: "manager" },
    ].sort((a, b) => a.workspaceId.localeCompare(b.workspaceId)),
  );
  expect(await rolesOf("pat")).toEqual(
    [
      { workspaceId: "finance", role: "manager" },
      { workspaceId: scope.workspaceId, role: "manager" },
    ].sort((a, b) => a.workspaceId.localeCompare(b.workspaceId)),
  );
  expect(await db.select().from(organizationMembers).where(eq(organizationMembers.userId, "pat"))).toHaveLength(1);
  expect(await auditedIn("workspace.invitationAccepted")).toEqual(["finance", scope.workspaceId].sort());
  expect(await db.select().from(workspaceInvitations)).toEqual([]);
  await expect(accept(issued.token)).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Only the owner invites to several workspaces, and only to the organization's own.
  await expect(
    call(router.organization.invite, { email: "sam@example.test", workspaces: [{ workspaceId: "ops", role: "member" }] }, { context: patInOrganization }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await db.insert(organizations).values({ id: "foreign-org" });
  await db.insert(workspaces).values({ id: "foreign", organizationId: "foreign-org" });
  await expect(
    inviteTo([
      { workspaceId: "ops", role: "member" },
      { workspaceId: "foreign", role: "member" },
    ]),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    inviteTo([
      { workspaceId: "ops", role: "member" },
      { workspaceId: "ops", role: "manager" },
    ]),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await db.select().from(workspaceInvitations)).toEqual([]);
});

test("a workspace deleted after the invitation is skipped and named; revoked or reissued alone, one leaves the invitation unnamed", async () => {
  const { api, context, scope, inviteTo, preview, accept, rolesOf } = await several();
  const { db } = context;
  const all = [
    { workspaceId: scope.workspaceId, role: "member" as const },
    { workspaceId: "finance", role: "manager" as const },
    { workspaceId: "ops", role: "member" as const },
  ];
  const { token, invitations: rows } = await inviteTo(all);
  await call(api.revokeInvitation, { ...scope, workspaceId: "ops", id: rows.find((r) => r.workspaceId === "ops")!.id }, { context });
  // Reissued alone, Design leaves this invitation for its own: it isn't named as deleted, here or there.
  const alone = await call(api.invite, { ...scope, email: "pat@example.test", role: "member" }, { context });
  await db.delete(workspaces).where(eq(workspaces.id, "finance"));
  await expect(preview(token)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await preview(alone.token)).toMatchObject({ workspaces: [{ workspaceId: scope.workspaceId }], deleted: [] });

  const again = await inviteTo([all[0]!, all[2]!]);
  await db.delete(workspaces).where(eq(workspaces.id, "ops"));
  expect(await preview(again.token)).toMatchObject({
    workspaces: [{ workspaceId: scope.workspaceId, workspaceName: "Design", role: "member", currentRole: null }],
    deleted: [{ workspaceId: "ops", workspaceName: "Ops", role: "member" }],
  });
  await expect(accept(again.token)).resolves.toEqual({
    ...scope,
    workspaces: [{ workspaceId: scope.workspaceId, role: "member" }],
    deleted: [{ workspaceId: "ops", workspaceName: "Ops", role: "member" }],
  });
  expect(await rolesOf("pat")).toEqual([{ workspaceId: scope.workspaceId, role: "member" }]);
});

test("an invitation to several workspaces stands only while its inviter owns the organization, and a new account joins them all", async () => {
  const { api, context, scope, inviteTo, preview, accept, rolesOf } = await several();
  const { db, ownerId } = context;
  const picked = [
    { workspaceId: scope.workspaceId, role: "member" as const },
    { workspaceId: "finance", role: "manager" as const },
  ];
  const anonymous = { ...context, headers: new Headers() };
  const email = "new@example.test";
  const forNew = await inviteTo(picked, email);
  expect(await call(api.registrationPreview, { token: forNew.token, email }, { context: anonymous })).toMatchObject({
    workspaces: [
      { workspaceId: scope.workspaceId, role: "member", currentRole: null },
      { workspaceId: "finance", role: "manager", currentRole: null },
    ],
    deleted: [],
  });
  const joined = await call(api.registerInvitation, { token: forNew.token, email, name: "New", password: "the new person's password" }, { context: anonymous });
  const [created] = await db.select({ id: user.id }).from(user).where(eq(user.email, email));
  expect(joined).toMatchObject({ organizationId: scope.organizationId, deleted: [] });
  expect(await rolesOf(created!.id)).toEqual(
    [
      { workspaceId: "finance", role: "manager" },
      { workspaceId: scope.workspaceId, role: "member" },
    ].sort((a, b) => a.workspaceId.localeCompare(b.workspaceId)),
  );
  // The owner hands the organization over (and still manages both workspaces): their invitation to several no longer
  // stands, even once Design is all that is left of it, nor says anything of an organization the install refuses.
  const { token } = await inviteTo(picked);
  const pruned = await inviteTo(picked, "sam@example.test");
  await call(api.revokeInvitation, { ...scope, workspaceId: "finance", id: pruned.invitations.find((r) => r.workspaceId === "finance")!.id }, { context });
  const later = await inviteTo(picked, "later@example.test");
  await db.update(organizationMembers).set({ role: "member" }).where(eq(organizationMembers.userId, ownerId));
  await db.insert(workspaceMembers).values([
    { workspaceId: scope.workspaceId, userId: ownerId, role: "manager" },
    { workspaceId: "finance", userId: ownerId, role: "manager" },
  ]);
  const sam = await signedIn(context, "sam", "Sam", "sam@example.test");
  const lift = refusing(db, scope.organizationId, { key: "organization.refused", link: "/billing" });
  await expect(preview(token)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(api.invitation, { token: pruned.token }, { context: sam })).rejects.toMatchObject({ code: "NOT_FOUND" });
  lift();
  await expect(preview(token)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(accept(token)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await rolesOf("pat")).toEqual([]);
  // Sam's, down to Design alone, still needs the organization's owner.
  await expect(call(api.invitation, { token: pruned.token }, { context: sam })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(api.acceptInvitation, { token: pruned.token }, { context: sam })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await rolesOf("sam")).toEqual([]);
  await expect(
    call(
      api.registerInvitation,
      { token: later.token, email: "later@example.test", name: "Later", password: "the later person's password" },
      { context: anonymous },
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await db.select({ id: user.id }).from(user).where(eq(user.email, "later@example.test"))).toEqual([]);
  // Nothing was claimed: the three invitations are still there.
  expect(await db.select().from(workspaceInvitations)).toHaveLength(5);
});

test(
  "an invitation to several workspaces is made in the organization's scope, read in each workspace's, and accepted in the organization's",
  { tags: ["pglite-only"] },
  async () => {
    const { context, pat, scope, owner } = await several();
    const recorder = await recordScopes(context.db);
    const picked = [
      { workspaceId: scope.workspaceId, role: "member" as const },
      { workspaceId: "finance", role: "manager" as const },
      { workspaceId: "ops", role: "member" as const },
    ];
    const { token } = await call(router.organization.invite, { email: "pat@example.test", workspaces: picked }, { context: { ...owner, db: recorder.db } });
    // Past `orgOwner`'s check under the owner alone, every statement in the organization's scope.
    const ownerScope = { userId: context.ownerId, organizationId: scope.organizationId };
    const made = recorder.statements.slice(recorder.statements.findIndex((s) => (s.scope as { organizationId?: string }).organizationId));
    expect(made.length).toBeGreaterThan(3);
    for (const s of made) expect(s.scope).toEqual(ownerScope);
    // Ops is gone by the time Pat answers: named, through a SYSTEM read of ids alone.
    await context.db.delete(workspaces).where(eq(workspaces.id, "ops"));
    recorder.statements.length = 0;
    const guarded = { ...pat, db: recorder.db, authDb: recorder.db };
    const from = <T>(work: () => Promise<T>) => inScope({ workspaceId: "ws_other" }, work);
    await from(() => call(router.workspace.invitation, { token }, { context: guarded }));
    const patIn = (workspaceId: string) => ({ userId: "pat", organizationId: scope.organizationId, workspaceId });
    const read = recorder.statements.map((s) => s.scope);
    expect(read[0]).toBe(SYSTEM);
    expect(read.at(-1)).toBe(SYSTEM);
    expect(read.slice(1, -1).filter((s) => s === SYSTEM)).toEqual([]);
    expect(new Set(read.slice(1, -1).map((s) => JSON.stringify(s)))).toEqual(
      new Set([JSON.stringify(patIn(scope.workspaceId)), JSON.stringify(patIn("finance"))]),
    );
    // The invitation as issued, read in one of its workspaces, and the deleted ones under SYSTEM, before anything is written;
    // then the transaction in the organization's scope, where nothing reads `workspaces` (a recipient sees none there yet).
    recorder.statements.length = 0;
    await from(() => call(router.workspace.acceptInvitation, { token }, { context: guarded }));
    // The statements that read or write: node-postgres also logs a transaction's `begin`, `commit` and savepoints.
    // Neither do the locks of the holds it takes first (`shareHolds`).
    const accepting = recorder.statements.filter((s) => !/^(begin|commit|rollback|savepoint|release)\b|pg_advisory_xact_lock_shared/i.test(s.sql));
    const claim = accepting.findIndex((s) => s.sql.startsWith('delete from "workspace_invitations"'));
    expect(accepting.slice(0, claim).map((s) => (s.scope === SYSTEM ? "SYSTEM" : "workspace"))).toEqual(["SYSTEM", "workspace", "SYSTEM"]);
    expect([patIn(scope.workspaceId), patIn("finance")]).toContainEqual(accepting[1]!.scope);
    expect(accepting.length).toBeGreaterThan(claim + 3);
    for (const s of accepting.slice(claim)) {
      expect(s.scope).toEqual({ userId: "pat", organizationId: scope.organizationId });
      expect(s.sql).not.toMatch(/"workspaces"/);
    }
  },
);

/** What the install's `inviteEmail` was given, and whether the invitation was committed by then (read outside its transaction). */
function mailing(db: Awaited<ReturnType<typeof ownerContext>>["db"], answer: () => "sent" | "limited" | "failed" = () => "sent") {
  const mails: (InvitationEmail & { committed: number })[] = [];
  const inviteEmail = async (mail: InvitationEmail) => {
    mails.push({ ...mail, committed: (await db.select().from(workspaceInvitations)).length });
    return answer();
  };
  return { mails, inviteEmail };
}

const invitedDetails = async (db: Awaited<ReturnType<typeof ownerContext>>["db"]) =>
  (await db.select({ details: audit.details }).from(audit).where(eq(audit.action, "workspace.invited")).orderBy(audit.id)).map((r) => r.details);

test("an install that sends mail is given the invitation once made, at each issue, and its Audit row says nothing of the e-mail", async () => {
  const { api, context, pat, scope } = await fixture();
  const { db, ownerId } = context;
  await db.update(user).set({ language: "fr" }).where(eq(user.id, ownerId));
  const { mails, inviteEmail } = mailing(db);
  const issue = () => call(api.invite, { ...scope, email: "PAT@example.test", role: "manager" }, { context: { ...context, inviteEmail } });
  const first = await issue();
  expect(first.emailed).toBe("sent");
  expect(mails).toEqual([
    {
      email: "pat@example.test",
      organizationName: "My organization",
      workspaces: [{ workspaceName: "Main workspace", role: "manager" }],
      inviter: { id: ownerId, name: "Ada", language: "fr" },
      link: `https://dispand.test/invitation#${first.token}`,
      expiresAt: first.expiresAt,
      committed: 1,
    },
  ]);
  const second = await issue();
  expect(mails.map((m) => m.link)).toEqual([first, second].map((i) => `https://dispand.test/invitation#${i.token}`));
  expect(await invitedDetails(db)).toEqual([{}, {}]);
  await expect(call(api.acceptInvitation, { token: second.token }, { context: pat })).resolves.toMatchObject(scope);
});

test("an invitation stays as made when its e-mail throws, fails or is over the limit; an install that sends none says off", async () => {
  const { api, context, scope, issue, accept } = await fixture();
  const answers = [
    ["failed", () => Promise.reject(new Error("no route to pat@example.test"))],
    ["failed", async () => "failed" as const],
    ["limited", async () => "limited" as const],
  ] as const;
  expect(await call(api.invitationEmail, undefined, { context })).toEqual({ offered: false });
  for (const [emailed, inviteEmail] of answers) {
    expect(await call(api.invitationEmail, undefined, { context: { ...context, inviteEmail } })).toEqual({ offered: true });
    const made = await call(api.invite, { ...scope, email: "pat@example.test", role: "member" }, { context: { ...context, inviteEmail } });
    expect(made.emailed).toBe(emailed);
    expect(await call(api.invitations, scope, { context })).toMatchObject([{ id: made.id }]);
  }
  const off = await issue();
  expect(off.emailed).toBe("off");
  expect(await invitedDetails(context.db)).toEqual([{}, {}, {}, {}]);
  await expect(accept(off.token)).resolves.toMatchObject(scope);
});

test("no e-mail goes for an invitation whose transaction fails", async () => {
  const { api, context, scope } = await fixture();
  const { mails, inviteEmail } = mailing(context.db);
  // Every statement passes; the commit itself fails.
  await context.db.execute(sql`create function no_commit() returns trigger language plpgsql as $$ begin raise exception 'power cut'; end $$`);
  await context.db.execute(
    sql`create constraint trigger no_commit after insert on audit deferrable initially deferred for each row execute function no_commit()`,
  );
  onTestFinished(async () => void (await context.db.execute(sql`drop function no_commit() cascade`)));
  await expect(call(api.invite, { ...scope, email: "pat@example.test", role: "member" }, { context: { ...context, inviteEmail } })).rejects.toThrow();
  expect(mails).toEqual([]);
  expect(await context.db.select().from(workspaceInvitations)).toEqual([]);
});

test("an invitation to several workspaces sends one e-mail naming each with its role", async () => {
  const { context, scope, owner } = await several();
  const { mails, inviteEmail } = mailing(context.db);
  const picked = [
    { workspaceId: "finance", role: "member" as const },
    { workspaceId: scope.workspaceId, role: "manager" as const },
  ];
  const made = await call(router.organization.invite, { email: "PAT@example.test", workspaces: picked }, { context: { ...owner, inviteEmail } });
  expect(made.emailed).toBe("sent");
  expect(mails).toEqual([
    {
      email: "pat@example.test",
      organizationName: "My organization",
      workspaces: [
        { workspaceName: "Finance", role: "member" },
        { workspaceName: "Design", role: "manager" },
      ],
      inviter: { id: context.ownerId, name: "Ada", language: null },
      link: `https://dispand.test/invitation#${made.token}`,
      expiresAt: made.expiresAt,
      committed: 2,
    },
  ]);
  expect(await invitedDetails(context.db)).toEqual([{}, {}]);
  expect(await call(router.organization.invite, { email: "PAT@example.test", workspaces: picked }, { context: owner })).toMatchObject({ emailed: "off" });
});
