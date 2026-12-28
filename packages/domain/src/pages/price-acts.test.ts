import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext } from "../runners/test-support.ts";
import { buildPage } from "./build.ts";

// A page with manager rights sets the prices of the workspace's cloud models, as the manager who has it open, on their click.

test("a page reads and sets cloud models' prices, never a private agent's model, and refuses a price changed since it read it", async () => {
  const owner = await ownerContext();
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context: owner },
  );
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", model: "open-model" }, { context: owner });
  const [pat, mia] = [await personContext(owner, "pat", "member"), await personContext(owner, "mia", "manager")];
  await call(router.agents.create, { name: "Mine", harnessId: harness.id, systemPrompt: "", model: "secret-model", access: "private" }, { context: mia });
  const { id } = await owner.db.transaction((tx) =>
    buildPage(tx, {
      workspaceId: owner.workspaceId,
      title: "Prices",
      code: "<p>Prices</p>",
      powers: { setPrices: true },
      agentId: agent.id,
      approvedBy: owner.ownerId,
    }),
  );
  const use = (name: string, input: Record<string, unknown>, context = mia, clicked = true) =>
    call(router.pages.use, { id, version: 1, call: name, input, ...(clicked ? { clicked: true as const } : {}) }, { context });
  const read = async () =>
    (await use("prices_overview", {}, mia, false)) as { id: string; endpoint: string; models: { model: string; free: boolean; set: boolean }[] }[];
  // Its opener's own private agent's model included, never.
  const [api] = await read();
  expect(api!.models.map((m) => m.model).sort()).toEqual(["m", "open-model"]);
  const endpoint = api!.endpoint;
  // Its address only as a digest, checked at the write: a harness pointed elsewhere since is refused.
  expect(JSON.stringify(api)).not.toContain("llm.test");
  await expect(use("prices_set", { harnessId: harness.id, model: "m", price: { free: true }, before: null, endpoint: "elsewhere" })).rejects.toMatchObject({
    code: "CONFLICT",
    data: { key: "pages.spendingMoved" },
  });
  await expect(use("prices_set", { harnessId: harness.id, model: "m", price: { free: true }, before: null, endpoint }, pat)).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "pages.managersOnly" },
  });
  await use("prices_set", { harnessId: harness.id, model: "m", price: { free: true }, before: null, endpoint });
  expect((await read())[0]!.models.find((m) => m.model === "m")).toMatchObject({ set: true, free: true });
  const rates = { input: 1_000_000, output: 2_000_000, cacheRead: 0, cacheWrite: 0 };
  await expect(use("prices_set", { harnessId: harness.id, model: "m", price: rates, before: null, endpoint })).rejects.toMatchObject({
    code: "CONFLICT",
    data: { key: "pages.spendingMoved" },
  });
  await use("prices_set", { harnessId: harness.id, model: "m", price: null, before: { free: true }, endpoint });
  expect((await read())[0]!.models.find((m) => m.model === "m")).toMatchObject({ set: false });
  const used = await owner.db
    .select({ result: audit.result, details: audit.details })
    .from(audit)
    .where(and(eq(audit.resourceId, id), eq(audit.action, "page.used")))
    .orderBy(audit.at);
  expect(used).toMatchObject([
    { result: "refused" },
    { result: "refused" },
    { result: "ok", details: { tool: "prices_set", setting: "price" } },
    { result: "refused" },
    { result: "ok", details: { tool: "prices_set", setting: "price" } },
  ]);
});
