import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { audit, user, workspaceInvitations } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { buildPage } from "./build.ts";

// A page with manager rights invites the people its approved version names, as the manager who has it open, on their click.

test("a page invites only the addresses it names, each once while it waits, never seeing its link, only for a manager, on a click", async () => {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  const [pat, mia_] = [await personContext(owner, "pat", "member"), await personContext(owner, "mia", "manager")];
  const sent: string[] = [];
  const mia = { ...mia_, inviteEmail: vi.fn(async (invitation: { email: string }) => (sent.push(invitation.email), "sent" as const)) };
  const [patEmail] = await owner.db.select({ email: user.email }).from(user).where(eq(user.id, "pat"));
  const people = [
    { email: "ana@example.com", role: "member" as const },
    { email: "bo@example.com", role: "reader" as const },
    { email: patEmail!.email.toLowerCase(), role: "member" as const },
  ];
  const { id } = await owner.db.transaction((tx) =>
    buildPage(tx, {
      workspaceId: owner.workspaceId,
      title: "Invite",
      code: "<p>Invite</p>",
      powers: { invitePeople: { people } },
      agentId: agent.id,
      approvedBy: owner.ownerId,
    }),
  );
  // Its history shows the addresses to a manager only, as People lists invitations; a member sees the roles.
  const historyOf = async (context: object) =>
    JSON.stringify((await call(router.pages.versions, { id }, { context: context as never })).versions[0]!.page.input);
  expect(await historyOf(mia)).toContain("ana@example.com");
  expect(await historyOf(pat)).not.toContain("@");
  const use = (name: string, input: Record<string, unknown>, context: object = mia, clicked = true) =>
    call(router.pages.use, { id, version: 1, call: name, input, ...(clicked ? { clicked: true as const } : {}) }, { context: context as never });
  const status = () => use("invitations_status", {}, mia, false);
  const waiting = () =>
    owner.db
      .select({ role: workspaceInvitations.role, tokenHash: workspaceInvitations.tokenHash })
      .from(workspaceInvitations)
      .where(and(eq(workspaceInvitations.workspaceId, owner.workspaceId), eq(workspaceInvitations.email, "ana@example.com")));

  expect(await status()).toEqual([
    { email: "ana@example.com", role: "member", status: "none" },
    { email: "bo@example.com", role: "reader", status: "none" },
    { email: people[2]!.email, role: "member", status: "member" },
  ]);
  await expect(use("people_invite", { email: "ana@example.com" }, pat)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.managersOnly" } });
  await expect(use("people_invite", { email: "ana@example.com" }, mia, false)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.needsClick" } });
  // An address the card didn't name is no page's to invite.
  await expect(use("people_invite", { email: "zed@example.com" })).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "pages.notAllowed" } });

  // As named, with the role the card gave, and never its link.
  expect(await use("people_invite", { email: " Ana@Example.com" })).toEqual({ emailed: "sent" });
  expect(sent).toEqual(["ana@example.com"]);
  const [first] = await waiting();
  expect(first).toMatchObject({ role: "member" });
  expect(await status()).toMatchObject([{ email: "ana@example.com", status: "invited" }, { status: "none" }, { status: "member" }]);

  // Only a new invitation goes out: while one waits, the same link stays and nothing is sent again.
  await expect(use("people_invite", { email: "ana@example.com" })).rejects.toMatchObject({ code: "CONFLICT", data: { key: "pages.alreadyInvited" } });
  expect(sent).toEqual(["ana@example.com"]);
  expect(await waiting()).toEqual([first]);

  // Expired, it waits no more: nothing to revoke, as People lists none.
  await owner.db
    .update(workspaceInvitations)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(and(eq(workspaceInvitations.workspaceId, owner.workspaceId), eq(workspaceInvitations.email, "ana@example.com")));
  await expect(use("invitations_revoke", { email: "ana@example.com" })).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "pages.notInvited" } });
  await owner.db
    .update(workspaceInvitations)
    .set({ expiresAt: new Date(Date.now() + 86_400_000) })
    .where(and(eq(workspaceInvitations.workspaceId, owner.workspaceId), eq(workspaceInvitations.email, "ana@example.com")));
  await use("invitations_revoke", { email: "ana@example.com" });
  expect(await waiting()).toEqual([]);
  await expect(use("invitations_revoke", { email: "ana@example.com" })).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "pages.notInvited" } });
  // Revoked, a new one may go.
  await use("people_invite", { email: "ana@example.com" });
  expect(sent).toEqual(["ana@example.com", "ana@example.com"]);

  const used = await owner.db
    .select({ actor: audit.actor, details: audit.details })
    .from(audit)
    .where(and(eq(audit.resourceId, id), eq(audit.action, "page.used"), eq(audit.result, "ok")))
    .orderBy(audit.at);
  expect(used).toMatchObject([
    { actor: { type: "user", userId: "mia" }, details: { tool: "people_invite" } },
    { details: { tool: "invitations_revoke" } },
    { details: { tool: "people_invite" } },
  ]);
  // The page's rows never hold an address.
  expect(JSON.stringify(used)).not.toContain("@");
});

test("a page's invitation is never the owner's handoff: it enrolls no new account, even opened by the owner, until reissued from People", async () => {
  const owner_ = await ownerContext();
  const { runnerId } = await runnerWithClis(owner_);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner_ });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context: owner_ });
  const links: string[] = [];
  const owner = { ...owner_, inviteEmail: vi.fn(async (invitation: { link: string }) => (links.push(invitation.link), "sent" as const)) };
  const email = "new@example.test";
  const { id } = await owner.db.transaction((tx) =>
    buildPage(tx, {
      workspaceId: owner.workspaceId,
      title: "Invite",
      code: "<p>Invite</p>",
      powers: { invitePeople: { people: [{ email, role: "member" }] } },
      agentId: agent.id,
      approvedBy: owner.ownerId,
    }),
  );
  await call(router.pages.use, { id, version: 1, call: "people_invite", input: { email }, clicked: true }, { context: owner as never });
  const anonymous = { ...owner_, headers: new Headers() };
  const tokenOf = (link: string) => new URL(link).hash.slice(1);
  await expect(call(router.workspace.registrationPreview, { token: tokenOf(links[0]!), email }, { context: anonymous })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  const handedOver = async (link: string) =>
    expect(await call(router.workspace.registrationPreview, { token: tokenOf(link), email }, { context: anonymous })).toMatchObject({
      workspaces: [{ workspaceId: owner.workspaceId, role: "member" }],
    });
  // Reissued by the owner in People, for the organization's workspaces, it is their own handoff again.
  const inOrganization = { ...owner, headers: new Headers({ cookie: owner.headers.get("cookie")!, "dispand-organization": owner.organizationId }) };
  await call(router.organization.invite, { email, workspaces: [{ workspaceId: owner.workspaceId, role: "member" }] }, { context: inOrganization });
  await handedOver(links[1]!);
  // And reissued for this workspace alone.
  await call(router.pages.use, { id, version: 1, call: "invitations_revoke", input: { email }, clicked: true }, { context: owner as never });
  await call(router.pages.use, { id, version: 1, call: "people_invite", input: { email }, clicked: true }, { context: owner as never });
  await expect(call(router.workspace.registrationPreview, { token: tokenOf(links[2]!), email }, { context: anonymous })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await call(router.workspace.invite, { organizationId: owner.organizationId, workspaceId: owner.workspaceId, email, role: "member" }, { context: owner });
  await handedOver(links[3]!);
});
