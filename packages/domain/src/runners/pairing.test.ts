import { createHash } from "node:crypto";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import { audit, harnesses, organizations, runners, user, workspaces } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { createRunner, findRunnerByToken, pair, PairingRefused } from "./pairing.ts";
import { runnerWithClis, ownerContext, personContext, recordScopes } from "./test-support.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";
import { inScope, SYSTEM } from "../db/scope.ts";

afterEach(() => {
  vi.useRealTimers();
});

test("runners.create › returns the pair command for this server, and the runner image of its commit", async () => {
  const context = await ownerContext();
  const created = await call(router.runners.create, { name: "Workstation" }, { context: { ...context, commit: "0123456789abcdef0123456789abcdef01234567" } });
  expect(created.image).toBe("ghcr.io/polystartup/dispand-runner:sha-0123456");
  // The setup files of the same commit: neither moves with main.
  expect(created.ref).toBe("0123456789abcdef0123456789abcdef01234567");
  expect(created.pairCommand).toContain("--server https://dispand.test ");
});

test("runners.setup › gives a manager the same setup before any runner exists, and creates none", async () => {
  const context = { ...(await ownerContext()), commit: "0123456789abcdef0123456789abcdef01234567" };
  const { runnerId, pairingCode, ...created } = await call(router.runners.create, { name: "Workstation" }, { context });
  expect(await call(router.runners.setup, undefined, { context })).toEqual(created);
  expect((await context.db.select({ id: runners.id }).from(runners)).map((r) => r.id)).toEqual([runnerId]);
  expect(pairingCode).toMatch(/^[A-Z0-9]{8}$/);
});

