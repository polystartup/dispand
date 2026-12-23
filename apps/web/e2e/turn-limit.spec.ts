import { expect, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { pricedAgent, shoot } from "./budget-setup.ts";
import { startFakeModel, type FakeModel } from "@dispand/fakes/model";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp } from "./session.ts";

let model: FakeModel | undefined;
test.afterAll(async () => {
  await model?.close();
});

// An agent on a model API that keeps calling a tool: at 50 calls its Job asks, and Go on lets it finish.
test("a Job at 50 model calls in one turn asks its person, and goes on once told to", async ({ page }) => {
  model = await startFakeModel("turn-limit-model", (messages) => (messages.at(-1)?.role === "user" ? { text: "Done." } : { call: { name: "nope", args: {} } }));
  await openApp(page);
  const agent = await pricedAgent(page, model, "turn-limit-model", "Row checker");
  try {
    const trigger = await rpc<{ id: string }>(page, "triggers/create", {
      agentId: agent.id,
      name: "Check the rows",
      instructions: "Check every row.",
      config: { kind: "manual", placement: "button" },
    });
    // The first call's last message is the instructions: a tool call answers it like the others.
    model.script(() => ({ call: { name: "nope", args: {} } }));
    const { runId } = await rpc<{ runId: string }>(page, "jobs/start", { triggerId: trigger.id });
    const pending = async () =>
      (await rpc<{ id: string; runId: string | null }[]>(page, "questions/list", { status: "pending" })).find((q) => q.runId === runId);
    await expect.poll(pending, { timeout: 60_000 }).toBeTruthy();
    const question = (await pending())!;
    expect(model.requests).toHaveLength(50);

    await page.goto(`/inbox?item=${question.id}`);
    await hydrated(page);
    const card = page.locator(`#item-${question.id}`);
    await expect(card.getByText(/^The agent has made 50 model calls in this turn and spent/)).toBeVisible();
    expect(await axeViolations(page, `#item-${question.id}`)).toEqual([]);
    await shoot(page, "turn-limit-desktop");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(card.getByRole("button", { name: "Go on" })).toBeInViewport();
    await shoot(page, "turn-limit-phone");
    for (const name of ["Go on", "Stop this Job"]) expect((await card.getByRole("button", { name }).boundingBox())!.height).toBeGreaterThanOrEqual(44);

    await card.getByRole("button", { name: "Go on" }).click();
    await expect.poll(async () => (await rpc<{ status: string }>(page, "jobs/get", { id: runId })).status).toBe("succeeded");
    expect(model.requests).toHaveLength(51);
  } finally {
    await rpc(page, "agents/delete", { id: agent.id });
  }
});

// In a chat the same Approval shows in the chat, and Stop ends the turn, not the chat.
test("a chat at 50 model calls asks in the chat, and Stop this turn leaves the chat open", async ({ page }) => {
  const chatModel = await startFakeModel("turn-limit-chat-model", () => ({ call: { name: "nope", args: {} } }));
  await openApp(page);
  const own = await rpc<{ id: string }>(page, "pages/create", { title: "Rows chat" });
  const agent = await pricedAgent(page, chatModel, "turn-limit-chat-model", "Chat checker");
  try {
    const trigger = await rpc<{ id: string }>(page, "triggers/create", {
      agentId: agent.id,
      name: "Talk about rows",
      instructions: "",
      config: { kind: "manual", placement: "chat" },
    });
    await rpc(page, "widgets/create", { pageId: own.id, type: "trigger-form", triggerId: trigger.id, title: "Rows chat" });
    await page.goto(`/p/${own.id}`);
    await hydrated(page);
    const chat = page.getByRole("region", { name: "Rows chat" });
    await chat.getByRole("textbox", { name: "Message", exact: true }).fill("Check every row.");
    await chat.getByRole("button", { name: "Send", exact: true }).click();
    await expect(chat.getByText(/^The agent has made 50 model calls in this turn/)).toBeVisible({ timeout: 60_000 });
    const stop = chat.getByRole("button", { name: "Stop this turn" });
    await stop.scrollIntoViewIfNeeded();
    await shoot(page, "turn-limit-chat-desktop");
    await page.setViewportSize({ width: 390, height: 844 });
    await stop.scrollIntoViewIfNeeded();
    await shoot(page, "turn-limit-chat-phone");
    await stop.click();
    await expect(stop).toBeHidden();
    await expect(chat.getByRole("textbox", { name: "Message", exact: true })).toBeEnabled();
    expect(chatModel.requests).toHaveLength(50);
  } finally {
    await rpc(page, "agents/delete", { id: agent.id });
    await chatModel.close();
  }
});
