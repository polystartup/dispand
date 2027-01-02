import { call } from "@orpc/server";
import { and, asc, eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { audit, harnesses, organizations, runners, user, workspaceMembers, workspaces } from "../db/schema.ts";
import { forced } from "../db/test-support.ts";
import { router } from "../rpc/router.ts";
import { addRunner, runnerWithClis, ownerContext, personContext } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { SecretError } from "../secrets.ts";
import { loadCloudHarness } from "./cloud.ts";

async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  return { context, runnerId };
}

const fields = { name: "Claude on Workstation", kind: "claude-code", permissionMode: "default" } as const;

test("harness create, get, list, update, delete", async () => {
  const { context, runnerId } = await setup();
  const created = await call(router.harnesses.create, { ...fields, runnerId }, { context });
  expect(created).toEqual({
    id: expect.stringMatching(/^harness_/),
    ownerId: context.ownerId,
    access: "workspace",
    mine: true,
    paused: false,
    type: "cli",
    runnerId,
    ...fields,
  });
  expect(await call(router.harnesses.get, { id: created.id }, { context })).toEqual(created);
  expect(await call(router.harnesses.list, undefined, { context })).toEqual([created]);

  const updated = await call(router.harnesses.update, { ...fields, id: created.id, runnerId, name: "Renamed", model: "opus", effort: "high" }, { context });
  expect(updated).toMatchObject({ id: created.id, name: "Renamed", model: "opus", effort: "high" });
  expect(updated).not.toHaveProperty("cwd");
  expect(await call(router.harnesses.get, { id: created.id }, { context })).toEqual(updated);

  expect(await call(router.harnesses.update, { ...fields, id: created.id, runnerId }, { context })).toHaveProperty("effort", "high");
  expect(await call(router.harnesses.update, { ...fields, id: created.id, runnerId, effort: null }, { context })).not.toHaveProperty("effort");

  await call(router.harnesses.delete, { id: created.id }, { context });
  expect(await call(router.harnesses.list, undefined, { context })).toEqual([]);
  await expect(call(router.harnesses.get, { id: created.id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("creating or retargeting a CLI harness requires that runner to have detected the CLI", async () => {
  const { context, runnerId } = await setup();
  const fresh = await addRunner(context, "Fresh");
  const codex = { ...fields, kind: "codex" } as const;
  await expect(call(router.harnesses.create, { ...codex, runnerId: fresh.runnerId }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await context.db
    .update(runners)
    .set({ clis: { codex: { version: "1.0", signedIn: false } } })
    .where(eq(runners.id, runnerId));
  const harness = await call(router.harnesses.create, { ...codex, runnerId }, { context });
  await expect(call(router.harnesses.create, { ...fields, runnerId }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(call(router.harnesses.update, { ...fields, id: harness.id, runnerId }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(call(router.harnesses.update, { ...codex, id: harness.id, runnerId: fresh.runnerId }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await context.db.update(runners).set({ clis: {} }).where(eq(runners.id, runnerId));
  await expect(call(router.harnesses.update, { ...codex, id: harness.id, runnerId, name: "Renamed" }, { context })).resolves.toMatchObject({ name: "Renamed" });
});

test("codex harness with acceptEdits refused", async () => {
  const { context, runnerId } = await setup();
  const codex = { name: "Codex on Workstation", runnerId, kind: "codex" } as const;
  for (const permissionMode of ["acceptEdits", "plan"] as const) {
    await expect(call(router.harnesses.create, { ...codex, permissionMode } as never, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }
  const created = await call(router.harnesses.create, { ...codex, permissionMode: "bypassPermissions" }, { context });
  expect(created).toMatchObject({ type: "cli", kind: "codex", permissionMode: "bypassPermissions" });
  expect(await call(router.harnesses.get, { id: created.id }, { context })).toEqual(created);
  await expect(call(router.harnesses.update, { ...codex, id: created.id, permissionMode: "acceptEdits" } as never, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  // A Claude Code harness moved to Codex takes Codex's modes.
  const claude = await call(router.harnesses.create, { ...fields, runnerId, permissionMode: "acceptEdits" }, { context });
  await expect(call(router.harnesses.update, { ...codex, id: claude.id, permissionMode: "acceptEdits" } as never, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  expect(await call(router.harnesses.update, { ...codex, id: claude.id, permissionMode: "default" }, { context })).toMatchObject({ kind: "codex" });
});

test("harness delete refused while used by an agent", async () => {
  const { context, runnerId } = await setup();
  const harness = await call(router.harnesses.create, { ...fields, runnerId }, { context });
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context });
  await expect(call(router.harnesses.delete, { id: harness.id }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  await call(router.agents.delete, { id: agent.id }, { context });
  await call(router.harnesses.delete, { id: harness.id }, { context });
});

test("cannot reference another workspace's runner, and can another person's in the workspace", async () => {
  const { context, runnerId } = await setup();
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await context.db.insert(runners).values([
    { id: "runner_other", workspaceId: "ws_other", ownerId: "user_other", name: "Eve's" },
    { id: "runner_shared", workspaceId: context.workspaceId, ownerId: "user_other", name: "Eve's here", clis: { claude: "2.1.248" } },
  ]);
  await expect(call(router.harnesses.create, { ...fields, runnerId: "runner_shared" }, { context })).resolves.toMatchObject({ runnerId: "runner_shared" });
  await expect(call(router.harnesses.create, { ...fields, runnerId: "runner_other" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const harness = await call(router.harnesses.create, { ...fields, runnerId }, { context });
  await expect(call(router.harnesses.update, { ...fields, id: harness.id, runnerId: "runner_other" }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

test("a revoked runner cannot be used for a new harness", async () => {
  const { context, runnerId } = await setup();
  await call(router.runners.revoke, { runnerId }, { context });
  await expect(call(router.harnesses.create, { ...fields, runnerId }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a harness on a revoked runner can still be edited, but not moved to another revoked runner", async () => {
  const { context, runnerId } = await setup();
  const other = await addRunner(context, "Other");
  const harness = await call(router.harnesses.create, { ...fields, runnerId }, { context });
  // runners.revoke refuses a runner a harness uses; this one was revoked before it did.
  await context.db.update(runners).set({ revokedAt: new Date(), tokenHash: null }).where(eq(runners.id, runnerId));
  await call(router.runners.revoke, { runnerId: other.runnerId }, { context });
  const renamed = await call(router.harnesses.update, { ...fields, id: harness.id, runnerId, name: "Renamed" }, { context });
  expect(renamed.name).toBe("Renamed");
  await expect(call(router.harnesses.update, { ...fields, id: harness.id, runnerId: other.runnerId }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

test("another workspace's harnesses are invisible; another person's in the workspace are shared", async () => {
  const { context, runnerId } = await setup();
  const harness = await call(router.harnesses.create, { ...fields, runnerId }, { context });
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.update(harnesses).set({ ownerId: "user_other" });
  expect((await call(router.harnesses.list, undefined, { context })).map((h) => h.id)).toEqual([harness.id]);
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  // Moved with a runner of its new workspace: a harness's runner is of its workspace.
  await context.db.insert(runners).values({ id: "runner_other", workspaceId: "ws_other", ownerId: "user_other", name: "Eve's" });
  await context.db.update(harnesses).set({ workspaceId: "ws_other", runnerId: "runner_other" });
  expect(await call(router.harnesses.list, undefined, { context })).toEqual([]);
  await expect(call(router.harnesses.get, { id: harness.id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.harnesses.delete, { id: harness.id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("harness procedures require the owner's session", async () => {
  const context = { ...(await ownerContext()), headers: new Headers() };
  for (const procedure of [
    call(router.harnesses.list, undefined, { context }),
    call(router.harnesses.get, { id: "x" }, { context }),
    call(router.harnesses.create, { ...fields, runnerId: "x" }, { context }),
    call(router.harnesses.update, { ...fields, id: "x", runnerId: "x" }, { context }),
    call(router.harnesses.delete, { id: "x" }, { context }),
  ]) {
    await expect(procedure).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  }
});

// --- Cloud harnesses ---

const KEY = "sk-test-cloud-0123456789abcdef";
const cloud = { type: "cloud", name: "Claude API", kind: "anthropic", apiKey: KEY, model: "claude-opus-5-5", systemPrompt: "Be brief." } as const;

test("no procedure returns the key", async () => {
  const { context } = await setup();
  const outputs: unknown[] = [];
  const created = await call(router.harnesses.create, cloud, { context });
  outputs.push(created);
  expect(created).toEqual({
    id: expect.stringMatching(/^harness_/),
    ownerId: context.ownerId,
    access: "workspace",
    mine: true,
    paused: false,
    name: "Claude API",
    type: "cloud",
    kind: "anthropic",
    model: "claude-opus-5-5",
    systemPrompt: "Be brief.",
    apiKeySet: true,
  });
  outputs.push(await call(router.harnesses.get, { id: created.id }, { context }));
  outputs.push(await call(router.harnesses.list, undefined, { context }));
  outputs.push(await call(router.harnesses.update, { ...cloud, id: created.id, apiKey: `${KEY}-new`, effort: "high" as const }, { context }));
  outputs.push(await call(router.harnesses.update, { ...cloud, id: created.id, apiKey: undefined, maxTokens: 1000 }, { context }));
  for (const output of outputs) {
    const json = JSON.stringify(output);
    expect(json).not.toContain(KEY);
    // No sealed text either, in the format values are sealed in now or the one before key ids.
    expect(json).not.toContain(context.secrets.current);
    expect(json).not.toContain("v1.");
  }
  // Stored sealed, bound to its row.
  const [row] = await context.db.select().from(harnesses).where(eq(harnesses.id, created.id));
  expect(row!.apiKeySealed?.startsWith(context.secrets.current)).toBe(true);
  expect(row!.apiKeySealed).not.toContain(KEY);
});

test("update without apiKey keeps it; an empty one clears it", async () => {
  const { context } = await setup();
  const created = await call(router.harnesses.create, cloud, { context });
  const renamed = await call(router.harnesses.update, { ...cloud, apiKey: undefined, id: created.id, name: "Renamed" }, { context });
  expect(renamed).toMatchObject({ name: "Renamed", apiKeySet: true });
  expect(await loadCloudHarness(context.db, context.secrets, context.workspaceId, created.id)).toEqual({
    kind: "anthropic",
    model: "claude-opus-5-5",
    systemPrompt: "Be brief.",
    apiKey: KEY,
    keyTag: expect.any(String) as string,
  });
  // Anthropic needs a key: clearing it is refused.
  await expect(call(router.harnesses.update, { ...cloud, id: created.id, apiKey: "" }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "An API key is required.",
  });

  const local = {
    type: "cloud",
    name: "Local",
    kind: "openai-compatible",
    baseUrl: "https://llm.example.test/v1",
    apiKey: KEY,
    model: "qwen",
    systemPrompt: "",
  } as const;
  const compatible = await call(router.harnesses.create, local, { context });
  const cleared = await call(router.harnesses.update, { ...local, id: compatible.id, apiKey: "" }, { context });
  expect(cleared.type === "cloud" && cleared.apiKeySet).toBe(false);
  expect(await loadCloudHarness(context.db, context.secrets, context.workspaceId, compatible.id)).not.toHaveProperty("apiKey");
});

// On PostgreSQL behind a pool only: PGlite's one connection never interleaves two saves.
test.skipIf(!onPostgres)("a save that keeps the key, along with one that replaces it, never writes the old key back", async () => {
  const { context } = await setup();
  const created = await call(router.harnesses.create, cloud, { context });
  const results = await forced(
    context.db,
    (tx) => tx.select({ id: harnesses.id }).from(harnesses).where(eq(harnesses.id, created.id)).for("update"),
    () => call(router.harnesses.update, { ...cloud, id: created.id, apiKey: `${KEY}-new` }, { context }),
    () => call(router.harnesses.update, { ...cloud, id: created.id, apiKey: undefined, name: "Renamed" }, { context }),
  );
  expect(results).toEqual([null, null]);
  expect((await call(router.harnesses.get, { id: created.id }, { context })).name).toBe("Renamed");
  expect((await loadCloudHarness(context.db, context.secrets, context.workspaceId, created.id)).apiKey).toBe(`${KEY}-new`);
});

test("a sealed key copied to another harness doesn't open", async () => {
  const { context } = await setup();
  const a = await call(router.harnesses.create, cloud, { context });
  const b = await call(router.harnesses.create, { ...cloud, name: "Other", apiKey: "sk-other-0123456789" }, { context });
  const [rowA] = await context.db.select().from(harnesses).where(eq(harnesses.id, a.id));
  await context.db.update(harnesses).set({ apiKeySealed: rowA!.apiKeySealed }).where(eq(harnesses.id, b.id));
  await expect(loadCloudHarness(context.db, context.secrets, context.workspaceId, b.id)).rejects.toThrow(SecretError);
});

test("a cloud harness loads for its workspace, never for another", async () => {
  const { context } = await setup();
  const created = await call(router.harnesses.create, cloud, { context });
  expect(await loadCloudHarness(context.db, context.secrets, context.workspaceId, created.id)).toMatchObject({ apiKey: KEY });
  await expect(loadCloudHarness(context.db, context.secrets, "ws_other", created.id)).rejects.toThrow("Cloud harness not found");
});

test("an http base URL with a key is refused", async () => {
  const { context } = await setup();
  const local = { type: "cloud", name: "Local", kind: "openai-compatible", baseUrl: "http://llm.example.test/v1", model: "qwen", systemPrompt: "" } as const;
  await expect(call(router.harnesses.create, { ...local, apiKey: KEY }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "A key is only sent to an https:// base URL.",
  });
  // Without a key, or to this machine, it is allowed.
  const plain = await call(router.harnesses.create, local, { context });
  expect(plain).toMatchObject({ baseUrl: "http://llm.example.test/v1", apiKeySet: false });
  await call(router.harnesses.create, { ...local, baseUrl: "http://127.0.0.1:8080/v1", apiKey: KEY }, { context });
  // Adding a key later to the http harness is refused too.
  await expect(call(router.harnesses.update, { ...local, id: plain.id, apiKey: KEY }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("temperature on anthropic is refused; cloud rules", async () => {
  const { context } = await setup();
  await expect(call(router.harnesses.create, { ...cloud, temperature: 0.2 }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "Temperature is only for OpenAI-compatible providers.",
  });
  await expect(call(router.harnesses.create, { ...cloud, apiKey: undefined }, { context })).rejects.toMatchObject({
    message: "An API key is required.",
  });
  await expect(call(router.harnesses.create, { ...cloud, kind: "openai-compatible", apiKey: undefined }, { context })).rejects.toMatchObject({
    message: "An OpenAI-compatible provider needs a base URL.",
  });
  const compatible = await call(
    router.harnesses.create,
    { ...cloud, kind: "openai-compatible", baseUrl: "https://llm.example.test/v1", apiKey: undefined, temperature: 0.2 },
    { context },
  );
  expect(compatible).toMatchObject({ temperature: 0.2, apiKeySet: false });
  // A harness can't switch between CLI and cloud.
  const { runnerId } = await addRunner(context, "Box");
  await expect(call(router.harnesses.update, { ...fields, runnerId, id: compatible.id }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
});

test("models lists a saved harness's models with its stored key, never returning it", async () => {
  const { context } = await setup();
  const created = await call(router.harnesses.create, cloud, { context });
  const seen: string[] = [];
  const fetcher = (async (url: URL, init: RequestInit) => {
    seen.push(`${String(url)} ${(init.headers as Record<string, string>)["x-api-key"]}`);
    return Response.json({ data: [{ id: "claude-opus-5-5", display_name: "Claude Opus 5.5" }] });
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetcher);
  try {
    expect(await call(router.harnesses.models, { harnessId: created.id }, { context })).toEqual([{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }]);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(seen).toEqual([`https://api.anthropic.com/v1/models?limit=1000 ${KEY}`]);
});

test("detect presets a new harness from a key not saved yet, for a manager, and never echoes the key", async () => {
  const { context } = await setup();
  const input = { kind: "anthropic", apiKey: KEY } as const;
  const replies = [
    () => Response.json({ data: [{ id: "claude-sonnet-5-5" }, { id: "claude-opus-5-5", display_name: "Claude Opus 5.5" }] }),
    () => new Response(`invalid x-api-key ${KEY}`, { status: 401 }),
    () => new Response(`upstream echoed ${KEY}`, { status: 500 }),
    () => {
      throw new Error(`socket closed for ${KEY}`);
    },
  ];
  const seen: (string | undefined)[] = [];
  let reply = 0;
  vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) => {
    seen.push((init.headers as Record<string, string>)["x-api-key"]);
    return replies[reply++]!();
  });
  const outcomes: unknown[] = [];
  try {
    outcomes.push(await call(router.harnesses.detect, input, { context }));
    for (let i = 1; i < replies.length; i++) outcomes.push(await call(router.harnesses.detect, input, { context }).catch((e: unknown) => e));
    // A Read-only person adds none, so presets none.
    const reader = await personContext(context, "rita", "reader");
    await expect(call(router.harnesses.detect, input, { context: reader })).rejects.toMatchObject({ code: "FORBIDDEN" });
  } finally {
    vi.unstubAllGlobals();
  }
  expect(seen).toEqual([KEY, KEY, KEY, KEY]);
  expect(outcomes[0]).toEqual({
    models: [
      { id: "claude-sonnet-5-5", label: "claude-sonnet-5-5" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
    ],
    model: "claude-opus-5-5",
  });
  expect(outcomes.slice(1).map((e) => (e as Error).message)).toEqual([
    "The provider refused the key.",
    expect.stringContaining("api.anthropic.com"),
    expect.stringContaining("api.anthropic.com"),
  ]);
  for (const outcome of outcomes) expect(JSON.stringify(outcome, Object.getOwnPropertyNames(outcome ?? {}))).not.toContain(KEY);
});

test("cloud harness procedures require the owner's session", async () => {
  const context = { ...(await ownerContext()), headers: new Headers() };
  await expect(call(router.harnesses.models, { harnessId: "x" }, { context })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await expect(call(router.harnesses.create, cloud, { context })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});

test("a CLI row stored without a type reads back as a CLI harness", async () => {
  const { context, runnerId } = await setup();
  await context.db.insert(harnesses).values({
    id: "harness_old",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "Old",
    runnerId,
    kind: "claude-code",
    permissionMode: "plan",
  });
  expect(await call(router.harnesses.get, { id: "harness_old" }, { context })).toEqual({
    id: "harness_old",
    ownerId: context.ownerId,
    access: "workspace",
    mine: true,
    paused: false,
    name: "Old",
    type: "cli",
    runnerId,
    kind: "claude-code",
    permissionMode: "plan",
  });
});

test("CLI model discovery uses the owned harness or an owned runner, and reports offline failures", async () => {
  const { context, runnerId } = await setup();
  const created = await call(router.harnesses.create, { ...fields, runnerId }, { context });
  const probe = vi.spyOn(context.hub, "models").mockResolvedValue({ type: "models.replied", requestId: "r", models: [{ id: "sonnet", label: "Sonnet" }] });
  expect(await call(router.harnesses.models, { harnessId: created.id }, { context })).toEqual([{ id: "sonnet", label: "Sonnet" }]);
  expect(probe).toHaveBeenCalledWith(runnerId, expect.objectContaining({ harness: "claude-code" }));
  await call(router.harnesses.models, { runnerId, kind: "codex" }, { context });
  expect(probe).toHaveBeenLastCalledWith(runnerId, expect.objectContaining({ harness: "codex" }));
  probe.mockRejectedValue(new Error("private runner error"));
  await expect(call(router.harnesses.models, { harnessId: created.id }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const stranger = await ownerContext();
  await expect(call(router.harnesses.models, { runnerId, kind: "codex" }, { context: stranger })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.harnesses.models, { harnessId: created.id }, { context: stranger })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("changing base URL clears the saved key", async () => {
  const { context } = await setup();
  const local = {
    type: "cloud",
    name: "Local",
    kind: "openai-compatible",
    baseUrl: "https://llm.example.test/v1",
    apiKey: KEY,
    model: "qwen",
    systemPrompt: "",
  } as const;
  const created = await call(router.harnesses.create, local, { context });
  const moved = await call(router.harnesses.update, { ...local, id: created.id, apiKey: undefined, baseUrl: "https://elsewhere.example.test/v1" }, { context });
  expect(moved).toMatchObject({ apiKeySet: false });
  // Same URL: the key stays.
  const kept = await call(router.harnesses.create, local, { context });
  expect(await call(router.harnesses.update, { ...local, id: kept.id, apiKey: undefined, name: "Renamed" }, { context })).toMatchObject({ apiKeySet: true });
  // Another provider needs its own key.
  await expect(
    call(
      router.harnesses.update,
      { ...cloud, kind: "openai", id: (await call(router.harnesses.create, cloud, { context })).id, apiKey: undefined },
      { context },
    ),
  ).rejects.toMatchObject({ message: "An API key is required." });
});

test("model discovery to a new URL sends no saved key", async () => {
  const { context } = await setup();
  const local = {
    type: "cloud",
    name: "Local",
    kind: "openai-compatible",
    baseUrl: "https://llm.example.test/v1",
    apiKey: KEY,
    model: "qwen",
    systemPrompt: "",
  } as const;
  const created = await call(router.harnesses.create, local, { context });
  await call(router.harnesses.update, { ...local, id: created.id, apiKey: undefined, baseUrl: "https://elsewhere.example.test/v1" }, { context });
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    seen.push(`${String(url)} ${new Headers(init.headers).get("authorization")}`);
    return Response.json({ data: [{ id: "qwen" }] });
  });
  try {
    await call(router.harnesses.models, { harnessId: created.id }, { context });
  } finally {
    vi.unstubAllGlobals();
  }
  expect(seen).toEqual(["https://elsewhere.example.test/v1/models null"]);
});

test("a base URL with a user name or password is refused, and one already saved is never returned", async () => {
  const { context } = await setup();
  const local = { type: "cloud", name: "Local", kind: "openai-compatible", model: "qwen", systemPrompt: "" } as const;
  for (const baseUrl of ["https://user:secret@llm.example.test/v1", "https://user@llm.example.test/v1"]) {
    await expect(call(router.harnesses.create, { ...local, baseUrl }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }
  const created = await call(router.harnesses.create, { ...local, baseUrl: "https://llm.example.test/v1" }, { context });
  await expect(
    call(router.harnesses.update, { ...local, id: created.id, baseUrl: "https://user:secret@llm.example.test/v1" }, { context }),
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });

  // A row an older save made: the server keeps using it, the views show the address without it.
  const stored = "https://user:secret@llm.example.test/v1";
  await context.db.update(harnesses).set({ baseUrl: stored }).where(eq(harnesses.id, created.id));
  const listed = (await call(router.harnesses.list, undefined, { context }))[0]!;
  expect(listed).toMatchObject({ baseUrl: "https://llm.example.test/v1" });
  expect(JSON.stringify([listed, await call(router.harnesses.get, { id: created.id }, { context })])).not.toContain("secret");

  // Sent back as shown (a rename), it keeps the stored credentials and is not refused.
  const renamed = await call(router.harnesses.update, { ...local, id: created.id, baseUrl: "https://llm.example.test/v1", name: "Renamed" }, { context });
  expect(JSON.stringify(renamed)).not.toContain("secret");
  expect((await context.db.select().from(harnesses).where(eq(harnesses.id, created.id)))[0]).toMatchObject({ name: "Renamed", baseUrl: stored });

  // Pointed elsewhere, it is the new address that is stored.
  await call(router.harnesses.update, { ...local, id: created.id, baseUrl: "https://other.example.test/v1" }, { context });
  expect((await context.db.select().from(harnesses).where(eq(harnesses.id, created.id)))[0]).toMatchObject({ baseUrl: "https://other.example.test/v1" });
});

test("an edit of a harness is in the Audit with ids and kinds alone: whether its address changed, and the runner it moved to", async () => {
  const { context, runnerId } = await setup();
  const { runnerId: other } = await runnerWithClis(context, "Other");
  const cli = await call(router.harnesses.create, { ...fields, runnerId }, { context });
  const local = {
    type: "cloud",
    name: "Local",
    kind: "openai-compatible",
    baseUrl: "https://llm.example.test/v1",
    apiKey: KEY,
    model: "qwen",
    systemPrompt: "",
  } as const;
  const compatible = await call(router.harnesses.create, local, { context });
  const changedAt = async () => (await context.db.select({ at: harnesses.addressChangedAt }).from(harnesses).where(eq(harnesses.id, compatible.id)))[0]!.at;

  await call(router.harnesses.update, { ...fields, id: cli.id, runnerId, name: "Renamed" }, { context });
  await call(router.harnesses.update, { ...fields, id: cli.id, runnerId: other }, { context });
  await call(router.harnesses.update, { ...local, id: compatible.id, model: "qwen-2" }, { context });
  expect(await changedAt()).toBeNull();
  await call(router.harnesses.update, { ...local, id: compatible.id, baseUrl: "https://other.example.test/v1" }, { context });
  expect(await changedAt()).toBeInstanceOf(Date);

  const rows = await context.db.select().from(audit).where(eq(audit.action, "harness.updated")).orderBy(asc(audit.at), asc(audit.id));
  expect(rows.map((r) => [r.resourceId, r.details])).toEqual([
    [cli.id, { harnessKind: "claude-code" }],
    [cli.id, { harnessKind: "claude-code", runnerId: other }],
    [compatible.id, { harnessKind: "openai-compatible" }],
    [compatible.id, { harnessKind: "openai-compatible", address: "changed" }],
  ]);
  expect(rows.map((r) => r.actor)).toEqual(rows.map(() => ({ type: "user", userId: context.ownerId })));
});

test("a member adds their own Private harness and key: theirs to change, unseen by others, and never wider than its runner", async () => {
  const { context, runnerId } = await setup();
  const pat = await personContext(context, "pat", "member");
  const sam = await personContext(context, "sam", "member");
  // A Workspace one takes the permission; their own Private key doesn't.
  await expect(call(router.harnesses.create, cloud, { context: pat })).rejects.toMatchObject({ code: "FORBIDDEN" });
  const key = await call(router.harnesses.create, { ...cloud, access: "private" }, { context: pat });
  expect(key).toMatchObject({ access: "private", mine: true });
  expect(key).not.toHaveProperty("owner");
  const shared = await call(router.harnesses.create, { ...fields, runnerId }, { context });
  const ids = async (who: typeof pat) => (await call(router.harnesses.list, undefined, { context: who })).map((h) => h.id);
  expect(await ids(pat)).toEqual([key.id, shared.id]);
  expect(await ids(sam)).toEqual([shared.id]);
  expect((await call(router.harnesses.limits, undefined, { context: sam })).map((h) => h.id)).toEqual([shared.id]);
  await expect(call(router.harnesses.get, { id: key.id }, { context: sam })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Whoever oversees sees it, with its owner's name.
  expect(await call(router.harnesses.get, { id: key.id }, { context })).toMatchObject({ mine: false, owner: { name: "pat" } });
  // Its owner changes it; another member doesn't, nor a member the Workspace one.
  await call(router.harnesses.setLimit, { id: key.id, maxWorking: 2 }, { context: pat });
  await expect(call(router.harnesses.setLimit, { id: key.id, maxWorking: 3 }, { context: sam })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.harnesses.setLimit, { id: shared.id, maxWorking: 3 }, { context: pat })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(call(router.harnesses.delete, { id: shared.id }, { context: pat })).rejects.toMatchObject({ code: "FORBIDDEN" });
  // A Private runner serves its owner alone: a Workspace harness on it is refused, and only its owner puts one there.
  await context.db.update(runners).set({ access: "private", ownerId: "pat" }).where(eq(runners.id, runnerId));
  await expect(call(router.harnesses.create, { ...fields, runnerId }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await context.db.update(runners).set({ ownerId: context.ownerId }).where(eq(runners.id, runnerId));
  await expect(call(router.harnesses.create, { ...fields, runnerId }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: "harness.privateRunner" },
  });
  expect(await call(router.harnesses.create, { ...fields, runnerId, access: "private" }, { context })).toMatchObject({ access: "private" });
  await call(router.harnesses.delete, { id: key.id }, { context: pat });
  expect(await ids(pat)).toEqual([shared.id]);
});

test("without Manage harnesses, a harness reaches nothing past its owner's: no address of their own, no wider mode on someone else's runner", async () => {
  const { context, runnerId } = await setup();
  const pat = await personContext(context, "pat", "member");
  const own = { ...cloud, access: "private" } as const;
  for (const wider of [{ baseUrl: "http://127.0.0.1:8080/v1" }, { kind: "openai-compatible", baseUrl: "https://models.example.com/v1" }] as const)
    await expect(call(router.harnesses.create, { ...own, ...wider }, { context: pat })).rejects.toMatchObject({
      code: "FORBIDDEN",
      data: { key: "harness.cloud.addressManagers" },
    });
  await expect(call(router.harnesses.detect, { kind: "anthropic", baseUrl: "http://127.0.0.1:8080/v1", apiKey: KEY }, { context: pat })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(call(router.harnesses.models, { kind: "openai-compatible", baseUrl: "http://127.0.0.1:8080/v1" }, { context: pat })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  // On the workspace's runner: Default only. On their own Private runner: the mode they choose.
  const bypass = { ...fields, runnerId, permissionMode: "bypassPermissions", access: "private" } as const;
  await expect(call(router.harnesses.create, bypass, { context: pat })).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "harness.modeManagers" } });
  const plain = await call(router.harnesses.create, { ...bypass, permissionMode: "default" }, { context: pat });
  await expect(call(router.harnesses.update, { ...bypass, id: plain.id }, { context: pat })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await context.db.update(runners).set({ access: "private", ownerId: "pat" }).where(eq(runners.id, runnerId));
  expect(await call(router.harnesses.update, { ...bypass, id: plain.id }, { context: pat })).toMatchObject({ permissionMode: "bypassPermissions" });
});

test("a Job never adds, changes, tests or removes a harness, whatever its person may do; it sets a limit as before", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const asJob = { ...context, job: { runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: agent.id } };
  await expect(call(router.harnesses.create, { ...cloud, access: "private" }, { context: asJob as never })).rejects.toMatchObject({ code: "FORBIDDEN" });
  for (const [procedure, input] of [
    [router.harnesses.update, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default", id: harness.id }],
    [router.harnesses.delete, { id: harness.id }],
    [router.harnesses.detect, { kind: cloud.kind, apiKey: "sk-test" }],
  ] as const)
    await expect(call(procedure as never, input, { context: asJob as never })).rejects.toMatchObject({ code: "FORBIDDEN" });
  // Its person may manage harnesses: its tool sets how many sessions work at once, as before anyone could add their own.
  expect(await call(router.harnesses.setLimit, { id: harness.id, maxWorking: 2 }, { context: asJob as never })).toMatchObject({ maxWorking: 2 });
});

test("a Private CLI harness moves only to its own owner's Private runner, whoever edits it", async () => {
  const context = await ownerContext();
  const pat = await personContext(context, "pat", "member");
  const { runnerId: patRunner } = await runnerWithClis(context, "Pat's");
  const { runnerId: ownRunner } = await runnerWithClis(context, "Mine");
  await context.db.update(runners).set({ access: "private", ownerId: "pat" }).where(eq(runners.id, patRunner));
  await context.db.update(runners).set({ access: "private", ownerId: context.ownerId }).where(eq(runners.id, ownRunner));
  const fields = { name: "Claude", runnerId: patRunner, kind: "claude-code", permissionMode: "default", access: "private" } as const;
  const made = await call(router.harnesses.create, fields, { context: pat });
  // Pat can't move it to another person's runner, which she doesn't see; nobody else edits it, a manager neither (`changeable`).
  await expect(call(router.harnesses.update, { ...fields, id: made.id, runnerId: ownRunner }, { context: pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.harnesses.update, { ...fields, id: made.id, runnerId: ownRunner }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a manager made a member while saving widens nothing: the address is read against their role now", async () => {
  const { context } = await setup();
  const mia = await personContext(context, "mia", "manager");
  // Admitted as a manager; made a member as the save's transaction begins, before it reads the role.
  const transaction = context.db.transaction.bind(context.db);
  vi.spyOn(context.db, "transaction").mockImplementation((async (run: never) => {
    await context.db
      .update(workspaceMembers)
      .set({ role: "member" })
      .where(and(eq(workspaceMembers.workspaceId, context.workspaceId), eq(workspaceMembers.userId, "mia")));
    return transaction(run);
  }) as never);
  await expect(
    call(router.harnesses.create, { ...cloud, access: "private", baseUrl: "https://models.example.com/v1" }, { context: mia }),
  ).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "harness.cloud.addressManagers" } });
});

test("a Private harness whose owner is made Read-only reads as paused, in the list and in its edit's answer once they work again", async () => {
  const { context } = await setup();
  const pat = await personContext(context, "pat", "member");
  const key = await call(router.harnesses.create, { ...cloud, access: "private" }, { context: pat });
  await context.db
    .update(workspaceMembers)
    .set({ role: "reader" })
    .where(and(eq(workspaceMembers.workspaceId, context.workspaceId), eq(workspaceMembers.userId, "pat")));
  expect(await call(router.harnesses.list, undefined, { context })).toMatchObject([{ id: key.id, paused: true }]);
  // Only its owner edits it, once they work in the workspace again: no longer paused then.
  await expect(call(router.harnesses.update, { ...cloud, id: key.id, name: "Renamed" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await context.db
    .update(workspaceMembers)
    .set({ role: "member" })
    .where(and(eq(workspaceMembers.workspaceId, context.workspaceId), eq(workspaceMembers.userId, "pat")));
  expect(await call(router.harnesses.update, { ...cloud, id: key.id, name: "Renamed" }, { context: pat })).toMatchObject({ paused: false });
});

test("only its owner changes a Private harness, its key, address, model, token cap and limit included; who manages harnesses sees it and deletes it", async () => {
  const { context } = await setup();
  const pat = await personContext(context, "pat", "member");
  const theirs = await call(router.harnesses.create, { ...cloud, access: "private" }, { context: pat });
  const changes = [{ apiKey: "sk-ant-other" }, { baseUrl: "https://models.example.com/v1" }, { model: "claude-sonnet-5-5" }, { maxTokens: 64_000 }];
  for (const change of changes)
    await expect(call(router.harnesses.update, { ...cloud, id: theirs.id, ...change } as never, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.harnesses.setLimit, { id: theirs.id, maxWorking: 3 }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await call(router.harnesses.list, undefined, { context })).map((h) => h.id)).toContain(theirs.id);
  // Its owner changes it; a Workspace one the manager still changes.
  expect(await call(router.harnesses.update, { ...cloud, id: theirs.id, model: "claude-sonnet-5-5" }, { context: pat })).toMatchObject({
    model: "claude-sonnet-5-5",
  });
  const shared = await call(router.harnesses.create, { ...cloud, access: "workspace" } as never, { context });
  expect(await call(router.harnesses.update, { ...cloud, id: shared.id, model: "claude-sonnet-5-5" }, { context })).toMatchObject({
    model: "claude-sonnet-5-5",
  });
  await call(router.harnesses.delete, { id: theirs.id }, { context });
  expect((await call(router.harnesses.list, undefined, { context })).map((h) => h.id)).not.toContain(theirs.id);
});