test("pairing code works once", async () => {
  const context = await ownerContext();
  const created = await call(router.runners.create, { name: "Workstation" }, { context });
  expect(created.pairingCode).toMatch(/^[A-Z0-9]{8}$/);
  // The command that pairs the container runner with this server: it asks for the code, never on its command line.
  expect(created.pairCommand).toBe("docker exec -it dispand-runner dispand-runner pair --server https://dispand.test --root /var/lib/dispand-runner/work");
  expect(created.pairCommand).not.toContain(created.pairingCode);
  expect(created).not.toHaveProperty("installCommand");
  expect(created.image).toBe("ghcr.io/polystartup/dispand-runner:latest");
  expect(created.ref).toBe("main");

  const paired = await pair(context.db, created.pairingCode);
  expect(paired.runnerId).toBe(created.runnerId);
  expect(paired.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const [row] = await context.db.select().from(runners).where(eq(runners.id, created.runnerId));
  expect(row?.tokenHash).toBe(createHash("sha256").update(paired.token).digest("hex"));

  await expect(pair(context.db, created.pairingCode)).rejects.toBeInstanceOf(PairingRefused);
});

test("pairing and reconnect retain the selected workspace and require management authority to register", async () => {
  const context = await ownerContext();
  const scope = { organizationId: context.organizationId, workspaceId: "sibling" };
  await context.db.insert(workspaces).values({ id: scope.workspaceId, organizationId: scope.organizationId });
  await context.db.insert(user).values({ id: "other", name: "Other", email: "other@example.com" });
  await expect(createRunner(context.db, "other", "Other", scope)).rejects.toMatchObject({ code: "NOT_FOUND" });
  /** The owner's requests, in one workspace or the other. */
  const inWorkspace = (workspaceId: string) => ({
    ...context,
    headers: new Headers({ cookie: context.headers.get("cookie")!, [ORGANIZATION_HEADER]: scope.organizationId, [WORKSPACE_HEADER]: workspaceId }),
  });
  const sibling = inWorkspace("sibling");
  const { runnerId, pairingCode } = await call(router.runners.create, { name: "Selected" }, { context: sibling });
  const { token } = await pair(context.db, pairingCode);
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

test("pairing resolves the code's workspace under SYSTEM, then pairs in the runner's scope on the guarded db", { tags: ["pglite-only"] }, async () => {
  const context = await ownerContext();
  const created = await call(router.runners.create, { name: "Workstation" }, { context });
  const recorder = await recordScopes(context.db);
  const paired = await inScope({ workspaceId: "ws_other" }, () => pair(recorder.db, created.pairingCode));
  expect(paired.runnerId).toBe(created.runnerId);
  const runnerScope = { organizationId: context.organizationId, workspaceId: context.workspaceId };
  expect(recorder.statements[0]!.scope).toBe(SYSTEM);
  expect(recorder.statements.length).toBeGreaterThan(1);
  for (const { scope } of recorder.statements.slice(1)) expect(scope).toEqual(runnerScope);
  // An unknown code is refused from the SYSTEM read alone.
  recorder.statements.length = 0;
  await expect(pair(recorder.db, "NOPE2345")).rejects.toBeInstanceOf(PairingRefused);
  expect(recorder.statements.map((st) => st.scope)).toEqual([SYSTEM]);
});

test("expired code is refused", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const context = await ownerContext();
  const { pairingCode } = await call(router.runners.create, { name: "Workstation" }, { context });
  vi.setSystemTime(Date.now() + 16 * 60 * 1000);
  await expect(pair(context.db, pairingCode)).rejects.toBeInstanceOf(PairingRefused);
});

test("a code typed in lower case or with spaces still pairs", async () => {
  const context = await ownerContext();
  const { runnerId, pairingCode } = await call(router.runners.create, { name: "Workstation" }, { context });
  expect((await pair(context.db, ` ${pairingCode.toLowerCase()}\n`)).runnerId).toBe(runnerId);
});

test("unknown code is refused", async () => {
  const context = await ownerContext();
  await expect(pair(context.db, "AAAAAAAA")).rejects.toBeInstanceOf(PairingRefused);
});

test("a revoked runner's code is refused", async () => {
  const context = await ownerContext();
  const { runnerId, pairingCode } = await call(router.runners.create, { name: "Workstation" }, { context });
  await call(router.runners.revoke, { runnerId }, { context });
  await expect(pair(context.db, pairingCode)).rejects.toBeInstanceOf(PairingRefused);
});

test("list shows the workspace's runners only, and revoke hides them", async () => {
  const context = await ownerContext();
  const { runnerId } = await call(router.runners.create, { name: "Workstation" }, { context });
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await context.db.insert(runners).values({ id: "runner_other", workspaceId: "ws_other", ownerId: "user_other", name: "Eve's" });

  expect(await call(router.runners.list, undefined, { context })).toEqual([
    {
      id: runnerId,
      name: "Workstation",
      status: "offline",
      kind: "unknown",
      runnerUpdate: "unavailable",
      lastSeenAt: null,
      tools: [],
      clis: {},
      planLimits: {},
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
  const { runnerId } = await call(router.runners.create, { name: "Workstation" }, { context });
  await call(router.runners.update, { runnerId, name: " Laptop " }, { context });
  expect(await call(router.runners.list, undefined, { context })).toMatchObject([{ id: runnerId, name: "Laptop" }]);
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
    call(router.runners.create, { name: "x" }, { context }),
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
  const { runnerId, pairingCode } = await call(router.runners.create, { name: "Pat's laptop" }, { context: pat });
  const { token } = await pair(owner.db, pairingCode);
  const harness = { id: "pats-codex" };
  await owner.db.insert(harnesses).values({ id: harness.id, ownerId: "pat", workspaceId: owner.workspaceId, name: "Codex", runnerId, kind: "codex" });
  await owner.db.delete(user).where(eq(user.id, "pat"));
  expect(await findRunnerByToken(owner.db, token)).toMatchObject({ id: runnerId, ownerId: null });
  expect(await owner.db.select({ ownerId: harnesses.ownerId }).from(harnesses).where(eq(harnesses.id, harness.id))).toEqual([{ ownerId: null }]);
  // What installs on the machine stays its registrant's alone: with none, nobody.
  await expect(call(router.runners.plugins, { runnerId, operation: { action: "list" } }, { context: owner })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await owner.db.delete(harnesses).where(eq(harnesses.id, harness.id));
  await call(router.runners.revoke, { runnerId }, { context: owner });
  expect(await findRunnerByToken(owner.db, token)).toBeNull();
});
