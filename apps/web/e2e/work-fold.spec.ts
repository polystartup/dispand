import { expect as baseExpect, test } from "@playwright/test";
import { startFakeModel } from "@dispand/fakes/model";
import { rpc } from "./fixtures.ts";
import { openApp } from "./session.ts";

const expect = baseExpect.configure({ timeout: 20_000 });

// The main project's owner and workspace are every spec's: what this one makes, it removes.
test("a click on an answer's link as its turn ends lands on the link", async ({ page }) => {
  await openApp(page);
  const model = await startFakeModel("fold-model");
  const own = await rpc<{ id: string }>(page, "pages/create", { title: "A folding chat" });
  let agentId: string | undefined;
  let end = () => {};
  try {
    const harness = await rpc<{ id: string }>(page, "harnesses/create", {
      type: "cloud",
      name: "Folding model",
      kind: "openai-compatible",
      baseUrl: model.baseUrl,
      model: "fold-model",
      systemPrompt: "",
    });
    agentId = (await rpc<{ id: string }>(page, "agents/create", { name: "Folder", harnessId: harness.id, systemPrompt: "" })).id;
    const trigger = await rpc<{ id: string }>(page, "triggers/create", {
      agentId,
      name: "Talk",
      instructions: "",
      config: { kind: "manual", placement: "chat" },
    });
    await rpc(page, "widgets/create", { pageId: own.id, type: "trigger-form", triggerId: trigger.id, title: "Folding chat" });

    const hold = new Promise<void>((resolve) => (end = resolve));
    // A tool call, so the answer has work above it, then the answer, its turn held open.
    model.script(
      () => ({ text: "Looking.", call: { name: "lookup", args: { what: "spending" } } }),
      () => ({ text: "See [Spending](/settings/spending).", hold }),
    );
    await page.goto(`/p/${own.id}`);
    const chat = page.getByRole("region", { name: "Folding chat" });
    await chat.getByRole("textbox", { name: "Message", exact: true }).fill("Where is spending?");
    await chat.getByRole("button", { name: "Send", exact: true }).click();

    // Pressed while the agent still works, released once its work has folded: the click is the link's.
    const link = chat.getByRole("button", { name: "Spending", exact: true });
    await expect(link).toBeVisible();
    await expect(chat.getByText(/^Thinking for/)).toBeVisible();
    // The thread follows the answer's growth a frame after it shows (scrolling up what is above): press once it has.
    const thread = link.locator("xpath=ancestor::*[contains(@class, 'overflow-y-auto')][1]");
    await expect.poll(() => thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(1);
    const before = (await link.boundingBox())!;
    await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
    await page.mouse.down();
    end();
    await expect(chat.getByRole("button", { name: /^Worked for/ })).toBeVisible();
    const after = (await link.boundingBox())!;
    await page.mouse.up();
    await expect(page).toHaveURL(/\/settings\/spending$/);
    baseExpect(after.y).toBeCloseTo(before.y, 0);
  } finally {
    // A turn still held would keep the model's server from closing.
    end();
    if (agentId) await rpc(page, "agents/delete", { id: agentId }).catch(() => {});
    await rpc(page, "pages/delete", { id: own.id }).catch(() => {});
    await model.close();
  }
});
