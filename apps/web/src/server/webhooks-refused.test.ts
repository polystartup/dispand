import { ownerContext } from "@dispand/domain/test-support";
import { expect, test, vi } from "vitest";
import { handleWebhook } from "./webhooks.ts";

vi.mock("@dispand/domain", async (original) => ({
  ...(await original<typeof import("@dispand/domain")>()),
  receiveDelivery: async () => ({ result: "refused", triggerId: "trg_1" }),
}));

test("a delivery to an organization the install refuses gets 503, to be retried later", async () => {
  const { db, secrets } = await ownerContext();
  const request = new Request("http://localhost/hooks/x", { method: "POST", body: "{}" });
  const refused = await handleWebhook(request, db, secrets, "A".repeat(43));
  expect(refused.status).toBe(503);
  expect(refused.headers.get("retry-after")).toBe("3600");
  expect(await refused.text()).toBe("");
});
